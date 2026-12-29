-- Synthetic PostgreSQL behaviour proof for public.apply_widget_focus_action.
-- Run only against a prepared, caller-owned Supabase-profile sandbox.
-- This file never starts/stops a container, contacts production, or changes schema.
-- All fixture DML is synthetic and discarded by the final ROLLBACK.
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout='60s';
SET LOCAL lock_timeout='5s';
SET LOCAL TIME ZONE 'UTC';

DO $focus_receipt_prerequisites$
DECLARE
  v_function oid := to_regprocedure('public.apply_widget_focus_action(uuid,uuid,integer,uuid,text,uuid,integer,boolean,uuid,timestamp with time zone,jsonb,jsonb,timestamp with time zone,uuid,text,integer)');
  v_receipts oid := to_regclass('public.widget_focus_action_receipts');
BEGIN
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'apply_widget_focus_action exact signature is missing';
  END IF;
  IF v_receipts IS NULL THEN
    RAISE EXCEPTION 'widget_focus_action_receipts is missing';
  END IF;
  IF has_table_privilege('anon', v_receipts, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    OR has_table_privilege('authenticated', v_receipts, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    OR has_table_privilege('service_role', v_receipts, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
  THEN
    RAISE EXCEPTION 'focus receipt table ACL widened beyond owner-only';
  END IF;
  IF has_function_privilege('anon', v_function, 'EXECUTE')
    OR has_function_privilege('authenticated', v_function, 'EXECUTE')
    OR NOT has_function_privilege('service_role', v_function, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'apply_widget_focus_action EXECUTE ACL drifted';
  END IF;
END;
$focus_receipt_prerequisites$;

-- Owner-only, invoker-rights snapshot helper. It is never called while the
-- session role is service_role; client roles retain no receipt table access.
CREATE OR REPLACE FUNCTION pg_temp.focus_receipt_snapshot()
RETURNS jsonb
LANGUAGE sql
SET search_path = pg_catalog, public
AS $snapshot$
  SELECT jsonb_build_object(
    'expired', (
      SELECT jsonb_build_object(
        'row', to_jsonb(receipt),
        'sha256', encode(extensions.digest(convert_to(to_jsonb(receipt)::text, 'UTF8'), 'sha256'), 'hex')
      )
      FROM public.widget_focus_action_receipts AS receipt
      WHERE receipt.operation_id = 'd117f0c0-0000-4000-8000-000000000501'::uuid
    ),
    'nonexpired', (
      SELECT jsonb_build_object(
        'row', to_jsonb(receipt),
        'sha256', encode(extensions.digest(convert_to(to_jsonb(receipt)::text, 'UTF8'), 'sha256'), 'hex')
      )
      FROM public.widget_focus_action_receipts AS receipt
      WHERE receipt.operation_id = 'd117f0c0-0000-4000-8000-000000000502'::uuid
    ),
    'new', (
      SELECT jsonb_build_object(
        'row', to_jsonb(receipt),
        'sha256', encode(extensions.digest(convert_to(to_jsonb(receipt)::text, 'UTF8'), 'sha256'), 'hex')
      )
      FROM public.widget_focus_action_receipts AS receipt
      WHERE receipt.operation_id = 'd117f0c0-0000-4000-8000-000000000504'::uuid
    ),
    'task', (
      SELECT to_jsonb(task)
      FROM public.tasks AS task
      WHERE task.id = 'd117f0c0-0000-4000-8000-000000000201'::uuid
    ),
    'session', (
      SELECT to_jsonb(session)
      FROM public.focus_sessions AS session
      WHERE session.id = 'd117f0c0-0000-4000-8000-000000000301'::uuid
    )
  );
$snapshot$;

CREATE TEMP TABLE focus_receipt_preimages (
  label text PRIMARY KEY,
  value jsonb NOT NULL
) ON COMMIT DROP;

DO $focus_receipt_identity$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_digest_real text;
  v_digest_ghost text;
BEGIN
  INSERT INTO auth.users(id) VALUES
    ('d117f0c0-0000-4000-8000-000000000001');
  INSERT INTO public.projects(id,owner_id,title) VALUES
    ('d117f0c0-0000-4000-8000-000000000100',
     'd117f0c0-0000-4000-8000-000000000001',
     'focus receipt generation fixture');
  INSERT INTO public.tasks(id,project_id,title,content,status,updated_at) VALUES
    ('d117f0c0-0000-4000-8000-000000000201',
     'd117f0c0-0000-4000-8000-000000000100',
     'focus receipt task','synthetic content','active','2026-12-08T03:00:00Z'),
    ('d117f0c0-0000-4000-8000-000000000202',
     'd117f0c0-0000-4000-8000-000000000100',
     'focus receipt peer','synthetic peer','active','2026-12-08T03:00:00Z');
  INSERT INTO public.focus_sessions(id,user_id,started_at,ended_at,session_state,updated_at) VALUES
    ('d117f0c0-0000-4000-8000-000000000301',
     'd117f0c0-0000-4000-8000-000000000001',
     '2026-12-08T03:00:00Z',NULL,
     jsonb_build_object(
       'focusMode',true,
       'entries',jsonb_build_array(jsonb_build_object(
         'taskId','d117f0c0-0000-4000-8000-000000000201',
         'sourceKind','project-task','sourceProjectId','d117f0c0-0000-4000-8000-000000000100',
         'status','focusing','isMain',true,'manualOrder',0),jsonb_build_object(
         'taskId','d117f0c0-0000-4000-8000-000000000202',
         'sourceKind','project-task','sourceProjectId','d117f0c0-0000-4000-8000-000000000100',
         'status','focusing','isMain',false,'manualOrder',1)),
       'session',jsonb_build_object(
         'mainTaskId','d117f0c0-0000-4000-8000-000000000201',
         'comboSelectIds',jsonb_build_array('d117f0c0-0000-4000-8000-000000000202'),
         'backupIds',jsonb_build_array()),
       'savedAt','2026-12-08T03:00:00Z'),
     '2026-12-08T03:00:00Z');
  INSERT INTO public.widget_devices(
    id,user_id,platform,installation_id,secret_hash,binding_generation,expires_at,last_bound_user_hash)
  VALUES
    ('d117f0c0-0000-4000-8000-000000000401',
     'd117f0c0-0000-4000-8000-000000000001','android-widget',
     'd117f0c0-synthetic-install','synthetic-secret-hash',12,
     '2099-01-01T00:00:00Z','synthetic-owner-hash');

  v_digest_real := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(
        pg_catalog.jsonb_build_object(
          'action','complete-front',
          'taskId','d117f0c0-0000-4000-8000-000000000201'::uuid,
          'waitMinutes',NULL
        )::TEXT,
        'UTF8'
      ),
      'sha256'
    ),
    'hex'
  );
  v_digest_ghost := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(
        pg_catalog.jsonb_build_object(
          'action','complete-front',
          'taskId','d117f0c0-0000-4000-8000-000000000201'::uuid,
          'waitMinutes',NULL
        )::TEXT,
        'UTF8'
      ),
      'sha256'
    ),
    'hex'
  );

  INSERT INTO public.widget_focus_action_receipts(
    device_id,operation_id,user_id,binding_generation,action,task_id,wait_minutes,
    payload_digest,focus_session_id,status,canonical_response,created_at,expires_at)
  VALUES
    ('d117f0c0-0000-4000-8000-000000000401',
     'd117f0c0-0000-4000-8000-000000000501',
     'd117f0c0-0000-4000-8000-000000000001',12,'complete-front',
     'd117f0c0-0000-4000-8000-000000000201',NULL,v_digest_real,
     'd117f0c0-0000-4000-8000-000000000301','completed',
     jsonb_build_object('ok',true,'action','complete-front',
       'taskId','d117f0c0-0000-4000-8000-000000000201',
       'mainTaskId','d117f0c0-0000-4000-8000-000000000202',
       'comboSelectIds',jsonb_build_array(),'backupIds',jsonb_build_array(),
       'updatedAt','2026-12-08T03:30:00Z'),
     v_now - interval '2 hours', v_now - interval '1 hour'),
    ('d117f0c0-0000-4000-8000-000000000401',
     'd117f0c0-0000-4000-8000-000000000502',
     'd117f0c0-0000-4000-8000-000000000001',12,'complete-front',
     'd117f0c0-0000-4000-8000-000000000201',NULL,v_digest_ghost,
     'd117f0c0-0000-4000-8000-000000000301','completed',
     jsonb_build_object('ok',true,'action','complete-front',
       'taskId','d117f0c0-0000-4000-8000-000000000201',
       'mainTaskId','d117f0c0-0000-4000-8000-000000000202',
       'comboSelectIds',jsonb_build_array(),'backupIds',jsonb_build_array(),
       'updatedAt','2026-12-08T03:30:00Z'),
     v_now - interval '2 hours', v_now + interval '1 hour');

  INSERT INTO focus_receipt_preimages(label,value)
  VALUES ('baseline', pg_temp.focus_receipt_snapshot());
