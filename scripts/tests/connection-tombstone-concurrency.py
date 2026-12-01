"""Actual two-psql-session permanent connection-ID race; root executes it.

No Docker lifecycle, public function replacement, synthetic exception or sleeps in
SQL. Reuses the root-owned harness's exact container/image/label/socket checks.
The DELETE transaction writes the real tombstone and holds its tuple lock; the
INSERT/ID UPDATE starts with that tombstone uncommitted and is observed waiting
on the actual DELETE backend. Only then does DELETE commit.
Run once with the current BEFORE-only 018 guard --expect vulnerable, then after
reviewed race repair --expect safe. Fresh synthetic UUIDs per case; own sessions
and fixture rows are removed in finally. No production/remote DSN is accepted.
"""
import argparse
import hashlib
import importlib.util
import json
import re
import sys
import subprocess
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HELPER_PATH = ROOT / 'scripts/tests/db-chain-concurrency.py'


def require(ok, label):
    if not ok:
        raise AssertionError(label)


def literal(value):
    return "'" + str(value).replace("'", "''") + "'"


def load_helpers():
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location('root_db_chain_concurrency', HELPER_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ConnectionHarness:
    """Root-pinned managed sandbox, without irrelevant offline capability toggles."""
    def __init__(self, module, container, database, socket, expected_image_id):
        require(container == module.EXPECTED_CONTAINER, 'only root-designated exact managed container is allowed')
        require(database == 'sandbox' and socket == '/tmp', 'only managed sandbox database and local socket are allowed')
        require(re.fullmatch(r'sha256:[0-9a-f]{64}', expected_image_id), 'image identity must be exact sha256')
        templates = {'id': '{{.Id}}', 'labels': '{{json .Config.Labels}}', 'network': '{{.HostConfig.NetworkMode}}',
                     'restart': '{{.HostConfig.RestartPolicy.Name}}', 'running': '{{.State.Running}}',
                     'image': '{{.Config.Image}}', 'imageId': '{{.Image}}'}
        inspected = {}
        for key, template in templates.items():
            result = subprocess.run(['docker', 'inspect', '--format', template, container],
                                    check=True, capture_output=True, text=True, timeout=12)
            inspected[key] = result.stdout.strip()
        labels = json.loads(inspected['labels'])
        require(inspected['id'] == module.EXPECTED_CONTAINER, 'container identity drift')
        require(labels.get('codex.postgres-sandbox.managed') == 'true', 'managed sandbox label missing')
        sandbox_id = labels.get('codex.postgres-sandbox.id', '')
        require(str(uuid.UUID(sandbox_id)) == sandbox_id, 'managed sandbox UUID invalid')
        require(inspected['network'] == 'none' and inspected['restart'] == 'no', 'sandbox isolation/restart drift')
        require(inspected['running'] == 'true', 'sandbox must already be running; this script never starts it')
        require(inspected['imageId'] == expected_image_id, 'managed immutable image mismatch')
        self.module = module
        self.identity = {**inspected, 'labels': labels, 'expectedImageId': expected_image_id}
        self.container, self.database, self.socket = container, database, socket
        self.run_id = uuid.uuid4().hex
        self.sessions = []
        require(self.scalar("SELECT current_database()='sandbox' AND inet_server_addr() IS NULL") == 't', 'database/socket identity mismatch')
        platform = self.data("SELECT jsonb_build_object('auth',to_regprocedure('auth.uid()') IS NOT NULL AND to_regclass('auth.users') IS NOT NULL,'storage',to_regclass('storage.objects') IS NOT NULL,'vault',EXISTS(SELECT 1 FROM pg_extension WHERE extname='supabase_vault'),'roles',(SELECT count(*)=3 FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')))")
        require(all(platform.values()), 'real Supabase Auth/Storage/Vault/API-role prerequisites are missing')
        self.identity['supabaseProfileCapabilities'] = platform

    def psql(self, stop=True):
        return ['docker', 'exec', '-i', self.container, 'psql', '-X', '-qAt', '--no-password',
                '-v', 'ON_ERROR_STOP=' + ('1' if stop else '0'), '-v', 'VERBOSITY=verbose',
                '-h', self.socket, '-U', 'postgres', '-d', self.database]

    def run(self, sql, ok=True, timeout=20):
        result = subprocess.run(self.psql(), input=sql.encode('utf-8'), capture_output=True, timeout=timeout)
        result.stdout, result.stderr = result.stdout.decode('utf-8'), result.stderr.decode('utf-8')
        if ok and result.returncode:
            raise RuntimeError(result.stderr)
        return result

    def scalar(self, sql):
        rows = self.run(sql).stdout.strip().splitlines()
        require(rows, 'SQL scalar missing')
        return rows[-1]

    def data(self, sql):
        return json.loads(self.scalar(sql))

    def session(self, label):
        item = self.module.Session(self, label)
        self.sessions.append(item)
        return item


def authenticate(session, owner, isolation):
    session.send_wait('BEGIN ISOLATION LEVEL ' + isolation + '; SET LOCAL ROLE authenticated;'
                      "SELECT set_config('request.jwt.claim.sub'," + literal(owner) + ',true);'
                      "SELECT set_config('request.jwt.claims'," + literal(json.dumps({
                          'sub': owner, 'role': 'authenticated'})) + ',true)')


def prepare(harness):
    owner, project = str(uuid.uuid4()), str(uuid.uuid4())
    tasks = [str(uuid.uuid4()) for _ in range(4)]
    target, source = str(uuid.uuid4()), str(uuid.uuid4())
    claims = json.dumps({'sub': owner, 'role': 'authenticated'})
    harness.run('BEGIN; INSERT INTO auth.users(id) VALUES(' + literal(owner) + ');'
                "SELECT set_config('request.jwt.claim.sub'," + literal(owner) + ',true);'
                "SELECT set_config('request.jwt.claims'," + literal(claims) + ',true);'
                'INSERT INTO public.projects(id,owner_id,title) VALUES(' + literal(project) + ',' + literal(owner) + ",'synthetic connection race');"
                'INSERT INTO public.tasks(id,project_id,title,content) VALUES' + ','.join(
                    '(' + literal(task) + ',' + literal(project) + ",'race endpoint','exact endpoint body')" for task in tasks) + ';'
                'INSERT INTO public.connections(id,project_id,source_id,target_id,title) VALUES(' +
                ','.join(map(literal, [target, project, tasks[0], tasks[1], 'deleted original evidence'])) + '),(' +
                ','.join(map(literal, [source, project, tasks[2], tasks[3], 'identity update source evidence'])) + ');COMMIT;')
    return {'owner': owner, 'project': project, 'tasks': tasks, 'target': target, 'source': source}


def cleanup_fixture(harness, fixture):
    # Exact synthetic owner/project only; do not touch unrelated sandbox fixtures.
    owner, project = fixture['owner'], fixture['project']
    harness.run('BEGIN; DELETE FROM public.connections WHERE project_id=' + literal(project) + ';'
                'DELETE FROM public.projects WHERE id=' + literal(project) + ';'
                'DELETE FROM public.task_change_audit WHERE owner_id=' + literal(owner) + ';'
                'DELETE FROM public.task_change_audit_archive WHERE owner_id=' + literal(owner) + ';'
                'DELETE FROM auth.users WHERE id=' + literal(owner) + ';COMMIT;')


def run_case(harness, mode, isolation, expected, timing):
    fixture = prepare(harness)
    a = harness.session('conn-delete-' + mode[:3])
    b = harness.session('conn-write-' + mode[:3])
    receipt = {'mode': mode, 'isolation': isolation, 'timing': timing, 'expect': expected,
               'owner': fixture['owner'], 'project': fixture['project'],
               'deletedConnectionId': fixture['target'], 'sourceConnectionId': fixture['source'],
               'deletePid': a.pid, 'writePid': b.pid}
    try:
        if timing == 'old-snapshot-after-delete-commit':
            authenticate(b, fixture['owner'], isolation)
            require(b.send_wait('SELECT EXISTS(SELECT 1 FROM public.connections WHERE id=' + literal(fixture['target']) + ')')[-1] == 't',
                    'B must establish an old snapshot with the original row visible')
        authenticate(a, fixture['owner'], 'READ COMMITTED')
        # Internal purge/cron deletion executes as the definer; keep owner JWT
        # claims but use this sandbox postgres connection for that server seam.
        # The separate SQL access matrix tests authenticated DELETE privilege.
        a.send_wait('RESET ROLE')
        receipt['deleteExecutionRole'] = 'postgres (server-side purge seam)'
        deleted = a.send_wait('DELETE FROM public.connections WHERE id=' + literal(fixture['target']) + ' RETURNING id')
        require(fixture['target'] in deleted, 'real DELETE must remove the target inside A')
        require(a.send_wait('SELECT EXISTS(SELECT 1 FROM public.connection_tombstones WHERE connection_id=' + literal(fixture['target']) + ')')[-1] == 't',
                'real DELETE trigger must write tombstone visible inside A')
        if timing == 'delete-inflight':
            authenticate(b, fixture['owner'], isolation)
            require(b.send_wait('SELECT EXISTS(SELECT 1 FROM public.connection_tombstones WHERE connection_id=' + literal(fixture['target']) + ')')[-1] == 'f',
                    'uncommitted tombstone must not be visible to B before its write')
        else:
            receipt['deleteCommit'] = a.send_wait('COMMIT')
            if isolation != 'READ COMMITTED':
                require(b.send_wait('SELECT EXISTS(SELECT 1 FROM public.connection_tombstones WHERE connection_id=' + literal(fixture['target']) + ')')[-1] == 'f',
                        'old RR/Serializable snapshot must still hide the now-committed tombstone')
        if mode == 'insert':
            statement = 'INSERT INTO public.connections(id,project_id,source_id,target_id,title) VALUES(' + ','.join(map(literal, [
                fixture['target'], fixture['project'], fixture['tasks'][0], fixture['tasks'][1], 'stale race insert'])) + ') RETURNING id'
        else:
            statement = 'UPDATE public.connections SET id=' + literal(fixture['target']) + ' WHERE id=' + literal(fixture['source']) + ' RETURNING id'
        marker = b.send(statement)
        completed = None
        blocked_by_a = False
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            completed = b.poll(marker, timeout=.04)
            if completed is not None:
                break
            blocked_by_a = harness.scalar('SELECT ' + str(a.pid) + '=ANY(pg_blocking_pids(' + str(b.pid) + '))') == 't'
            if blocked_by_a:
                break
        require(blocked_by_a or completed is not None, 'must observe exact DELETE blocker or explicit early write rejection')
        receipt['actualWriteWaitsOnDeleteBackend'] = blocked_by_a
        if timing == 'delete-inflight':
            receipt['deleteCommit'] = a.send_wait('COMMIT')
        if completed is None:
            completed = b.wait(marker)
        receipt['writeReturningRows'] = completed
        receipt['writeErrors'] = list(b.stderr)
        receipt['writeCommit'] = b.send_wait('COMMIT')
        b.close()
        receipt['writeErrors'] = list(b.stderr)
        readback = harness.data("SELECT jsonb_build_object('tombstones',(SELECT count(*) FROM public.connection_tombstones WHERE connection_id=" + literal(fixture['target']) + "),'targetRows',(SELECT count(*) FROM public.connections WHERE id=" + literal(fixture['target']) + "),'sourceRows',(SELECT count(*) FROM public.connections WHERE id=" + literal(fixture['source']) + "),'sourceTitle',(SELECT title FROM public.connections WHERE id=" + literal(fixture['source']) + '))')
        receipt['committedReadback'] = readback
        states = sorted(set(re.findall(r'\b(?:ERROR|FATAL):\s+([A-Z0-9]{5}):', '\n'.join(b.stderr))))
        receipt['writeSqlStates'] = states
        require(readback['tombstones'] == 1, 'DELETE must commit one durable tombstone')
        unsafe = readback['targetRows'] == 1
        receipt['committedPermanentIdResurrection'] = unsafe
        if expected == 'vulnerable':
            require(unsafe and (blocked_by_a or timing == 'old-snapshot-after-delete-commit'), 'counterexample must follow the recorded timing then commit connection plus its tombstone')
            receipt['verdict'] = 'COUNTEREXAMPLE_CONFIRMED'
        else:
            require(not unsafe, 'permanent connection ID resurrected after real DELETE commit')
            require('40P01' not in states, 'guard must not introduce a deadlock outcome')
            require(not states or all(state in ['23514', '55P03', '40001', '22023'] for state in states), 'unexpected error is not a green fence')
            require(readback['sourceRows'] == 1 and readback['sourceTitle'] == 'identity update source evidence', 'rejected write must preserve source row exact identity/title')
            receipt['verdict'] = 'SAFE_FENCE_OBSERVED'
        return receipt
    except Exception as error:
        receipt['verdict'] = 'FAIL'
        receipt['error'] = str(error)
        receipt['deleteErrors'] = list(a.stderr)
        receipt['writeErrors'] = list(b.stderr)
        return receipt
    finally:
        a.close()
        b.close()
        cleanup_fixture(harness, fixture)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--container', required=True)
    parser.add_argument('--expected-image-id', required=True)
    parser.add_argument('--database', default='sandbox')
    parser.add_argument('--socket', default='/tmp')
    parser.add_argument('--expect', choices=['vulnerable', 'safe'], required=True)
    parser.add_argument('--isolation', choices=['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'], default='READ COMMITTED')
    parser.add_argument('--all-isolations', action='store_true')
    parser.add_argument('--timing', choices=['delete-inflight', 'old-snapshot-after-delete-commit'], default='delete-inflight')
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    output = Path(args.output).resolve()
    allowed = Path('D:/Code/dde-snapshots/db-chain-remediation-20261201').resolve()
    require(allowed in output.parents and output.suffix.lower() == '.json', 'receipt must remain in task snapshot directory')
    require(not output.exists(), 'refuse to overwrite an existing concurrency receipt')
    module = load_helpers()
    harness = ConnectionHarness(module, args.container, args.database, args.socket, args.expected_image_id)
    receipts = []
    try:
        isolations = ['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'] if args.all_isolations else [args.isolation]
        for isolation in isolations:
            for mode in ['insert', 'id-update']:
                receipts.append(run_case(harness, mode, isolation, args.expect, args.timing))
    finally:
        for session in harness.sessions:
            session.close()
        result = {'schemaVersion': 1, 'scriptSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                  'rootHarnessSha256': hashlib.sha256(HELPER_PATH.read_bytes()).hexdigest(),
                  'managedIdentity': harness.identity, 'publicFunctionsReplaced': 0,
                  'postgresFunctions': harness.data("SELECT coalesce(jsonb_agg(jsonb_build_object('name',p.proname,'bodyMd5',md5(replace(p.prosrc,E'\\r\\n',E'\\n')))), '[]'::jsonb) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN ('prevent_connection_permanent_id_reuse','record_connection_tombstone','recheck_connection_permanent_id_reuse')"),
                  'cases': receipts}
        output.write_text(json.dumps(result, indent=2, ensure_ascii=True) + '\n', encoding='utf-8')
    print(json.dumps({'receipt': str(output), 'cases': [{'mode': case['mode'], 'isolation': case['isolation'], 'verdict': case['verdict']} for case in receipts]}))
    return 1 if any(case['verdict'] == 'FAIL' for case in receipts) else 0


if __name__ == '__main__':
    sys.exit(main())
