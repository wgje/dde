"""Real PostgreSQL concurrency regression in the one explicitly named managed sandbox.

This script never starts/stops Docker or a database. It replaces only the nested
routine-completion subcall with a synthetic fixture, then restores its exact
catalog definition. Server lock conflicts are real: the fixture never raises a
synthetic SQLSTATE. This is not production-lock-path or real-device acceptance.
Run only while the root coordinator owns the sandbox and no other SQL fixture
is replacing sync_increment_routine_completion.
"""
import argparse
import hashlib
import json
import queue
import re
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

EXPECTED_CONTAINER = 'f7d2c2f101c9a8f828c204b6657d8e07d7825b84a3be5f81d3987e64b162de75'
ROOT = Path(__file__).resolve().parents[2]


def literal(value):
    return "'" + str(value).replace("'", "''") + "'"


def json_sql(value):
    return literal(json.dumps(value, separators=(',', ':'))) + '::jsonb'


def require(ok, label):
    if not ok:
        raise AssertionError(label)


class Session:
    """A persistent psql client; client-side echo barriers survive an aborted tx."""
    def __init__(self, harness, label):
        self.harness = harness
        self.name = 'dbchain-' + harness.run_id[:10] + '-' + label
        self.proc = subprocess.Popen(harness.psql(False), stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     text=True, encoding='utf-8', bufsize=1)
        self.proc.stdin.reconfigure(newline='\n')
        self.events = queue.Queue()
        self.stdout = []
        self.stderr = []
        self.partial = {}
        self.closed = False

        def read_stdout():
            for line in self.proc.stdout:
                value = line.rstrip('\r\n')
                self.stdout.append(value)
                self.events.put(value)
            self.events.put(None)

        def read_stderr():
            for line in self.proc.stderr:
                self.stderr.append(line.rstrip('\r\n'))

        self.out_thread = threading.Thread(target=read_stdout, daemon=True)
        self.err_thread = threading.Thread(target=read_stderr, daemon=True)
        self.out_thread.start()
        self.err_thread.start()
        self.send_wait("SET application_name=" + literal(self.name) +
                       "; SET statement_timeout='12s'; SET deadlock_timeout='100ms'")
        self.pid = int(self.send_wait('SELECT pg_backend_pid()')[-1])

    def send(self, sql):
        marker = 'BARRIER_' + uuid.uuid4().hex
        self.proc.stdin.write(sql.rstrip().rstrip(';') + ';\n\\echo ' + marker + '\n')
        self.proc.stdin.flush()
        self.partial[marker] = []
        return marker

    def poll(self, marker, timeout=0):
        values = self.partial[marker]
        deadline = time.monotonic() + timeout
        while True:
            try:
                value = self.events.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                return None
            if value is None:
                raise RuntimeError('psql exited before barrier: ' + self.name)
            if value == marker:
                del self.partial[marker]
                return values
            values.append(value)

    def wait(self, marker, timeout=16):
        result = self.poll(marker, timeout)
        if result is None:
            raise TimeoutError('psql statement barrier timed out: ' + self.name)
        return result

    def send_wait(self, sql, timeout=16):
        return self.wait(self.send(sql), timeout)

    def close(self):
        if self.closed:
            return
        if self.proc.poll() is None:
            try:
                self.send_wait('ROLLBACK', timeout=2)
            except Exception:
                self.harness.run('SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid=' +
                                 str(self.pid) + ' AND application_name=' + literal(self.name), ok=False)
            try:
                self.proc.stdin.write('\\q\n')
                self.proc.stdin.flush()
                self.proc.stdin.close()
                self.proc.wait(timeout=4)
            except Exception:
                self.harness.run('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid=' +
                                 str(self.pid) + ' AND application_name=' + literal(self.name), ok=False)
                try:
                    self.proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait(timeout=3)
        self.out_thread.join(timeout=2)
        self.err_thread.join(timeout=2)
        self.closed = True


