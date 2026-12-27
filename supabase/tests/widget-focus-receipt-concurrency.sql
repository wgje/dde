-- Synthetic-only test for the deployed Focus receipt RPC signature.
-- Run with an isolated Supabase-profile database named sandbox after the
-- checked application initialization is replayed. Do not wrap this file in a transaction:
-- the fixture must be committed before the independent sessions can see it.
-- Use a fresh or reset sandbox for each run. The committed fixtures are retained.
DO $sandbox$
BEGIN
  IF current_database() <> 'sandbox' OR inet_server_addr() IS NOT NULL THEN
    RAISE EXCEPTION 'Run this test through the local managed SQL sandbox';
  END IF;
END;
$sandbox$;

CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SET search_path = pg_catalog, public, extensions;
SET statement_timeout = '35s';

DO $fixture$
DECLARE
  owner_id constant uuid := 'd117f0c1-0000-4000-8000-000000000001';
  project_id constant uuid := 'd117f0c1-0000-4000-8000-000000000100';
  task_id constant uuid := 'd117f0c1-0000-4000-8000-000000000201';
  peer_id constant uuid := 'd117f0c1-0000-4000-8000-000000000202';
  initial_revision constant timestamptz := '2026-12-08T03:00:00Z';
BEGIN
  INSERT INTO auth.users(id) VALUES (owner_id);
  INSERT INTO public.projects(id, owner_id, title)
  VALUES (project_id, owner_id, 'Concurrent Focus receipt fixture');
  INSERT INTO public.tasks(id, project_id, title, status, updated_at)
  VALUES (task_id, project_id, 'Complete once', 'active', initial_revision),
         (peer_id, project_id, 'Next task', 'active', initial_revision);
  INSERT INTO public.focus_sessions(id, user_id, started_at, session_state, updated_at)
  VALUES (
    'd117f0c1-0000-4000-8000-000000000301', owner_id, initial_revision,
    jsonb_build_object(
      'focusMode', true,
      'entries', jsonb_build_array(
        jsonb_build_object(
          'taskId', task_id, 'status', 'focusing', 'isMain', true, 'manualOrder', 0,
          'sourceKind', 'project-task', 'sourceProjectId', project_id
        ),
        jsonb_build_object(
          'taskId', peer_id, 'status', 'pending_start', 'isMain', false, 'manualOrder', 1,
          'sourceKind', 'project-task', 'sourceProjectId', project_id
        )
      ),
      'session', jsonb_build_object(
        'mainTaskId', task_id, 'comboSelectIds', jsonb_build_array(peer_id), 'backupIds', jsonb_build_array()
      ),
      'savedAt', '2026-12-08T03:00:00Z'
    ), initial_revision
  );
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, binding_generation, expires_at, last_bound_user_hash
  )
  VALUES
    ('d117f0c1-0000-4000-8000-000000000401', owner_id, 'android-widget', 'focus-concurrency-first',
     'synthetic-secret-a', 12, '2099-01-01T00:00:00Z', 'synthetic-owner'),
    ('d117f0c1-0000-4000-8000-000000000402', owner_id, 'android-widget', 'focus-concurrency-other',
     'synthetic-secret-b', 12, '2099-01-01T00:00:00Z', 'synthetic-owner');
END;
$fixture$;