END;
$focus_receipt_identity$;

-- Stale probe: generation mismatch must return 409 before receipt cleanup.
SET LOCAL ROLE service_role;
DO $focus_receipt_stale_probe$
DECLARE
  v_result jsonb;
BEGIN
  SELECT public.apply_widget_focus_action(
    'd117f0c0-0000-4000-8000-000000000001',
    'd117f0c0-0000-4000-8000-000000000401',
    11,
    'd117f0c0-0000-4000-8000-000000000501',
    'complete-front',
    'd117f0c0-0000-4000-8000-000000000201',
    NULL,false,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)
    INTO v_result;
  IF v_result->>'code' IS DISTINCT FROM 'BINDING_GENERATION_MISMATCH'
    OR (v_result->>'status')::integer IS DISTINCT FROM 409
  THEN
    RAISE EXCEPTION 'stale probe did not return generation 409: %',v_result;
  END IF;
END;
$focus_receipt_stale_probe$;
RESET ROLE;

DO $focus_receipt_assert_stale_probe$
BEGIN
  IF pg_temp.focus_receipt_snapshot()
    IS DISTINCT FROM (SELECT value FROM focus_receipt_preimages WHERE label = 'baseline')
  THEN
    RAISE EXCEPTION 'stale probe changed receipt/task/session state';
  END IF;