class Harness:
    def __init__(self, container, database, socket, expected_image_id):
        require(container == EXPECTED_CONTAINER, 'only the root-designated exact container is allowed')
        require(database == 'sandbox' and socket == '/tmp', 'only the local managed sandbox socket is allowed')
        require(re.fullmatch(r'sha256:[0-9a-f]{64}', expected_image_id) is not None, 'expected image ID must be an exact sha256 digest')
        fields = {
            'id': '{{.Id}}', 'labels': '{{json .Config.Labels}}',
            'network': '{{.HostConfig.NetworkMode}}', 'restart': '{{.HostConfig.RestartPolicy.Name}}',
            'running': '{{.State.Running}}', 'image': '{{.Config.Image}}', 'imageId': '{{.Image}}',
        }
        inspected = {}
        for key, template in fields.items():
            response = subprocess.run(['docker', 'inspect', '--format', template, container],
                                      check=True, capture_output=True, text=True, timeout=15)
            inspected[key] = response.stdout.strip()
        labels = json.loads(inspected['labels'])
        require(inspected['id'] == EXPECTED_CONTAINER, 'container identity drift')
        require(labels.get('codex.postgres-sandbox.managed') == 'true', 'managed label missing')
        sandbox_id = labels.get('codex.postgres-sandbox.id', '')
        require(str(uuid.UUID(sandbox_id)) == sandbox_id, 'managed sandbox UUID label is invalid')
        require(inspected['network'] == 'none' and inspected['restart'] == 'no', 'sandbox isolation/restart drift')
        require(inspected['running'] == 'true', 'sandbox is not already running')
        require(inspected['imageId'] == expected_image_id, 'immutable managed image ID mismatch')
        self.identity = {**inspected, 'labels': labels}
        self.container = container
        self.database = database
        self.socket = socket
        self.run_id = uuid.uuid4().hex
        self.schema = 'nf_dbchain_' + self.run_id
        self.owner = str(uuid.uuid4())
        self.sessions = []
        self.commands = []
        self.installed = False
        self.fixture_md5 = None
        self.original = None
        self.guard = None
        require(self.scalar("SELECT current_database()='sandbox' AND inet_server_addr() IS NULL") == 't',
                'database/socket identity mismatch')
        platform = self.data("SELECT jsonb_build_object('auth',to_regprocedure('auth.uid()') IS NOT NULL AND to_regclass('auth.users') IS NOT NULL,"
                             "'storage',to_regclass('storage.objects') IS NOT NULL AND to_regclass('storage.buckets') IS NOT NULL,"
                             "'vault',to_regclass('vault.decrypted_secrets') IS NOT NULL AND EXISTS(SELECT 1 FROM pg_extension WHERE extname='supabase_vault'),"
                             "'roles',(SELECT count(*)=3 FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')))")
        require(all(platform.get(key) is True for key in ['auth', 'storage', 'vault', 'roles']),
                'managed Supabase Auth/Storage/real-Vault/API-role capability check failed')
        self.identity['supabaseProfileCapabilities'] = platform
        self.identity['expectedImageId'] = expected_image_id
        require(self.scalar("SELECT capabilities @> '[\"command-envelope-v1\",\"field-lww-v1\",\"domain-apply-v1\"]'::jsonb FROM public.sync_protocol_state WHERE scope='global'") == 't',
                'all three command/projection/domain capabilities must already be enabled')

    def psql(self, stop=True):
        return ['docker', 'exec', '-i', self.container, 'psql', '-X', '-qAt', '--no-password',
                '-v', 'ON_ERROR_STOP=' + ('1' if stop else '0'), '-v', 'VERBOSITY=verbose',
                '-h', self.socket, '-U', 'postgres', '-d', self.database]

    def run(self, sql, ok=True, timeout=20):
        # Binary stdin preserves exact function-body bytes on Windows. Text-mode
        # communicate() rewrites LF to CRLF even when the source/preimage is LF.
        result = subprocess.run(self.psql(), input=sql.encode('utf-8'),
                                capture_output=True, timeout=timeout)
        result.stdout = result.stdout.decode('utf-8')
        result.stderr = result.stderr.decode('utf-8')
        if ok and result.returncode:
            raise RuntimeError(result.stderr)
        return result

    def scalar(self, sql):
        lines = self.run(sql).stdout.strip().splitlines()
        require(bool(lines), 'SQL scalar result missing')
        return lines[-1]

    def data(self, sql):
        return json.loads(self.scalar(sql))

    def session(self, label):
        item = Session(self, label)
        self.sessions.append(item)
        return item

    def wait_lock(self, session):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            found = self.scalar('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=' + str(session.pid) +
                                ' AND application_name=' + literal(session.name) + " AND wait_event_type='Lock')")
            if found == 't':
                return
            time.sleep(.04)
        raise TimeoutError('server lock wait was not observed: ' + session.name)

    def command(self, scenario='plain', target=0):
        operation, entity = str(uuid.uuid4()), str(uuid.uuid4())
        payload = {
            'schemaVersion': 1, 'operationId': operation, 'ownerUserId': self.owner,
            'installationId': 'synthetic-db-chain-' + self.run_id, 'deviceId': 'synthetic-two-session',
            'logicalClock': {'physicalMs': 1796083200000, 'logical': len(self.commands) + 1},
            'entityType': 'routine_completion', 'entityId': entity, 'command': 'routine_completion.create',
            'intent': {'kind': 'synthetic-concurrency'}, 'normalizedResultPatch': {
                'routine_completion': {'id': entity, 'routine_task_id': str(uuid.uuid4()),
                                       'date': '2026-12-01', 'increment': 1}},
        }
        self.commands.append(payload)
        self.run('INSERT INTO ' + self.schema + '.control VALUES (' +
                 ','.join([literal(operation), literal(scenario), str(target)]) + ')')
        return payload

    def authenticate(self, session, isolation='READ COMMITTED'):
        session.send_wait('BEGIN ISOLATION LEVEL ' + isolation +
                          '; SELECT set_config(\'request.jwt.claim.sub\',' + literal(self.owner) + ',true);' +
                          ' SELECT set_config(\'request.jwt.claims\',' +
                          literal(json.dumps({'sub': self.owner, 'role': 'authenticated'})) + ',true)')

    def call(self, payload):
        return 'SELECT public.sync_apply_offline_command(' + json_sql(payload) + ')'

    def status(self, payload):
        return self.data("SELECT set_config('request.jwt.claim.sub'," + literal(self.owner) + ',false);' +
                         "SELECT public.sync_get_offline_command_status(" + json_sql({'operationId': payload['operationId']}) + ')')

    def counts(self, payload):
        op, entity = literal(payload['operationId']), literal(payload['entityId'])
        return self.data("SELECT jsonb_build_object('commands',(SELECT count(*) FROM public.sync_command_log WHERE operation_id=" + op +
                         "),'domainReceipts',(SELECT count(*) FROM public.sync_command_domain_apply_log WHERE operation_id=" + op +
                         "),'nestedReceipts',(SELECT count(*) FROM public.sync_operation_log WHERE operation_id=" + op +
                         "),'effects',COALESCE((SELECT writes FROM " + self.schema + '.effects WHERE entity_id=' + entity +
                         "),0),'projectionEvents',(SELECT count(*) FROM " + self.schema + '.projection_events WHERE entity_id=' + entity + '))')

    def retry(self, payload):
        self.run("BEGIN; SELECT set_config('request.jwt.claim.sub'," + literal(self.owner) + ',true);' + self.call(payload) + ';COMMIT')

    def verify_once(self, payload, expected_attempts=1):
        self.retry(payload)
        self.retry(payload)
        status, counts = self.status(payload), self.counts(payload)
        require(status.get('appliedToDomainTables') is True, 'same-operation retry did not reach domain success')
        require(status.get('domainAttemptCount') == expected_attempts, 'durable attempt history count mismatch')
        require(counts == {'commands': 1, 'domainReceipts': 1, 'nestedReceipts': 1, 'effects': 1, 'projectionEvents': 1},
                'command/domain/receipt/projection was not exactly once: ' + repr(counts))
        return {'operationId': payload['operationId'], 'receipt': status, 'counts': counts}

    def function_catalog(self):
        return self.data("SELECT jsonb_build_object('definition',pg_get_functiondef(p.oid),'bodyMd5',md5(p.prosrc)," +
                         "'owner',p.proowner,'acl',p.proacl::text,'config',p.proconfig) FROM pg_proc p " +
                         "WHERE p.oid='public.sync_increment_routine_completion(jsonb)'::regprocedure")

    def install(self):
        self.original = self.function_catalog()
        setup = '''BEGIN;
CREATE SCHEMA __SCHEMA__;
COMMENT ON SCHEMA __SCHEMA__ IS '__RUN__';
CREATE TABLE __SCHEMA__.control(operation_id uuid PRIMARY KEY,scenario text NOT NULL,target integer NOT NULL);
CREATE TABLE __SCHEMA__.locks(id integer PRIMARY KEY,value integer NOT NULL);
INSERT INTO __SCHEMA__.locks VALUES (1,0),(2,0),(3,0),(4,0);
CREATE TABLE __SCHEMA__.ssi(id integer PRIMARY KEY,value integer NOT NULL);
INSERT INTO __SCHEMA__.ssi VALUES (1,0),(2,0);
CREATE TABLE __SCHEMA__.effects(entity_id uuid PRIMARY KEY,writes integer NOT NULL);
CREATE TABLE __SCHEMA__.projection_events(entity_id uuid NOT NULL);
CREATE FUNCTION __SCHEMA__.audit_projection() RETURNS trigger LANGUAGE plpgsql AS $audit$
BEGIN
  IF NEW.user_id='__OWNER__'::uuid THEN INSERT INTO __SCHEMA__.projection_events VALUES(NEW.entity_id); END IF;
  RETURN NEW;
END;
$audit$;
CREATE TRIGGER __TRIGGER__ AFTER INSERT OR UPDATE ON public.sync_command_projection
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.audit_projection();
CREATE OR REPLACE FUNCTION public.sync_increment_routine_completion(payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $fixture$
DECLARE v_replay jsonb; v_control __SCHEMA__.control%ROWTYPE; v_id uuid:=(payload->'routine_completion'->>'id')::uuid; v_writes integer;
BEGIN
  SELECT * INTO v_control FROM __SCHEMA__.control WHERE operation_id=(payload->>'operation_id')::uuid;
  IF NOT FOUND OR auth.uid() IS DISTINCT FROM '__OWNER__'::uuid THEN
    RETURN jsonb_build_object('status','rejected','reason','synthetic-fixture-owner-or-control-missing');
  END IF;
  -- Use the real shared resolver before the synthetic write/lock subcall.
  v_replay:=public.sync_resolve_operation_replay((payload->>'operation_id')::uuid,auth.uid(),payload);
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  INSERT INTO __SCHEMA__.effects VALUES(v_id,1)
    ON CONFLICT(entity_id) DO UPDATE SET writes=effects.writes+1 RETURNING writes INTO v_writes;
  INSERT INTO public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,result_payload)
    VALUES((payload->>'operation_id')::uuid,auth.uid(),'routine-completion',v_id,'applied',jsonb_build_object('status','applied'));
  IF v_control.scenario IN ('deadlock','lock-timeout') THEN
    PERFORM id FROM __SCHEMA__.locks WHERE id=v_control.target FOR UPDATE;
  ELSIF v_control.scenario='repeatable-read' THEN
    UPDATE __SCHEMA__.locks SET value=value+1 WHERE id=v_control.target;
  END IF;
  RETURN jsonb_build_object('status','applied','completion_count',v_writes);
END;
$fixture$;
COMMIT;
'''
        self.trigger = 'nf_dbchain_audit_' + self.run_id[:16]
        self.setup_sql = setup.replace('__SCHEMA__', self.schema).replace('__RUN__', self.run_id).replace('__OWNER__', self.owner).replace('__TRIGGER__', self.trigger)
        require('RAISE' not in self.setup_sql, 'fixture must not synthesize SQLSTATEs')
        self.run(self.setup_sql)
        self.installed = True
        self.fixture_md5 = self.function_catalog()['bodyMd5']

    def cleanup(self):
        for session in self.sessions:
            if session is not self.guard:
                session.close()
        if not self.installed:
            if self.guard is not None:
                self.guard.close()
            return {'restored': True, 'installed': False}
        current = self.function_catalog()
        require(current['bodyMd5'] == self.fixture_md5, 'concurrent function edit: refusing to overwrite it')
        require(re.fullmatch(r'nf_dbchain_[0-9a-f]{32}', self.schema) is not None, 'synthetic cleanup scope invalid')
        require(self.scalar('SELECT obj_description(oid,\'pg_namespace\') FROM pg_namespace WHERE nspname=' + literal(self.schema)) == self.run_id,
                'synthetic schema ownership marker drift')
        ops = 'ARRAY[' + ','.join(literal(c['operationId']) for c in self.commands) + ']::uuid[]'
        entities = 'ARRAY[' + ','.join(literal(c['entityId']) for c in self.commands) + ']::uuid[]'
        owner = literal(self.owner)
        restore = self.original['definition'].rstrip().rstrip(';') + ';'
        sql = 'BEGIN;' + restore + 'DROP TRIGGER ' + self.trigger + ' ON public.sync_command_projection;'
        sql += 'DELETE FROM public.sync_command_domain_apply_log WHERE user_id=' + owner + ' AND operation_id=ANY(' + ops + ');'
        sql += 'DELETE FROM public.sync_command_log WHERE user_id=' + owner + ' AND operation_id=ANY(' + ops + ');'
        sql += 'DELETE FROM public.sync_operation_log WHERE user_id=' + owner + ' AND operation_id=ANY(' + ops + ');'
        sql += 'DELETE FROM public.sync_command_projection WHERE user_id=' + owner + ' AND entity_id=ANY(' + entities + ');'
        sql += 'DROP SCHEMA ' + self.schema + ' CASCADE;COMMIT;'
        self.run(sql)
        after = self.function_catalog()
        changed = [key for key in self.original if after.get(key) != self.original[key]]
        require(after == self.original, 'function definition/owner/ACL/config restoration mismatch: ' +
                json.dumps({'fields': changed, 'beforeBodyMd5': self.original['bodyMd5'],
                            'afterBodyMd5': after['bodyMd5'],
                            'beforeDefinitionSha256': hashlib.sha256(self.original['definition'].encode('utf-8')).hexdigest(),
                            'afterDefinitionSha256': hashlib.sha256(after['definition'].encode('utf-8')).hexdigest()}))
        self.installed = False
        if self.guard is not None:
            self.guard.close()
        return {'restored': True, 'functionCatalogEqual': True, 'syntheticSchemaRemoved': True}


