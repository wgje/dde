"""Synthetic-only Project stale/no-op regression on a managed local PostgreSQL profile.

The caller creates and owns an empty project_stale_* database. This runner neither
creates nor stops a container/database; it only installs synthetic application
fixtures there. It never accepts an application container or database.
"""
import argparse
import hashlib
import json
import re
import subprocess
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MIGRATION = ROOT / "supabase/migrations/20261129160000_sync_upsert_project_stale_noop.sql"
OWNER = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"
EXPECTED = {
    "public": "0deb49ab6bc849ed4a83db07ed53823c",
    "history": "10fd372c190c5e3ce0be00791d4c482c",
    "init": "cf673b7a56747c874c16644f5791e447",
}


def literal(value):
    return "'" + str(value).replace("'", "''") + "'"


def function_sql(source, name):
    match = re.search(r"CREATE OR REPLACE FUNCTION public\." + re.escape(name)
                      + r"\(.*?AS \$\$(.*?)\$\$;", source, re.S | re.I)
    if not match:
        raise AssertionError("missing source function: " + name)
    return match.group(0), match.group(1)


def fixture_source(layout):
    history = (ROOT / "supabase/migrations/20260515100000_sync_rpc_stale_write_protection.sql").read_text(encoding="utf-8")
    init = (ROOT / "scripts/init-supabase.sql").read_text(encoding="utf-8")
    sql, body = function_sql(init if layout == "init" else history, "sync_upsert_project")
    if layout == "public":
        # The live source read on 2026-11-29 is byte-identical to the historical
        # implementation except for these two documentation comments. Assert
        # its independently read pg_proc MD5 instead of accepting a generated hash.
        body = "".join(line for line in body.splitlines(True)
                       if not ("--" in line and ("payload" in line or "alive" in line)))
        sql = sql[:sql.index("AS $$") + len("AS $$")] + body + "$$;"
    if hashlib.md5(body.encode()).hexdigest() != EXPECTED[layout]:
        raise AssertionError("reviewed Project fixture source drift for " + layout)
    if layout != "public":
        sql = sql.replace("public.sync_upsert_project(", "public.sync_upsert_project__unguarded_20260628(", 1)
    return sql