END;
$focus_receipt_assert_stale_probe$;

-- Stale apply: generation mismatch must return 409 before any business write.
SET LOCAL ROLE service_role;
DO $focus_receipt_stale_apply$
DECLARE
  v_result jsonb;
BEGIN
  SELECT public.apply_widget_focus_action(
    'd117f0c0-0000-4000-8000-000000000001',
    'd117f0c0-0000-4000-8000-000000000401',
    11,
    'd117f0c0-0000-4000-8000-000000000502',
    'complete-front',
    'd117f0c0-0000-4000-8000-000000000201',
    NULL,true,
    'd117f0c0-0000-4000-8000-000000000301',
    '2026-12-08T03:00:00Z',
    jsonb_build_object('synthetic',true),
    jsonb_build_object(
      'action','complete-front',
      'taskId','d117f0c0-0000-4000-8000-000000000201',
      'mainTaskId','d117f0c0-0000-4000-8000-000000000202',
      'comboSelectIds',jsonb_build_array(),
      'backupIds',jsonb_build_array()),
    clock_timestamp(),
    'd117f0c0-0000-4000-8000-000000000201',
    'complete',
    NULL)
    INTO v_result;
  IF v_result->>'code' IS DISTINCT FROM 'BINDING_GENERATION_MISMATCH'
    OR (v_result->>'status')::integer IS DISTINCT FROM 409
  THEN
    RAISE EXCEPTION 'stale apply did not return generation 409: %',v_result;
  END IF;
END;
$focus_receipt_stale_apply$;
RESET ROLE;

DO $focus_receipt_assert_stale_apply$
BEGIN
  IF pg_temp.focus_receipt_snapshot()
    IS DISTINCT FROM (SELECT value FROM focus_receipt_preimages WHERE label = 'baseline')
  THEN
    RAISE EXCEPTION 'stale apply changed receipt/task/session state';
  END IF;
END;
$focus_receipt_assert_stale_apply$;

-- Canonical probe: deliberately call with a mismatched operation payload only in the later conflict case;
-- this probe matches the stored operation and returns its canonical response.
SET LOCAL ROLE service_role;
DO $focus_receipt_canonical_probe$
DECLARE
  v_result jsonb;