def deadlock_case(h):
    a, b = h.session('deadlock-a'), h.session('deadlock-b')
    pa, pb = h.command('deadlock', 2), h.command('deadlock', 1)
    h.authenticate(a)
    h.authenticate(b)
    a.send_wait('SELECT id FROM ' + h.schema + '.locks WHERE id=1 FOR UPDATE')
    b.send_wait('SELECT id FROM ' + h.schema + '.locks WHERE id=2 FOR UPDATE')
    ma = a.send(h.call(pa))
    h.wait_lock(a)
    mb = b.send(h.call(pb))
    first = None
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline and first is None:
        if a.poll(ma, .03) is not None:
            first = a
        elif b.poll(mb, .03) is not None:
            first = b
    require(first is not None, 'no real deadlock victim completed')
    first.send_wait('COMMIT')
    other, marker = (b, mb) if first is a else (a, ma)
    other.wait(marker)
    other.send_wait('COMMIT')
    a.close()
    b.close()
    receipts = [h.status(pa), h.status(pb)]
    failures = [(p, r) for p, r in zip([pa, pb], receipts) if r.get('domainApplyStatus') == 'domain-apply-error']
    require(len(failures) == 1, 'expected exactly one caught deadlock error receipt')
    failed, receipt = failures[0]
    require(receipt.get('domainApplyResult', {}).get('sqlState') == '40P01', 'actual deadlock SQLSTATE missing')
    require(receipt.get('status') == 'reconciliation-pending' and receipt.get('appliedToDomainTables') is False,
            'deadlock must remain pending, never ACK')
    before = h.counts(failed)
    require(before['effects'] == 0 and before['nestedReceipts'] == 0 and before['projectionEvents'] == 1,
            'deadlock failed block did not roll back domain/receipt atomically')
    h.run('UPDATE ' + h.schema + '.control SET scenario=\'plain\' WHERE operation_id=' + literal(failed['operationId']))
    return {'event': '40P01', 'scope': 'real server deadlock caught in domain subtransaction; outer command accepted',
            'pendingReceipt': receipt, 'beforeRetry': before, 'afterReplay': [h.verify_once(p, 2 if p is failed else 1) for p in [pa, pb]]}


