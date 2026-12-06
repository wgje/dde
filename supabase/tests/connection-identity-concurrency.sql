-- Synthetic-only real two-connection concurrency evidence for migration
-- 20261207090000_connection_identity_version.sql.
--
-- Requires dblink and a disposable database. Run after the consolidated init,
-- which contains migration 090. The test covers:
--   1. two concurrent v2 inserts in dual do not create a floor or serialize on
--      the hard-rollout advisory lock;
--   2. legacy requests remain admitted in dual;
--   3. an explicit service_role hard rollout waits for an in-flight legacy
--      shared-lock holder instead of racing it;
--   4. after hard, legacy is rejected while v2 passes.
CREATE EXTENSION IF NOT EXISTS dblink;

DROP TABLE IF EXISTS public.connection_identity_gate_probe;
CREATE TABLE public.connection_identity_gate_probe (
  owner_id uuid NOT NULL,
  outcome text NOT NULL,
  sqlstate text,
  message text,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

DO $fixtures$
DECLARE
  owner_a uuid := '0a090000-0000-4000-8000-00000000000a';
  owner_b uuid := '0a090000-0000-4000-8000-00000000000b';
  owner_c uuid := '0a090000-0000-4000-8000-00000000000c';
  project_a uuid := '0a090000-0000-4000-8000-0000000000a1';
  project_b uuid := '0a090000-0000-4000-8000-0000000000b1';
  project_c uuid := '0a090000-0000-4000-8000-0000000000c1';
BEGIN
  PERFORM set_config('request.headers', '{"x-nanoflow-connection-identity":"2"}', false);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', false);
  DELETE FROM public.connections WHERE project_id IN (project_a, project_b, project_c);
  DELETE FROM public.connection_tombstones WHERE project_id IN (project_a, project_b, project_c);
  DELETE FROM public.tasks WHERE project_id IN (project_a, project_b, project_c);
  DELETE FROM public.projects WHERE id IN (project_a, project_b, project_c);
  DELETE FROM public.connection_identity_owner_floors WHERE owner_id IN (owner_a, owner_b, owner_c);
  DELETE FROM public.connection_identity_rollout WHERE owner_id IN (owner_a, owner_b, owner_c);
  DELETE FROM auth.users WHERE id IN (owner_a, owner_b, owner_c);

  INSERT INTO auth.users(id) VALUES (owner_a), (owner_b), (owner_c);
  INSERT INTO public.projects(id, owner_id, title) VALUES
    (project_a, owner_a, 'concurrency owner a'),
    (project_b, owner_b, 'concurrency owner b'),
    (project_c, owner_c, 'concurrency owner c');
  INSERT INTO public.tasks(id, project_id, title, content, stage) VALUES
    ('0a090000-0000-4000-8000-0000000000a2', project_a, 'a2', 'body', 1),
    ('0a090000-0000-4000-8000-0000000000a3', project_a, 'a3', 'body', 1),
    ('0a090000-0000-4000-8000-0000000000b2', project_b, 'b2', 'body', 1),
    ('0a090000-0000-4000-8000-0000000000b3', project_b, 'b3', 'body', 1),
    ('0a090000-0000-4000-8000-0000000000c2', project_c, 'c2', 'body', 1),
    ('0a090000-0000-4000-8000-0000000000c3', project_c, 'c3', 'body', 1);
  INSERT INTO public.connection_identity_rollout(owner_id, mode, reason, updated_by)
    VALUES
      (owner_a, 'dual', 'concurrency setup', 'synthetic'),
      (owner_b, 'dual', 'concurrency setup', 'synthetic'),
      (owner_c, 'dual', 'concurrency setup', 'synthetic');
END;
$fixtures$;

DO $concurrency$
DECLARE
  owner_a uuid := '0a090000-0000-4000-8000-00000000000a';
  owner_b uuid := '0a090000-0000-4000-8000-00000000000b';
  owner_c uuid := '0a090000-0000-4000-8000-00000000000c';
  project_a uuid := '0a090000-0000-4000-8000-0000000000a1';
  project_b uuid := '0a090000-0000-4000-8000-0000000000b1';
  project_c uuid := '0a090000-0000-4000-8000-0000000000c1';
  owner_a_claims text := '{"sub":"0a090000-0000-4000-8000-00000000000a","role":"authenticated"}';
  owner_b_claims text := '{"sub":"0a090000-0000-4000-8000-00000000000b","role":"authenticated"}';
  owner_c_claims text := '{"sub":"0a090000-0000-4000-8000-00000000000c","role":"authenticated"}';
  service_c_claims text := '{"sub":"0a090000-0000-4000-8000-00000000000c","role":"service_role"}';
  v2_headers text := '{"x-nanoflow-connection-identity":"2"}';
  legacy_headers text := '{}';
  waiting integer;
  status_a text;
  status_b text;
  probe_result text;
  outcome text;
  message text;
  drained integer;
BEGIN
  PERFORM dblink_connect('ca', format('dbname=%s host=/tmp port=%s user=postgres', current_database(), current_setting('port')));
  PERFORM dblink_connect('cb', format('dbname=%s host=/tmp port=%s user=postgres', current_database(), current_setting('port')));

  -- Race 1: two v2 inserts in dual. There is no hard activation and therefore no
  -- exclusive owner lock. Both independent relation ids must survive.
  PERFORM dblink_exec('ca', format('SET request.jwt.claim.sub = %L; SET request.jwt.claims = %L; SET request.headers = %L;', owner_a::text, owner_a_claims, v2_headers));
  PERFORM dblink_exec('cb', format('SET request.jwt.claim.sub = %L; SET request.jwt.claims = %L; SET request.headers = %L;', owner_a::text, owner_a_claims, v2_headers));
  PERFORM dblink_exec('ca', 'BEGIN');
  PERFORM dblink_exec('cb', 'BEGIN');
  PERFORM dblink_send_query('ca', format(
    'INSERT INTO public.connections(id, project_id, source_id, target_id, identity_version, updated_at) VALUES (%L, %L, %L, %L, 2, now())',
    '0a090000-0000-4000-8000-0000000000a4', project_a,
    '0a090000-0000-4000-8000-0000000000a2', '0a090000-0000-4000-8000-0000000000a3'));
  PERFORM dblink_send_query('cb', format(
    'INSERT INTO public.connections(id, project_id, source_id, target_id, identity_version, updated_at) VALUES (%L, %L, %L, %L, 2, now())',
    '0a090000-0000-4000-8000-0000000000a5', project_a,
    '0a090000-0000-4000-8000-0000000000a2', '0a090000-0000-4000-8000-0000000000a3'));
  PERFORM pg_sleep(0.2);
  SELECT status INTO status_a FROM dblink_get_result('ca') AS t(status text);
  LOOP
    SELECT count(*) INTO drained FROM dblink_get_result('ca') AS t(status text);
    EXIT WHEN drained = 0;
  END LOOP;
  SELECT status INTO status_b FROM dblink_get_result('cb') AS t(status text);
  LOOP
    SELECT count(*) INTO drained FROM dblink_get_result('cb') AS t(status text);
    EXIT WHEN drained = 0;
  END LOOP;
  PERFORM dblink_exec('ca', 'COMMIT');
  PERFORM dblink_exec('cb', 'COMMIT');
  IF status_a IS DISTINCT FROM 'INSERT 0 1' OR status_b IS DISTINCT FROM 'INSERT 0 1' THEN
    RAISE EXCEPTION 'FAIL: concurrent dual v2 inserts: %, %', status_a, status_b;
  END IF;
  IF (SELECT count(*) FROM public.connections WHERE project_id=project_a AND identity_version=2) <> 2 THEN
    RAISE EXCEPTION 'FAIL: concurrent dual v2 rows were not retained';
  END IF;
  IF EXISTS (SELECT 1 FROM public.connection_identity_owner_floors WHERE owner_id=owner_a) THEN
    RAISE EXCEPTION 'FAIL: dual v2 inserts activated a floor';
  END IF;
  SELECT count(*) INTO waiting FROM pg_stat_activity
   WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory';
  IF waiting <> 0 THEN
    RAISE EXCEPTION 'FAIL: dual v2 inserts waited on an advisory activation lock';
  END IF;
  RAISE NOTICE 'PASS: concurrent dual v2 inserts stay independent and floor-free';

  -- Race 2: legacy pre-request is admitted in dual under the shared lock.
  PERFORM dblink_exec('ca', format('SET request.jwt.claim.sub = %L; SET request.jwt.claims = %L; SET request.headers = %L;', owner_b::text, owner_b_claims, legacy_headers));
  PERFORM dblink_exec('ca', 'BEGIN');
  SELECT status INTO status_a FROM dblink('ca', 'SELECT public.enforce_connection_identity_request()') AS t(status text);
  PERFORM dblink_exec('ca', 'COMMIT');
  RAISE NOTICE 'PASS: legacy request is admitted in dual';

  -- Race 3: hard rollout must wait for an in-flight legacy shared-lock holder.
  PERFORM dblink_exec('ca', format('SET request.jwt.claim.sub = %L; SET request.jwt.claims = %L; SET request.headers = %L;', owner_c::text, owner_c_claims, legacy_headers));
  PERFORM dblink_exec('ca', 'BEGIN');
  SELECT status INTO status_a FROM dblink('ca', 'SELECT public.enforce_connection_identity_request()') AS t(status text);
  PERFORM dblink_exec('cb', format('SET request.jwt.claims = %L; SET request.headers = %L;', service_c_claims, legacy_headers));
  PERFORM dblink_exec('cb', 'BEGIN');
  PERFORM dblink_send_query('cb', format(
    'SELECT public.set_connection_identity_rollout(%L, %L, %L)',
    owner_c::text, 'hard', 'concurrency hard'));
  PERFORM pg_sleep(0.4);
  SELECT count(*) INTO waiting FROM pg_stat_activity
   WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory';
  IF waiting < 1 THEN
    RAISE EXCEPTION 'FAIL: hard rollout did not wait for the legacy shared lock';
  END IF;
  PERFORM dblink_exec('ca', 'COMMIT');
  SELECT status INTO probe_result FROM dblink_get_result('cb') AS t(status text);
  LOOP
    SELECT count(*) INTO drained FROM dblink_get_result('cb') AS t(status text);
    EXIT WHEN drained = 0;
  END LOOP;
  PERFORM dblink_exec('cb', 'COMMIT');
  IF probe_result IS NULL OR (probe_result::jsonb->>'mode') <> 'hard' OR (probe_result::jsonb->>'floor')::integer <> 2 THEN
    RAISE EXCEPTION 'FAIL: hard rollout result %', probe_result;
  END IF;
  IF (SELECT floor FROM public.connection_identity_owner_floors WHERE owner_id=owner_c) <> 2 THEN
    RAISE EXCEPTION 'FAIL: explicit hard rollout did not reach floor 2';
  END IF;
  RAISE NOTICE 'PASS: explicit hard rollout waits for the legacy lock and reaches floor 2';

  -- Race 4: after hard, legacy is rejected and v2 passes.
  PERFORM dblink_exec('ca', 'BEGIN');
  PERFORM dblink_exec('ca', format(
    'DO $probe$ BEGIN BEGIN PERFORM public.enforce_connection_identity_request(); INSERT INTO public.connection_identity_gate_probe(owner_id,outcome) VALUES (%L, %L); EXCEPTION WHEN SQLSTATE %L THEN INSERT INTO public.connection_identity_gate_probe(owner_id,outcome,sqlstate,message) VALUES (%L, %L, SQLSTATE, SQLERRM); END; END $probe$',
    owner_c::text, 'allowed', 'P0001', owner_c::text, 'rejected'));
  PERFORM dblink_exec('ca', 'COMMIT');
  SELECT p.outcome, p.message INTO outcome, message
    FROM public.connection_identity_gate_probe p
   WHERE p.owner_id = owner_c ORDER BY p.recorded_at DESC LIMIT 1;
  IF outcome IS DISTINCT FROM 'rejected' OR message IS DISTINCT FROM 'UPGRADE_REQUIRED' THEN
    RAISE EXCEPTION 'FAIL: hard legacy probe %, %', outcome, message;
  END IF;

  PERFORM dblink_exec('cb', format('SET request.headers = %L;', v2_headers));
  PERFORM dblink_exec('cb', 'BEGIN');
  SELECT status INTO status_b FROM dblink('cb', 'SELECT public.enforce_connection_identity_request()') AS t(status text);
  PERFORM dblink_exec('cb', 'COMMIT');
  RAISE NOTICE 'PASS: hard rejects legacy and admits v2';

  PERFORM dblink_disconnect('ca');
  PERFORM dblink_disconnect('cb');
END;
$concurrency$;

DROP TABLE public.connection_identity_gate_probe;