BEGIN
  SELECT public.apply_widget_focus_action(
    'd117f0c0-0000-4000-8000-000000000001',
    'd117f0c0-0000-4000-8000-000000000401',
    12,
    'd117f0c0-0000-4000-8000-000000000502',
    'complete-front',
    'd117f0c0-0000-4000-8000-000000000201',
    NULL,false,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)
    INTO v_result;
  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR v_result->>'taskId' IS DISTINCT FROM 'd117f0c0-0000-4000-8000-000000000201'
    OR v_result ? 'status'
  THEN
    RAISE EXCEPTION 'canonical receipt replay changed payload: %',v_result;
  END IF;
END;
$focus_receipt_canonical_probe$;
RESET ROLE;

DO $focus_receipt_assert_canonical_probe$
BEGIN
  IF pg_temp.focus_receipt_snapshot()
    IS DISTINCT FROM (SELECT value FROM focus_receipt_preimages WHERE label = 'baseline')
  THEN
    RAISE EXCEPTION 'canonical replay read/wrote receipt/task/session state';
  END IF;
END;
$focus_receipt_assert_canonical_probe$;

-- OPERATION_ID_CONFLICT must leave the existing receipt byte-identical.
SET LOCAL ROLE service_role;
DO $focus_receipt_operation_conflict$
DECLARE
  v_result jsonb;
BEGIN
  SELECT public.apply_widget_focus_action(
    'd117f0c0-0000-4000-8000-000000000001',
    'd117f0c0-0000-4000-8000-000000000401',
    12,
    'd117f0c0-0000-4000-8000-000000000502',
    'wait-front',
    'd117f0c0-0000-4000-8000-000000000201',
    5,false,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)
    INTO v_result;
  IF v_result->>'code' IS DISTINCT FROM 'OPERATION_ID_CONFLICT'
    OR (v_result->>'status')::integer IS DISTINCT FROM 409
  THEN
    RAISE EXCEPTION 'operation conflict was not 409: %',v_result;
  END IF;
END;
$focus_receipt_operation_conflict$;
RESET ROLE;

DO $focus_receipt_assert_operation_conflict$
BEGIN
  IF pg_temp.focus_receipt_snapshot()
    IS DISTINCT FROM (SELECT value FROM focus_receipt_preimages WHERE label = 'baseline')
  THEN
    RAISE EXCEPTION 'operation conflict rewrote receipt/task/session state';
  END IF;
END;
$focus_receipt_assert_operation_conflict$;

INSERT INTO public.widget_instances (id, device_id, user_id, platform, host_instance_id, size_bucket, binding_generation, activation_id)
VALUES ('d117f0c0-0000-4000-8000-000000000601','d117f0c0-0000-4000-8000-000000000401',
  'd117f0c0-0000-4000-8000-000000000001','android-widget','focus-receipt-host','small',12,
  'd117f0c0-0000-4000-8000-000000000602');

SET LOCAL ROLE service_role;
DO $stale_installation$
DECLARE
  v_action TEXT;
  v_activation UUID;
  v_result JSONB;
BEGIN
  FOREACH v_action IN ARRAY ARRAY['complete-front','wait-front','promote-secondary'] LOOP
    FOREACH v_activation IN ARRAY ARRAY[NULL::UUID,'d117f0c0-0000-4000-8000-000000000603'::UUID] LOOP
      v_result := public.apply_widget_focus_action_for_instance(
        'd117f0c0-0000-4000-8000-000000000001','d117f0c0-0000-4000-8000-000000000401',12,
        'd117f0c0-0000-4000-8000-000000000504',v_action,'d117f0c0-0000-4000-8000-000000000201',
        CASE WHEN v_action = 'wait-front' THEN 5 ELSE NULL END,
        'd117f0c0-0000-4000-8000-000000000301',NULL,NULL,NULL,NULL,NULL,NULL,NULL,
        'd117f0c0-0000-4000-8000-000000000601',v_activation);
      IF v_result->>'code' IS DISTINCT FROM 'WIDGET_ACTIVATION_MISMATCH' THEN
        RAISE EXCEPTION 'Stale Focus installation reached % mutation: %',v_action,v_result;
      END IF;
    END LOOP;
  END LOOP;