def lock_timeout_case(h):
    holder, caller = h.session('timeout-holder'), h.session('timeout-caller')
    payload = h.command('lock-timeout', 3)
    holder.send_wait('BEGIN;SELECT id FROM ' + h.schema + '.locks WHERE id=3 FOR UPDATE')
    h.authenticate(caller)
    caller.send_wait("SET LOCAL lock_timeout='250ms';" + h.call(payload))
    caller.send_wait('COMMIT')
    holder.send_wait('ROLLBACK')
    holder.close()
    caller.close()
    receipt, counts = h.status(payload), h.counts(payload)
    require(receipt.get('domainApplyResult', {}).get('sqlState') == '55P03', 'actual lock timeout SQLSTATE missing')
    require(receipt.get('status') == 'reconciliation-pending' and receipt.get('appliedToDomainTables') is False,
            'lock timeout must preserve pending')
    require(counts['effects'] == 0 and counts['nestedReceipts'] == 0 and counts['projectionEvents'] == 1,
            'lock timeout did not roll back the nested write/receipt')
    return {'event': '55P03', 'scope': 'real server lock_timeout caught in domain subtransaction',
            'pendingReceipt': receipt, 'beforeRetry': counts, 'afterReplay': h.verify_once(payload, 2)}


def repeatable_read_case(h):
    stale, writer = h.session('rr-stale'), h.session('rr-writer')
    payload = h.command('repeatable-read', 4)
    h.authenticate(stale, 'REPEATABLE READ')
    stale.send_wait('SELECT value FROM ' + h.schema + '.locks WHERE id=4')
    writer.send_wait('UPDATE ' + h.schema + '.locks SET value=value+1 WHERE id=4')
    stale.send_wait(h.call(payload))
    stale.send_wait('COMMIT')
    stale.close()
    writer.close()
    receipt, counts = h.status(payload), h.counts(payload)
    require(receipt.get('domainApplyResult', {}).get('sqlState') == '40001', 'real concurrent-update serialization failure missing')
    require(receipt.get('status') == 'reconciliation-pending' and receipt.get('appliedToDomainTables') is False,
            'serialization failure must preserve pending')
    require(counts['effects'] == 0 and counts['nestedReceipts'] == 0 and counts['projectionEvents'] == 1,
            'serialization failure did not roll back the nested write/receipt')
    return {'event': '40001', 'scope': 'real REPEATABLE READ concurrent-update error caught in domain subtransaction',
            'pendingReceipt': receipt, 'beforeRetry': counts, 'afterReplay': h.verify_once(payload, 2)}