DO $race$
<<race>>
DECLARE
  first_device constant uuid := 'd117f0c1-0000-4000-8000-000000000401';
  other_device constant uuid := 'd117f0c1-0000-4000-8000-000000000402';
  operation_id constant uuid := 'd117f0c1-0000-4000-8000-000000000504';
  connection constant text := format('dbname=%s host=/tmp port=%s user=postgres', current_database(), current_setting('port'));
  apply_sql constant text := $apply$
    SELECT public.apply_widget_focus_action(
      'd117f0c1-0000-4000-8000-000000000001', %L, 12,
      'd117f0c1-0000-4000-8000-000000000504', 'complete-front',
      'd117f0c1-0000-4000-8000-000000000201', NULL, true,
      'd117f0c1-0000-4000-8000-000000000301', '2026-12-08T03:00:00Z',
      '{"focusMode":true,"entries":[{"taskId":"d117f0c1-0000-4000-8000-000000000202","status":"focusing","isMain":true,"manualOrder":0,"sourceKind":"project-task","sourceProjectId":"d117f0c1-0000-4000-8000-000000000100"}],"session":{"mainTaskId":"d117f0c1-0000-4000-8000-000000000202","comboSelectIds":[],"backupIds":[]},"savedAt":"2026-12-08T03:10:00Z"}'::jsonb,
      '{"action":"complete-front","taskId":"d117f0c1-0000-4000-8000-000000000201","mainTaskId":"d117f0c1-0000-4000-8000-000000000202","comboSelectIds":[],"backupIds":[]}'::jsonb,
      clock_timestamp(), 'd117f0c1-0000-4000-8000-000000000201', 'complete', NULL)
  $apply$;
  snapshot_sql constant text := $snapshot$
    SELECT jsonb_build_object(
      'receipt', to_jsonb(r), 'receiptXmin', r.xmin::text,
      'task', to_jsonb(t), 'taskXmin', t.xmin::text,
      'session', to_jsonb(f), 'sessionXmin', f.xmin::text
    )
    FROM public.widget_focus_action_receipts r
    JOIN public.tasks t ON t.id = r.task_id
    JOIN public.focus_sessions f ON f.id = r.focus_session_id
    WHERE r.operation_id = 'd117f0c1-0000-4000-8000-000000000504'
  $snapshot$;
  first_pid integer;
  retry_pid integer;
  collision_pid integer;
  deadline timestamptz;
  conn text;
  first_result jsonb;
  retry_result jsonb;
  collision_result jsonb;
  probe_result jsonb;
  first_snapshot jsonb;
  final_snapshot jsonb;
