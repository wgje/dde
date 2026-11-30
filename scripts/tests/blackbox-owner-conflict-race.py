"""Synthetic PostgreSQL regression for a blackbox RPC versus direct table INSERT.

The caller owns the dedicated blackbox_owner_* database and its managed local
Supabase-profile container. This script neither creates nor stops containers or
databases. It preserves the baseline source file and applies only the candidate
migration to the synthetic database when --apply-migration is selected.
"""
import argparse
import hashlib
import json
import queue
import re
import subprocess
import threading
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PREIMAGE_MD5 = "fad6d03279d5cee3943f28527c16e192"
MIGRATION = ROOT / "supabase/migrations/20261129120000_sync_upsert_blackbox_entry_owner_conflict_fence.sql"
A = "11111111-1111-4111-8111-111111111111"
B = "22222222-2222-4222-8222-222222222222"


def literal(value):
    return "'" + str(value).replace("'", "''") + "'"


class Harness:
    def __init__(self, container, database):
        if not re.fullmatch(r"blackbox_owner_[a-z0-9_]+", database):
            raise ValueError("use a dedicated blackbox_owner_* synthetic database")
        inspect = subprocess.run(
            ["docker", "inspect", "--format", "{{json .Config.Labels}}", container],
            text=True, capture_output=True, timeout=15, check=True)
        labels = json.loads(inspect.stdout)
        if labels.get("codex.postgres-sandbox.managed") != "true":
            raise ValueError("container is not a managed local PostgreSQL sandbox")
        self.base = ["docker", "exec", "-i", container, "psql", "-X", "-qAt",
                     "-v", "ON_ERROR_STOP=1", "-h", "/tmp", "-U", "postgres", "-d", database]
        self.processes = []

    def run(self, sql, expect_ok=True):
        result = subprocess.run(self.base, input=sql.encode("utf-8"),
                                capture_output=True, timeout=20)
        result.stdout = result.stdout.decode("utf-8")
        result.stderr = result.stderr.decode("utf-8")
        if expect_ok and result.returncode:
            raise RuntimeError(result.stderr)
        return result

    def json(self, sql):
        return json.loads(self.run(sql).stdout.strip().splitlines()[-1])

    def auth(self, owner):
        return ("SET request.jwt.claim.sub=" + literal(owner) + ";"
                "SET request.jwt.claim.role='authenticated';SET ROLE authenticated;"
                "SET statement_timeout='12s';")

    def rpc(self, owner, entry_id, operation_id=None, content="rpc-A"):
        operation_id = operation_id or str(uuid.uuid4())
        payload = {"operation_id": operation_id, "protocol_version": 1,
                   "deployment_epoch": 0,
                   "entry": {"id": entry_id, "content": content}}
        sql = "SELECT public.sync_upsert_blackbox_entry(" + literal(json.dumps(payload)) + "::jsonb);"
        return self.auth(owner) + sql, operation_id

    def start_session(self, sql, marker):
        process = subprocess.Popen(self.base, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True, encoding="utf-8", bufsize=1)
        self.processes.append(process)
        process.stdin.reconfigure(newline="\n")
        process.stdin.write(sql + "SELECT " + literal(marker) + ";\n")
        process.stdin.flush()
        reached = queue.Queue()

        def reader():
            for line in iter(process.stdout.readline, ""):
                if line.strip() == marker:
                    reached.put(True)
                    return
        threading.Thread(target=reader, daemon=True).start()
        try:
            reached.get(timeout=10)
        except queue.Empty as error:
            raise RuntimeError("writer did not reach transaction barrier") from error
        return process

    def race(self):
        entry_id = str(uuid.uuid4())
        operation_id = str(uuid.uuid4())
        writer_b = self.start_session(
            self.auth(B) + "BEGIN;SELECT pg_advisory_xact_lock(789760240::bigint);", "B_READY")
        application = "blackbox-race-A-" + uuid.uuid4().hex
        rpc_sql, _ = self.rpc(A, entry_id, operation_id)
        writer_a = subprocess.Popen(self.base, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, text=True, encoding="utf-8")
        self.processes.append(writer_a)
        writer_a.stdin.reconfigure(newline="\n")
        writer_a.stdin.write("SET application_name=" + literal(application) + ";"
                             "SET blackbox_test.pause_before_insert='on';" + rpc_sql + "\n")
        writer_a.stdin.close()
        deadline = time.monotonic() + 6
        waiting = False
        while time.monotonic() < deadline:
            waiting = self.run("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name="
                               + literal(application) + " AND wait_event='advisory');").stdout.strip() == "t"
            if waiting:
                break
            time.sleep(.04)
        if not waiting:
            raise RuntimeError("RPC did not pause after the missing-row SELECT before INSERT")
        writer_b.stdin.write("INSERT INTO public.black_box_entries(id,user_id,content,updated_at) VALUES ("
                             + literal(entry_id) + "," + literal(B) + ",'owned-by-B',now());COMMIT;\n")
        writer_b.stdin.close()
        writer_b.wait(timeout=10)
        writer_a.wait(timeout=12)
        if writer_b.returncode:
            raise RuntimeError(writer_b.stderr.read())
        if writer_a.returncode:
            raise RuntimeError(writer_a.stderr.read())
        response = json.loads(writer_a.stdout.read().strip().splitlines()[-1])
        row = self.json("SELECT jsonb_build_object('user_id',user_id,'content',content) "
                        "FROM public.black_box_entries WHERE id=" + literal(entry_id) + ";")
        receipt = self.json("SELECT jsonb_build_object('user_id',user_id,'entity_id',entity_id," 
                            "'status',status,'reject_reason',reject_reason,'result_payload',result_payload) "
                            "FROM public.sync_operation_log WHERE operation_id=" + literal(operation_id) + ";")
        a_count = self.run(self.auth(A) + "SELECT count(*) FROM public.black_box_entries WHERE id="
                           + literal(entry_id) + ";").stdout.strip()
        b_count = self.run(self.auth(B) + "SELECT count(*) FROM public.black_box_entries WHERE id="
                           + literal(entry_id) + ";").stdout.strip()
        replay = json.loads(self.run(rpc_sql).stdout.strip())
        return {"writerCount": 2, "observedAdvisoryWait": waiting, "rpcResponse": response,
                "storedOwner": row["user_id"], "storedContent": row["content"],
                "receipt": receipt, "aVisibleRows": int(a_count), "bVisibleRows": int(b_count),
                "replay": replay, "entryId": entry_id, "operationId": operation_id}

    def serial_cases(self):
        entry_id = str(uuid.uuid4())
        create_sql, _ = self.rpc(A, entry_id, content="A-create")
        created = json.loads(self.run(create_sql).stdout.strip())
        update_sql, _ = self.rpc(A, entry_id, content="A-update")
        updated = json.loads(self.run(update_sql).stdout.strip())
        replay = json.loads(self.run(update_sql).stdout.strip())
        row = self.json("SELECT jsonb_build_object('user_id',user_id,'content',content) FROM "
                        "public.black_box_entries WHERE id=" + literal(entry_id) + ";")
        before_other = dict(row)
        cross_sql, cross_id = self.rpc(B, entry_id, content="B-must-not-write")
        cross = json.loads(self.run(cross_sql).stdout.strip())
        after_other = self.json("SELECT jsonb_build_object('user_id',user_id,'content',content) FROM "
                                "public.black_box_entries WHERE id=" + literal(entry_id) + ";")
        unauthorized_log = self.run("SELECT count(*) FROM public.sync_operation_log WHERE operation_id="
                                    + literal(cross_id) + " AND user_id=" + literal(B)
                                    + " AND status='unauthorized';").stdout.strip()
        no_anon = self.run("SELECT has_function_privilege('anon','public.sync_upsert_blackbox_entry(jsonb)','EXECUTE');").stdout.strip()
        return {
            "sameOwnerCreate": created.get("status") == "applied",
            "sameOwnerUpdate": updated.get("status") == "applied" and row == {"user_id": A, "content": "A-update"},
            "sameOwnerIdempotentReplay": replay == updated,
            "preexistingOtherOwnerRejected": cross.get("status") == "unauthorized" and after_other == before_other,
            "preexistingRejectionLoggedForCaller": unauthorized_log == "1",
            "anonRemainsDenied": no_anon == "f",
        }
    def close(self):
        for process in self.processes:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--container", required=True)
    parser.add_argument("--database", required=True)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--apply-migration", action="store_true")
    modes.add_argument("--init-convergence", action="store_true")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    harness = Harness(args.container, args.database)
    report = {"syntheticOnly": True, "productionWrites": 0, "database": args.database,
              "applyMigration": args.apply_migration, "initConvergence": args.init_convergence,
              "preimageBodyMd5": PREIMAGE_MD5}
    try:
        source = (ROOT / "supabase/migrations/20260606050000_security_sync_followup.sql").read_text(encoding="utf-8")
        match = re.search(r"CREATE OR REPLACE FUNCTION public\.sync_upsert_blackbox_entry\(payload JSONB\).*?AS \$\$(.*?)\$\$;", source, re.S)
        if not match or hashlib.md5(match.group(1).encode()).hexdigest() != PREIMAGE_MD5:
            raise AssertionError("historical function body differs from reviewed live preimage")
        harness.run((ROOT / "scripts/tests/blackbox-owner-conflict-setup.sql").read_text(encoding="utf-8"))
        harness.run("TRUNCATE public.black_box_entries, public.sync_operation_log;" + match.group(0) +
                    "REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry(jsonb) FROM PUBLIC,anon;"
                    "GRANT EXECUTE ON FUNCTION public.sync_upsert_blackbox_entry(jsonb) TO authenticated,service_role;")
        stored_md5 = harness.run("SELECT md5(prosrc) FROM pg_proc WHERE oid='public.sync_upsert_blackbox_entry(jsonb)'::regprocedure;").stdout.strip()
        if stored_md5 != PREIMAGE_MD5:
            raise AssertionError("stored function differs from reviewed live preimage: " + stored_md5)
        if args.init_convergence:
            init_source = (ROOT / "scripts/init-supabase.sql").read_text(encoding="utf-8")
            init_functions = re.findall(r"CREATE OR REPLACE FUNCTION public\.sync_upsert_blackbox_entry\(payload JSONB\).*?\$\$;", init_source, re.S)
            if len(init_functions) != 2:
                raise AssertionError("expected one materialized implementation and one public replay wrapper")
            private_source = init_functions[0].replace("public.sync_upsert_blackbox_entry(", "public.sync_upsert_blackbox_entry__unguarded_20260628(", 1)
            harness.run("CREATE SCHEMA IF NOT EXISTS extensions;CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;"
                        "ALTER TABLE public.sync_operation_log ADD COLUMN IF NOT EXISTS payload_digest text;"
                        "ALTER TABLE public.sync_operation_log ADD COLUMN IF NOT EXISTS replay_payload_digest text;")
            dependencies = []
            for name in ("sync_rpc_replay_payload_digest", "sync_operation_log_fill_payload_digest", "sync_resolve_operation_replay"):
                function = re.search(r"CREATE OR REPLACE FUNCTION public\." + name + r"\(.*?\$\$;", init_source, re.S)
                if not function:
                    raise AssertionError("fresh-init dependency is missing: " + name)
                dependencies.append(function.group(0))
            harness.run("\n".join(dependencies) + "\n" + private_source + "\n" + init_functions[-1] +
                        "REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;"
                        "DROP TRIGGER IF EXISTS fixture_digest ON public.sync_operation_log;"
                        "CREATE TRIGGER fixture_digest BEFORE INSERT ON public.sync_operation_log "
                        "FOR EACH ROW EXECUTE FUNCTION public.sync_operation_log_fill_payload_digest();")
            start = init_source.index("\n\n-- FINAL CONVERGENCE: 20261129120000 blackbox owner conflict fence\n")
            end = init_source.index("\n\n-- FINAL CONVERGENCE: 20261129130000 attachment object retirement protocol\n", start)
            convergence_sql = init_source[start:end]
            private_before = harness.json("SELECT jsonb_build_object('md5',md5(prosrc),'acl',proacl::text,'owner',pg_get_userbyid(proowner),'config',proconfig) "
                                          "FROM pg_proc WHERE oid='public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb)'::regprocedure;")
            harness.run(convergence_sql)
            private_after = harness.json("SELECT jsonb_build_object('md5',md5(prosrc),'acl',proacl::text,'owner',pg_get_userbyid(proowner),'config',proconfig) "
                                         "FROM pg_proc WHERE oid='public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb)'::regprocedure;")
            report["initPrivatePreimageMd5"] = private_before.pop("md5")
            report["initPrivatePatchedMd5"] = private_after.pop("md5")
            report["initPrivateMetadataPreserved"] = private_before == private_after
        before = harness.json("SELECT jsonb_build_object('owner',pg_get_userbyid(proowner), 'config',proconfig, 'acl',proacl::text) "
                              "FROM pg_proc WHERE oid='public.sync_upsert_blackbox_entry(jsonb)'::regprocedure;")
        if args.apply_migration:
            migration_sql = MIGRATION.read_text(encoding="utf-8")
            harness.run("BEGIN;" + migration_sql + "ROLLBACK;")
            rollback_md5 = harness.run("SELECT md5(prosrc) FROM pg_proc WHERE oid='public.sync_upsert_blackbox_entry(jsonb)'::regprocedure;").stdout.strip()
            report["rollbackRestoredExactSource"] = rollback_md5 == PREIMAGE_MD5
            if rollback_md5 != PREIMAGE_MD5:
                raise AssertionError("rollback did not restore exact function source")
            harness.run(migration_sql)
        after = harness.json("SELECT jsonb_build_object('owner',pg_get_userbyid(proowner), 'config',proconfig, 'acl',proacl::text) "
                             "FROM pg_proc WHERE oid='public.sync_upsert_blackbox_entry(jsonb)'::regprocedure;")
        report["metadataPreserved"] = before == after
        report["metadata"] = after
        race = harness.race()
        report["race"] = race
        checks = {
            "ownerPredicateRejectsLateConflict": race["rpcResponse"].get("status") == "unauthorized",
            "otherOwnerContentUnchanged": race["storedOwner"] == B and race["storedContent"] == "owned-by-B",
            "unauthorizedReceipt": race["receipt"]["status"] == "unauthorized" and race["receipt"]["user_id"] == A,
            "replayMatchesRejection": race["replay"] == race["rpcResponse"],
            "rlsOwnerIsolation": race["aVisibleRows"] == 0 and race["bVisibleRows"] == 1,
            "functionMetadataPreserved": before == after,
        }
        serial = harness.serial_cases()
        report["serialChecks"] = serial
        checks.update(serial)
        if args.apply_migration:
            hash_before_drift = harness.run("SELECT md5(prosrc) FROM pg_proc WHERE oid='public.sync_upsert_blackbox_entry(jsonb)'::regprocedure;").stdout.strip()
            rejected_drift = harness.run(MIGRATION.read_text(encoding="utf-8"), expect_ok=False)
            hash_after_drift = harness.run("SELECT md5(prosrc) FROM pg_proc WHERE oid='public.sync_upsert_blackbox_entry(jsonb)'::regprocedure;").stdout.strip()
            checks["unknownOrAlreadyPatchedSourceRejected"] = rejected_drift.returncode != 0 and "migration drift" in rejected_drift.stderr and hash_before_drift == hash_after_drift
            checks["rollbackRestoredExactSource"] = report["rollbackRestoredExactSource"]
        if args.init_convergence:
            checks["initPrivateMetadataPreserved"] = report["initPrivateMetadataPreserved"]
        report["checks"] = checks
        report["verdict"] = "GREEN" if all(checks.values()) else "RED"
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(report, ensure_ascii=False, indent=2))
        if not all(checks.values()):
            raise SystemExit(1)
    finally:
        harness.close()


if __name__ == "__main__":
    main()