END;
$stale_installation$;
RESET ROLE;

DO $unchanged_installation$
BEGIN
  IF pg_temp.focus_receipt_snapshot()
    IS DISTINCT FROM (SELECT value FROM focus_receipt_preimages WHERE label = 'baseline') THEN
    RAISE EXCEPTION 'Stale installation changed the task, session or receipt';
  END IF;
END;
$unchanged_installation$;

-- A new operation applies once, writes one completed receipt, and mutates the
-- exact task/session rows supplied to the RPC.
SET LOCAL ROLE service_role;
DO $focus_receipt_first_apply$
DECLARE
  v_result jsonb;
BEGIN
  SELECT public.apply_widget_focus_action_for_instance(
    'd117f0c0-0000-4000-8000-000000000001',
    'd117f0c0-0000-4000-8000-000000000401',
    12,
    'd117f0c0-0000-4000-8000-000000000504',
    'complete-front',
    'd117f0c0-0000-4000-8000-000000000201',
    NULL,
    'd117f0c0-0000-4000-8000-000000000301',
    '2026-12-08T03:00:00Z',
    jsonb_build_object(
      'focusMode',true,
      'entries',jsonb_build_array(jsonb_build_object(
        'taskId','d117f0c0-0000-4000-8000-000000000202',
        'sourceKind','project-task','sourceProjectId','d117f0c0-0000-4000-8000-000000000100',
        'status','focusing','isMain',true,'manualOrder',0)),
      'session',jsonb_build_object(
        'mainTaskId','d117f0c0-0000-4000-8000-000000000202',
        'comboSelectIds',jsonb_build_array(),
        'backupIds',jsonb_build_array()),
      'savedAt','2026-12-08T03:10:00Z'),
    jsonb_build_object(
      'action','complete-front',
      'taskId','d117f0c0-0000-4000-8000-000000000201',
      'mainTaskId','d117f0c0-0000-4000-8000-000000000202',
      'comboSelectIds',jsonb_build_array(),
      'backupIds',jsonb_build_array()),
    clock_timestamp(),
    'd117f0c0-0000-4000-8000-000000000201',
    'complete',
    NULL,
    'd117f0c0-0000-4000-8000-000000000601',
    'd117f0c0-0000-4000-8000-000000000602')
    INTO v_result;
  IF v_result->>'ok' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'first valid apply failed: %',v_result;
  END IF;
  PERFORM set_config('nanoflow.focus_receipt.first', v_result::text, true);
END;
$focus_receipt_first_apply$;
RESET ROLE;

DO $focus_receipt_assert_first_apply$
DECLARE
  v_baseline jsonb := (SELECT value FROM focus_receipt_preimages WHERE label = 'baseline');
  v_after jsonb := pg_temp.focus_receipt_snapshot();
BEGIN
  IF v_after->'new' IS NULL
    OR v_after->'new'->'row'->>'status' IS DISTINCT FROM 'completed'
  THEN
    RAISE EXCEPTION 'first apply did not create a completed receipt: %',v_after;
  END IF;
  IF v_after->'expired' IS DISTINCT FROM v_baseline->'expired'
    OR v_after->'nonexpired' IS DISTINCT FROM v_baseline->'nonexpired'
  THEN
    RAISE EXCEPTION 'first apply rewrote an existing receipt';
  END IF;
  IF v_after->'task'->>'status' IS DISTINCT FROM 'completed' THEN
    RAISE EXCEPTION 'first apply did not complete task: %',v_after->'task';
  END IF;
  IF v_after->'session' #>> '{session_state,savedAt}' IS DISTINCT FROM '2026-12-08T03:10:00Z' THEN
    RAISE EXCEPTION 'first apply did not persist focus state: %',v_after->'session';
  END IF;
  IF v_after->'new'->>'sha256' IS NULL
    OR v_after->'new'->'row'->>'payload_digest' IS NULL
  THEN
    RAISE EXCEPTION 'new receipt is missing durable hash fields';
  END IF;
  INSERT INTO focus_receipt_preimages(label,value) VALUES ('post_apply',v_after);
END;
$focus_receipt_assert_first_apply$;