BEGIN
  FOREACH conn IN ARRAY ARRAY['focus_first','focus_retry','focus_collision'] LOOP
    PERFORM dblink_connect(conn, connection);
    PERFORM dblink_exec(conn, 'SET ROLE service_role');
    PERFORM dblink_exec(conn, 'SET lock_timeout = ''8s''');
  END LOOP;

  -- Hold only the first transaction open. Each concurrent RPC must release
  -- its own locks when its statement completes, before we collect all results.
  PERFORM dblink_exec('focus_first', 'BEGIN ISOLATION LEVEL READ COMMITTED');

  SELECT pid INTO STRICT first_pid FROM dblink('focus_first', 'SELECT pg_backend_pid()') AS result(pid integer);
  SELECT pid INTO STRICT retry_pid FROM dblink('focus_retry', 'SELECT pg_backend_pid()') AS result(pid integer);
  SELECT pid INTO STRICT collision_pid FROM dblink('focus_collision', 'SELECT pg_backend_pid()') AS result(pid integer);

  IF first_pid IN (retry_pid, collision_pid) OR retry_pid = collision_pid THEN
    RAISE EXCEPTION 'The race requires three independent PostgreSQL backends';
  END IF;

  SELECT value INTO STRICT first_result
  FROM dblink('focus_first', format(apply_sql, first_device)) AS result(value jsonb);
  IF first_result->>'ok' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'First Focus apply did not succeed: %', first_result;
  END IF;
  PERFORM dblink_exec('focus_first', 'RESET ROLE');
  SELECT value INTO STRICT first_snapshot FROM dblink('focus_first', snapshot_sql) AS result(value jsonb);

  IF dblink_send_query('focus_retry', format(apply_sql, first_device)) <> 1
     OR dblink_send_query('focus_collision', format(apply_sql, other_device)) <> 1 THEN
    RAISE EXCEPTION 'Could not start both concurrent requests';
  END IF;

  deadline := clock_timestamp() + interval '5 seconds';
  LOOP
    EXIT WHEN first_pid = ANY(pg_blocking_pids(retry_pid))
      AND first_pid = ANY(pg_blocking_pids(collision_pid))
      AND EXISTS (
        SELECT 1 FROM pg_locks
        WHERE pid = collision_pid AND locktype = 'advisory' AND NOT granted
      );
    IF clock_timestamp() >= deadline THEN
      RAISE EXCEPTION 'Duplicate and cross-device requests did not wait behind the first apply';
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;

  PERFORM dblink_exec('focus_first', 'COMMIT');
  SELECT value INTO STRICT retry_result FROM dblink_get_result('focus_retry') AS result(value jsonb);
  SELECT value INTO STRICT collision_result FROM dblink_get_result('focus_collision') AS result(value jsonb);
  PERFORM value FROM dblink_get_result('focus_retry') AS result(value jsonb);
  PERFORM value FROM dblink_get_result('focus_collision') AS result(value jsonb);

  IF retry_result IS DISTINCT FROM first_result THEN
    RAISE EXCEPTION 'Same-device retry did not receive the first canonical receipt: %', retry_result;
  END IF;
  IF collision_result->>'code' IS DISTINCT FROM 'OPERATION_ID_CONFLICT'
     OR collision_result->>'status' IS DISTINCT FROM '409'
     OR collision_result->'ok' IS DISTINCT FROM 'false'::jsonb
     OR collision_result - ARRAY['ok', 'status', 'code', 'error'] <> '{}'::jsonb THEN
    RAISE EXCEPTION 'Cross-device operation reuse did not return 409: %', collision_result;
  END IF;
  IF (
    SELECT count(*) FROM public.widget_focus_action_receipts r WHERE r.operation_id = race.operation_id
  ) <> 1 THEN
    RAISE EXCEPTION 'There must be one durable receipt for the operation';
  END IF;
  PERFORM dblink_exec('focus_retry', 'SET ROLE service_role');
  SELECT value INTO STRICT probe_result
  FROM dblink('focus_retry', $probe$
    SELECT public.apply_widget_focus_action(
      'd117f0c1-0000-4000-8000-000000000001', 'd117f0c1-0000-4000-8000-000000000401', 12,
      'd117f0c1-0000-4000-8000-000000000504', 'complete-front',
      'd117f0c1-0000-4000-8000-000000000201', NULL, false,
      'd117f0c1-0000-4000-8000-000000000301', NULL, NULL, NULL, NULL, NULL, NULL, NULL)
  $probe$) AS result(value jsonb);
  IF probe_result->>'receiptFocusSessionId' IS DISTINCT FROM 'd117f0c1-0000-4000-8000-000000000301'
     OR (probe_result - 'receiptFocusSessionId') IS DISTINCT FROM first_result THEN
    RAISE EXCEPTION 'Explicit receipt probe did not return the canonical result and bound session proof: %', probe_result;
  END IF;

  EXECUTE snapshot_sql INTO STRICT final_snapshot;
  IF final_snapshot IS DISTINCT FROM first_snapshot
     OR final_snapshot #> '{receipt,canonical_response}' IS DISTINCT FROM first_result
     OR final_snapshot #>> '{receipt,status}' IS DISTINCT FROM 'completed'
     OR final_snapshot #>> '{receipt,device_id}' IS DISTINCT FROM first_device::text
     OR final_snapshot #>> '{task,status}' IS DISTINCT FROM 'completed'
     OR final_snapshot #>> '{session,session_state,savedAt}' IS DISTINCT FROM '2026-12-08T03:10:00Z' THEN
    RAISE EXCEPTION 'Concurrent replay changed durable state or the first apply did not commit correctly';
  END IF;

  FOREACH conn IN ARRAY ARRAY['focus_first','focus_retry','focus_collision'] LOOP
    PERFORM dblink_disconnect(conn);
  END LOOP;
  RAISE NOTICE 'PASS Focus receipt concurrency: same-device canonical replay, cross-device 409, session proof, one receipt and one task/session update';
END;
$race$;