class Harness:
    def __init__(self, container, database):
        if not re.fullmatch(r"project_stale_[a-z0-9_]+", database):
            raise ValueError("a dedicated project_stale_* database is required")
        result = subprocess.run(["docker", "inspect", "--format", "{{json .Config.Labels}}", container],
                                capture_output=True, text=True, timeout=15, check=True)
        labels = json.loads(result.stdout)
        if labels.get("codex.postgres-sandbox.managed") != "true":
            raise ValueError("only a managed synthetic PostgreSQL profile is accepted")
        self.base = ["docker", "exec", "-i", container, "psql", "-h", "/tmp", "-U", "postgres", "-d", database,
                     "-X", "-qAt", "-v", "ON_ERROR_STOP=1"]

    def run(self, sql, expect_ok=True):
        result = subprocess.run(self.base, input=sql.encode(), capture_output=True, timeout=25)
        result.stdout = result.stdout.decode("utf-8")
        result.stderr = result.stderr.decode("utf-8")
        if expect_ok and result.returncode:
            raise RuntimeError(result.stderr)
        return result

    def json(self, sql):
        return json.loads(self.run(sql).stdout.strip().splitlines()[-1])

    def rpc(self, owner, project_id, timestamp=None, title="client-title", operation_id=None):
        project = {"id": project_id, "title": title, "description": "client-description", "version": 7}
        if timestamp is not None:
            project["updated_at"] = timestamp
        payload = {"operation_id": operation_id or str(uuid.uuid4()), "protocol_version": 1,
                   "deployment_epoch": 0, "project": project}
        sql = ("SET request.jwt.claim.sub=" + literal(owner) + ";SET request.jwt.claim.role='authenticated';"
               "SET ROLE authenticated;SELECT public.sync_upsert_project(" + literal(json.dumps(payload)) + "::jsonb);")
        return self.json(sql), sql, payload

    def identity(self, private=False):
        name = "sync_upsert_project__unguarded_20260628" if private else "sync_upsert_project"
        return self.json("SELECT jsonb_build_object('md5',md5(prosrc),'owner',proowner,'acl',proacl::text,"
                         "'config',proconfig,'securityDefiner',prosecdef) FROM pg_proc WHERE oid="
                         + literal("public." + name + "(jsonb)") + "::regprocedure;")

    def row(self, project_id):
        return self.json("SELECT jsonb_build_object('row',to_jsonb(p),'xmin',xmin::text,'ctid',ctid::text,"
                         "'updates',(SELECT count(*) FROM public.project_stale_hook)) FROM public.projects p WHERE id="
                         + literal(project_id) + ";")

    def insert(self, project_id, owner=OWNER, timestamp="2026-11-29T10:00:00Z"):
        self.run("INSERT INTO public.projects(id,owner_id,title,description,version,migrated_to_v2,updated_at) VALUES ("
                 + literal(project_id) + "," + literal(owner) + ",'server-title','server-description',4,true,"
                 + literal(timestamp) + ");")

    def setup(self, layout, source_eol):
        initial = self.json("SELECT jsonb_build_object('auth',to_regprocedure('auth.uid()') IS NOT NULL,"
                            "'projects',to_regclass('public.projects') IS NOT NULL);")
        if not initial["auth"] or initial["projects"]:
            raise ValueError("database must be an empty Supabase-profile application namespace")
        self.run("""
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE TABLE public.projects (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL, title text NOT NULL, description text,
 version integer NOT NULL DEFAULT 1, migrated_to_v2 boolean NOT NULL DEFAULT true,
 deleted_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.sync_protocol_state(scope text PRIMARY KEY,min_protocol_version integer,deployment_epoch bigint);
INSERT INTO public.sync_protocol_state VALUES ('global',1,0);
CREATE TABLE public.sync_operation_log (
 operation_id uuid PRIMARY KEY,user_id uuid NOT NULL,entity_type text,entity_id uuid,status text,reject_reason text,
 protocol_version integer,deployment_epoch bigint,deployment_target text,client_git_sha text,client_origin text,
 payload_digest text,replay_payload_digest text,result_payload jsonb
);
CREATE TABLE public.project_stale_hook(project_id uuid NOT NULL);
CREATE FUNCTION public.project_stale_update_hook() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $hook$
BEGIN
 INSERT INTO public.project_stale_hook(project_id) VALUES (NEW.id);
 NEW.updated_at := clock_timestamp();
 RETURN NEW;
END;
$hook$;
CREATE TRIGGER fixture_project_update BEFORE UPDATE ON public.projects
 FOR EACH ROW EXECUTE FUNCTION public.project_stale_update_hook();
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.projects FORCE ROW LEVEL SECURITY;
CREATE POLICY fixture_owner ON public.projects FOR ALL TO authenticated
 USING (owner_id=auth.uid()) WITH CHECK (owner_id=auth.uid());
GRANT SELECT,INSERT,UPDATE,DELETE ON public.projects TO authenticated;
REVOKE ALL ON public.sync_operation_log,public.sync_protocol_state,public.project_stale_hook FROM PUBLIC,anon,authenticated;
""")
        init = (ROOT / "scripts/init-supabase.sql").read_text(encoding="utf-8")
        extract, _ = function_sql(init, "sync_extract_local_updated")
        self.run(extract)
        source = fixture_source(layout)
        if source_eol == "crlf":
            source = source.replace("\n", "\r\n")
        self.run(source)
        if layout != "public":
            replay = (ROOT / "supabase/migrations/20260726000000_sync_rpc_replay_digest_stability.sql").read_text(encoding="utf-8")
            for name in ["sync_rpc_replay_payload_digest", "sync_operation_log_fill_payload_digest", "sync_resolve_operation_replay", "sync_upsert_project"]:
                sql, _ = function_sql(replay, name)
                self.run(sql)
            self.run("REVOKE ALL ON FUNCTION public.sync_upsert_project__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;"
                     "CREATE TRIGGER fixture_receipt_digest BEFORE INSERT ON public.sync_operation_log FOR EACH ROW "
                     "EXECUTE FUNCTION public.sync_operation_log_fill_payload_digest();")
        self.run("REVOKE ALL ON FUNCTION public.sync_upsert_project(jsonb) FROM PUBLIC,anon;"
                 "GRANT EXECUTE ON FUNCTION public.sync_upsert_project(jsonb) TO authenticated,service_role;")

    def checks(self):
        project_id = str(uuid.uuid4())
        self.insert(project_id)
        before = self.row(project_id)
        stale, stale_sql, payload = self.rpc(OWNER, project_id, "2026-11-29T09:59:58Z")
        after_stale = self.row(project_id)
        receipt = self.json("SELECT jsonb_build_object('status',status,'reason',reject_reason,'owner',user_id,"
                            "'result',result_payload) FROM public.sync_operation_log WHERE operation_id="
                            + literal(payload["operation_id"]) + ";")
        replay = self.json(stale_sql)
        after_replay = self.row(project_id)
        fresh, _, _ = self.rpc(OWNER, project_id, "2099-01-01T00:00:00Z", "fresh-title")
        after_fresh = self.row(project_id)
        other_before = self.row(project_id)
        other, _, _ = self.rpc(OTHER, project_id, "2099-01-01T00:00:00Z", "wrong-owner")
        other_after = self.row(project_id)
        grace_id = str(uuid.uuid4())
        self.insert(grace_id)
        grace, _, _ = self.rpc(OWNER, grace_id, "2026-11-29T09:59:59Z", "within-grace")
        missing_id = str(uuid.uuid4())
        self.insert(missing_id)
        missing, _, _ = self.rpc(OWNER, missing_id, None, "missing-timestamp-compatible")
        create_id = str(uuid.uuid4())
        created, _, _ = self.rpc(OWNER, create_id, "2099-01-01T00:00:00Z", "created-title")
        denied = self.run("SELECT has_function_privilege('anon','public.sync_upsert_project(jsonb)','EXECUTE');").stdout.strip()
        checks = {
            "staleConflict": stale.get("status") == "remote-newer" and stale.get("reason") == "stale_project_payload",
            "staleReportsActualRemoteTime": stale.get("remote_updated_at") == "2026-11-29T10:00:00+00:00",
            "staleNoRowOrTimestampOrHookWrite": before == after_stale,
            "staleReceiptBoundAndDeterministic": receipt == {"status": "remote-newer", "reason": "stale_project_payload", "owner": OWNER, "result": stale},
            "exactReplayNoEntityWrite": replay == stale and after_replay == before,
            "freshWritesNormally": fresh.get("status") == "applied" and after_fresh["row"]["title"] == "fresh-title" and after_fresh["updates"] == after_replay["updates"] + 1,
            "differentOwnerRejected": other.get("status") == "unauthorized" and other_before == other_after,
            "oneSecondGraceUnchanged": grace.get("status") == "applied" and self.row(grace_id)["row"]["title"] == "within-grace",
            "missingTimestampCompatibilityUnchanged": missing.get("status") == "applied" and self.row(missing_id)["row"]["title"] == "missing-timestamp-compatible",
            "createStillWorks": created.get("status") == "applied" and self.row(create_id)["row"]["owner_id"] == OWNER,
            "anonRemainsDenied": denied == "f",
        }
        return checks, {"stale": stale, "receipt": receipt, "before": before, "afterStale": after_stale, "replay": replay}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--container", required=True)
    parser.add_argument("--database", required=True)
    parser.add_argument("--layout", choices=["public", "history", "init"], required=True)
    parser.add_argument("--source-eol", choices=["lf", "crlf"], default="lf")
    parser.add_argument("--migration-eol", choices=["lf", "crlf"], default="lf")
    parser.add_argument("--apply-migration", action="store_true")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    harness = Harness(args.container, args.database)
    harness.setup(args.layout, args.source_eol)
    private = args.layout != "public"
    before = harness.identity(private)
    wrapper_before = harness.identity() if private else None
    report = {"syntheticOnly": True, "productionWrites": 0, "layout": args.layout,
              "sourceEol": args.source_eol, "migrationEol": args.migration_eol, "applyMigration": args.apply_migration,
              "database": args.database, "sourcePreimage": before}
    migration = None
    extra = {}
    if args.apply_migration:
        migration = MIGRATION.read_text(encoding="utf-8")
        if args.migration_eol == "crlf":
            migration = migration.replace("\n", "\r\n")
        report["migrationSha256"] = hashlib.sha256(migration.encode()).hexdigest()
        selected = "sync_upsert_project__unguarded_20260628" if private else "sync_upsert_project"
        drift_setup = ("DO $test$ DECLARE v_oid oid := 'public." + selected + "(jsonb)'::regprocedure; "
                       "v_body text; BEGIN SELECT prosrc INTO v_body FROM pg_proc WHERE oid=v_oid; "
                       "EXECUTE replace(pg_get_functiondef(v_oid),v_body,v_body||chr(10)||'-- synthetic unreviewed body'); END $test$;")
        rejected_drift = harness.run("BEGIN;" + drift_setup + migration + "ROLLBACK;", expect_ok=False)
        extra["unknownBodyRejectedAndRolledBack"] = (rejected_drift.returncode != 0
            and "migration drift" in rejected_drift.stderr and harness.identity(private) == before)
        if private:
            wrapper_drift = ("DO $test$ DECLARE v_oid oid := 'public.sync_upsert_project(jsonb)'::regprocedure; "
                             "v_body text; BEGIN SELECT prosrc INTO v_body FROM pg_proc WHERE oid=v_oid; "
                             "EXECUTE replace(pg_get_functiondef(v_oid),v_body,v_body||chr(10)||'-- synthetic wrapper drift'); END $test$;")
            rejected_wrapper = harness.run("BEGIN;" + wrapper_drift + migration + "ROLLBACK;", expect_ok=False)
            extra["unknownWrapperRejectedAndRolledBack"] = (rejected_wrapper.returncode != 0
                and "wrapper drift" in rejected_wrapper.stderr and harness.identity() == wrapper_before)
        harness.run("BEGIN;" + migration + "ROLLBACK;")
        extra["rollbackRestoresExactFunction"] = harness.identity(private) == before
        if not extra["rollbackRestoresExactFunction"]:
            raise AssertionError("transaction rollback changed source metadata")
        harness.run(migration)
    after = harness.identity(private)
    extra["functionMetadataPreserved"] = {k: v for k, v in before.items() if k != "md5"} == {k: v for k, v in after.items() if k != "md5"}
    if private:
        extra["wrapperSourceAndMetadataUnchanged"] = wrapper_before == harness.identity()
    checks, evidence = harness.checks()
    if args.apply_migration:
        rejected = harness.run(migration, expect_ok=False)
        extra["alreadyPatchedSourceRejected"] = rejected.returncode != 0 and "migration drift" in rejected.stderr and harness.identity(private) == after
    checks.update(extra)
    report.update({"sourceAfter": after, "checks": checks, "evidence": evidence,
                   "verdict": "GREEN" if all(checks.values()) else "RED"})
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    raise SystemExit(0 if all(checks.values()) else 1)


if __name__ == "__main__":
    main()