-- Same operation replay must return the exact canonical JSON and change nothing.
SET LOCAL ROLE service_role;
DO $focus_receipt_replay$
DECLARE
  v_expected jsonb := current_setting('nanoflow.focus_receipt.first', true)::jsonb;
  v_replay jsonb;
BEGIN
  IF v_expected IS NULL THEN
    RAISE EXCEPTION 'first apply result was not retained';
  END IF;
  SELECT public.apply_widget_focus_action(
    'd117f0c0-0000-4000-8000-000000000001',
    'd117f0c0-0000-4000-8000-000000000401',
    12,
    'd117f0c0-0000-4000-8000-000000000504',
    'complete-front',
    'd117f0c0-0000-4000-8000-000000000201',
    NULL,true,
    'd117f0c0-0000-4000-8000-000000000301',
    '2026-12-08T03:10:00Z',
    jsonb_build_object(
      'focusMode',true,
      'entries',jsonb_build_array(jsonb_build_object(
        'taskId','d117f0c0-0000-4000-8000-000000000202',
        'sourceKind','project-task','sourceProjectId','d117f0c0-0000-4000-8000-000000000100',
        'status','focusing','isMain',true,'manualOrder',0)),
      'session',jsonb_build_object(
        'mainTaskId','d117f0c0-0000-4000-8000-000000000202',
        'comboSelectIds',jsonb_build_array(),
        'backupIds',jsonb_build_array()),
      'savedAt','2026-12-08T03:10:00Z'),
    jsonb_build_object(
      'action','complete-front',
      'taskId','d117f0c0-0000-4000-8000-000000000201',
      'mainTaskId','d117f0c0-0000-4000-8000-000000000202',
      'comboSelectIds',jsonb_build_array(),
      'backupIds',jsonb_build_array()),
    clock_timestamp(),
    'd117f0c0-0000-4000-8000-000000000201',
    'complete',
    NULL)
    INTO v_replay;
  IF v_replay IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'same-operation replay differed: expected %, replay %',v_expected,v_replay;
  END IF;
END;
$focus_receipt_replay$;
RESET ROLE;

DO $focus_receipt_assert_replay$
BEGIN
  IF pg_temp.focus_receipt_snapshot()
    IS DISTINCT FROM (SELECT value FROM focus_receipt_preimages WHERE label = 'post_apply')
  THEN
    RAISE EXCEPTION 'same-operation replay changed receipt/task/session state';
  END IF;
END;
$focus_receipt_assert_replay$;

UPDATE public.widget_instances SET activation_id = 'd117f0c0-0000-4000-8000-000000000603'
WHERE id = 'd117f0c0-0000-4000-8000-000000000601';
SET LOCAL ROLE service_role;
DO $historical_receipt$
DECLARE
  v_result JSONB;
BEGIN
  v_result := public.apply_widget_focus_action(
    'd117f0c0-0000-4000-8000-000000000001','d117f0c0-0000-4000-8000-000000000401',12,
    'd117f0c0-0000-4000-8000-000000000504','complete-front',
    'd117f0c0-0000-4000-8000-000000000201',NULL,FALSE,
    'd117f0c0-0000-4000-8000-000000000301',NULL,NULL,NULL,NULL,NULL,NULL,NULL);
  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR v_result->>'operationId' IS DISTINCT FROM 'd117f0c0-0000-4000-8000-000000000504'
    OR v_result->>'receiptFocusSessionId' IS DISTINCT FROM 'd117f0c0-0000-4000-8000-000000000301'
    OR (v_result - 'receiptFocusSessionId') IS DISTINCT FROM current_setting('nanoflow.focus_receipt.first')::jsonb THEN
    RAISE EXCEPTION 'Re-registration made a committed Focus receipt unreadable: %',v_result;
  END IF;
  PERFORM set_config('nanoflow.focus_receipt.edge_fixture', v_result::text, true);
END;
$historical_receipt$;
RESET ROLE;

-- Synthetic fixture for the Edge receipt contract. Both RPC calls ran inside this rollback.
SELECT current_setting('nanoflow.focus_receipt.edge_fixture') AS widget_focus_edge_receipt_fixture;

DO $focus_receipt_pass$
BEGIN
  RAISE NOTICE 'widget focus receipt generation PASS';
END;
$focus_receipt_pass$;
ROLLBACK;