def operation_busy_case(h):
    holder, caller = h.session('busy-holder'), h.session('busy-caller')
    payload = h.command()
    operation = literal(payload['operationId'])
    holder.send_wait('BEGIN;SELECT pg_advisory_xact_lock(hashtextextended(' + operation + ',0))')
    h.authenticate(caller)
    caller.send_wait(h.call(payload))
    caller.send_wait('COMMIT')
    receipt, counts = h.status(payload), h.counts(payload)
    require(receipt.get('domainApplyStatus') == 'reconciliation-pending' and
            receipt.get('domainApplyResult', {}).get('reason') == 'operation_in_progress',
            'real shared resolver did not record the held operation lock')
    require(receipt.get('status') == 'reconciliation-pending' and receipt.get('domainRetryable') is True
            and receipt.get('appliedToDomainTables') is False, 'operation lock miss did not preserve pending')
    require(counts == {'commands': 1, 'domainReceipts': 1, 'nestedReceipts': 0, 'effects': 0, 'projectionEvents': 1},
            'operation lock miss performed an unclaimed domain write: ' + repr(counts))
    holder.send_wait('ROLLBACK')
    holder.close()
    caller.close()
    recovered = h.verify_once(payload, 2)

    exhausted = h.command()
    bound_holder = h.session('busy-bound-holder')
    bound_holder.send_wait('BEGIN;SELECT pg_advisory_xact_lock(hashtextextended(' + literal(exhausted['operationId']) + ',0))')
    for _ in range(11):
        h.retry(exhausted)
    bound_receipt, bound_counts = h.status(exhausted), h.counts(exhausted)
    require(bound_receipt.get('status') == 'rejected' and bound_receipt.get('domainRetryable') is False
            and bound_receipt.get('domainAttemptCount') == 8
            and len(bound_receipt.get('domainAttemptHistory', [])) == 8,
            'real operation lock misses bypassed the durable eight-attempt limit')
    require(bound_counts['effects'] == 0 and bound_counts['nestedReceipts'] == 0
            and bound_counts['projectionEvents'] == 1, 'exhausted busy retries duplicated a side effect')
    bound_holder.send_wait('ROLLBACK')
    bound_holder.close()
    h.retry(exhausted)
    require(h.counts(exhausted) == bound_counts and h.status(exhausted).get('domainRetryable') is False,
            'exhausted operation lock outcome was silently rescheduled after release')
    return {'event': 'operation_in_progress',
            'scope': 'real shared stable resolver pg_try_advisory_xact_lock miss before any domain write',
            'pendingReceipt': receipt, 'beforeRetry': counts, 'afterReplay': recovered,
            'boundedReceipt': bound_receipt, 'boundedCounts': bound_counts}


def serializable_abort_case(h):
    a, b = h.session('ssi-a'), h.session('ssi-b')
    pa, pb = h.command(), h.command()
    h.authenticate(a, 'SERIALIZABLE')
    h.authenticate(b, 'SERIALIZABLE')
    a.send_wait('SELECT sum(value) FROM ' + h.schema + '.ssi')
    b.send_wait('SELECT sum(value) FROM ' + h.schema + '.ssi')
    a.send_wait(h.call(pa))
    b.send_wait(h.call(pb))
    # These writes are deliberately outside the exception-catching domain RPC.
    a.send_wait('UPDATE ' + h.schema + '.ssi SET value=value+1 WHERE id=1')
    b.send_wait('UPDATE ' + h.schema + '.ssi SET value=value+1 WHERE id=2')
    a.send_wait('COMMIT')
    b.send_wait('COMMIT')
    a.close()
    b.close()
    errors = '\n'.join(a.stderr + b.stderr)
    require(re.search(r'ERROR:\s+40001:', errors) is not None, 'real outer transaction SQLSTATE 40001 was not observed')
    states = [(p, h.counts(p)) for p in [pa, pb]]
    absent = [(p, c) for p, c in states if c['commands'] == 0]
    require(len(absent) == 1, 'expected exactly one full transaction abort')
    failed, counts = absent[0]
    require(all(v == 0 for v in counts.values()), 'outer abort retained a partial command/projection/domain effect')
    receipt = h.status(failed)
    require(receipt.get('reason') == 'offline-command-not-found' and receipt.get('appliedToDomainTables') is not True,
            'aborted operation must not have a success receipt')
    return {'event': '40001', 'scope': 'real SERIALIZABLE failure outside RPC aborts the entire transaction',
            'pendingEvidence': 'original synthetic envelope retained in this report; server absence is not an ACK',
            'abortedOperationId': failed['operationId'], 'afterAbort': counts, 'serverReadback': receipt,
            'serverErrors': a.stderr + b.stderr, 'afterReplay': [h.verify_once(pa), h.verify_once(pb)]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--container', default=EXPECTED_CONTAINER)
    parser.add_argument('--expected-image-id', required=True, help='exact immutable managed image sha256 ID from root inspection')
    parser.add_argument('--database', default='sandbox')
    parser.add_argument('--socket', default='/tmp')
    parser.add_argument('--synthetic-only', action='store_true', required=True)
    parser.add_argument('--output', required=True, help='new JSON report file; never overwritten')
    args = parser.parse_args()
    output = Path(args.output).resolve()
    preimage = output.with_suffix('.preimage.sql')
    setup = output.with_suffix('.synthetic-setup.sql')
    require(not output.exists() and not preimage.exists() and not setup.exists(), 'evidence output already exists')
    output.parent.mkdir(parents=True, exist_ok=True)
    report = {'pass': False, 'executed': True, 'productionProof': False, 'syntheticOnly': True,
              'scriptSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(), 'cases': {}}
    h = None
    failure = None
    try:
        h = Harness(args.container, args.database, args.socket, args.expected_image_id)
        report['sandbox'] = h.identity
        report['syntheticOwner'] = h.owner
        guard = h.session('fixture-owner')
        h.guard = guard
        require(guard.send_wait("SELECT pg_try_advisory_lock(hashtextextended('nf-db-chain-concurrency-harness',0))")[-1] == 't',
                'another concurrency fixture owns the sandbox')
        h.install()
        with preimage.open('x', encoding='utf-8', newline='\n') as target:
            target.write(h.original['definition'])
        with setup.open('x', encoding='utf-8', newline='\n') as target:
            target.write(h.setup_sql)
        for name, case in [('deadlock', deadlock_case), ('lockTimeout', lock_timeout_case),
                           ('repeatableRead', repeatable_read_case), ('operationBusy', operation_busy_case),
                           ('serializableOuterAbort', serializable_abort_case)]:
            report['cases'][name] = case(h)
        report['pass'] = True
    except Exception as error:
        failure = error
        report['error'] = str(error)
    finally:
        if h is not None:
            report['syntheticCommands'] = h.commands
            try:
                report['cleanup'] = h.cleanup()
            except Exception as error:
                report['cleanup'] = {'restored': False, 'error': str(error)}
                report['pass'] = False
                failure = failure or error
            finally:
                if h.guard is not None:
                    h.guard.close()
        with output.open('x', encoding='utf-8', newline='\n') as target:
            json.dump(report, target, indent=2)
            target.write('\n')
        print(json.dumps({'pass': report['pass'], 'report': str(output), 'cleanup': report.get('cleanup')}, indent=2))
    return 1 if failure else 0


if __name__ == '__main__':
    sys.exit(main())
