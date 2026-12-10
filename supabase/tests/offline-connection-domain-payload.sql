-- Synthetic-only. Load scripts/init-supabase.sql and the final migrations, then
-- run with psql -X -v ON_ERROR_STOP=1. Every fixture and function replacement rolls back.
BEGIN;
SET LOCAL statement_timeout = '45s';
SET LOCAL lock_timeout = '3s';

UPDATE public.sync_protocol_state
   SET capabilities = '["command-envelope-v1","field-lww-v1","domain-apply-v1"]'::jsonb
 WHERE scope = 'global';

DO $fixtures$
DECLARE
  v_owner uuid := '7a4e3c11-1111-4111-8111-111111111111';
  v_project uuid := '7a4e3c11-2222-4222-8222-222222222222';
  v_task_a uuid := '7a4e3c11-3333-4333-8333-333333333333';
  v_task_b uuid := '7a4e3c11-4444-4444-8444-444444444444';
BEGIN
  INSERT INTO auth.users(id) VALUES(v_owner);
  INSERT INTO public.projects(id, owner_id, title)
    VALUES(v_project, v_owner, 'offline relation codec');
  INSERT INTO public.tasks(id, project_id, title, content, stage)
    VALUES(v_task_a, v_project, 'a', 'body a', 1),
          (v_task_b, v_project, 'b', 'body b', 1);
END;
$fixtures$;

SELECT set_config('request.jwt.claim.sub', '7a4e3c11-1111-4111-8111-111111111111', true);
SELECT set_config('request.jwt.claims',
  '{"sub":"7a4e3c11-1111-4111-8111-111111111111","role":"authenticated"}', true);
SELECT set_config('request.headers', '{}', true);
SET LOCAL ROLE authenticated;

DO $integration$
DECLARE
  v_owner uuid := '7a4e3c11-1111-4111-8111-111111111111';
  v_project uuid := '7a4e3c11-2222-4222-8222-222222222222';
  v_task_a uuid := '7a4e3c11-3333-4333-8333-333333333333';
  v_task_b uuid := '7a4e3c11-4444-4444-8444-444444444444';
  v_connection uuid := '7a4e3c11-5555-4555-8555-555555555555';
  v_operation uuid := '7a4e3c11-6666-4666-8666-666666666666';
  v_result jsonb;
  v_status text;
  v_envelope jsonb;
  v_marker text;
  v_guarded_operation uuid;
BEGIN
  v_envelope := jsonb_build_object(
    'schemaVersion', 1,
    'operationId', v_operation,
    'ownerUserId', v_owner,
    'installationId', 'sql-offline-relation-installation',
    'deviceId', 'sql-offline-relation-device',
    'logicalClock', jsonb_build_object('physicalMs', 1797000000000, 'logical', 1),
    'entityType', 'connection',
    'entityId', v_connection,
    'projectId', v_project,
    'command', 'connection.create',
    'intent', jsonb_build_object('source', 'action-queue', 'operationType', 'create'),
    'normalizedResultPatch', jsonb_build_object(
      'connection', jsonb_build_object(
        'id', v_connection,
        'source', v_task_a,
        'target', v_task_b,
        'title', 'camel envelope relation',
        'description', 'camel envelope description',
        'updatedAt', '2026-12-11T03:00:00.000Z',
        'identityVersion', 1,
        'relationKind', 'reference'
      ),
      'projectId', v_project
    ),
    'dependencyOperationIds', '[]'::jsonb
  );

  v_result := public.sync_apply_offline_command(v_envelope);
  IF COALESCE(v_result->>'status', '') NOT IN ('accepted-shadow', 'applied', 'idempotent-replay') THEN
    RAISE EXCEPTION 'offline command was not accepted: %', v_result;
  END IF;
  SELECT status INTO v_status
    FROM public.sync_command_domain_apply_log
   WHERE operation_id = v_operation;
  IF v_status IS DISTINCT FROM 'applied' THEN
    RAISE EXCEPTION 'domain apply did not reach applied: %', v_status;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.connections c
     WHERE c.id = v_connection
       AND c.project_id = v_project
       AND c.source_id = v_task_a
       AND c.target_id = v_task_b
       AND c.identity_version = 1
       AND c.relation_kind = 'reference'
  ) THEN
    RAISE EXCEPTION 'camelCase offline envelope did not persist the explicit relation kind';
  END IF;
  -- A legacy task structure command must reach neither protocol projection nor domain DML.
  FOREACH v_marker IN ARRAY ARRAY['structureKeepChildren', 'structureRestore', 'structureTaskOnlyRestore'] LOOP
    v_guarded_operation := gen_random_uuid();
    v_envelope := v_envelope || jsonb_build_object(
      'operationId', v_guarded_operation, 'entityType', 'task', 'entityId', v_task_a,
      'command', CASE WHEN v_marker = 'structureKeepChildren' THEN 'task.delete' ELSE 'task.update' END,
      'normalizedResultPatch', jsonb_build_object('projectId', v_project, v_marker, '{}'::jsonb,
        'task', jsonb_build_object('id', v_task_a, 'title', 'must stay a', 'content', 'must stay body a'))
    );
    BEGIN
      PERFORM public.sync_apply_offline_command(v_envelope);
      RAISE EXCEPTION 'unfenced generic task structure command: %', v_marker;
    EXCEPTION WHEN check_violation THEN
      IF SQLERRM <> 'task_structure_dedicated_action_queue_required' THEN RAISE; END IF;
    END;
    IF EXISTS (SELECT 1 FROM public.sync_command_log WHERE operation_id = v_guarded_operation)
       OR EXISTS (SELECT 1 FROM public.sync_command_projection WHERE entity_type = 'task' AND entity_id = v_task_a)
       OR NOT EXISTS (SELECT 1 FROM public.tasks WHERE id = v_task_a AND title = 'a' AND content = 'body a' AND deleted_at IS NULL) THEN
      RAISE EXCEPTION 'structural guard leaked a projection or domain mutation: %', v_marker;
    END IF;
  END LOOP;
END;
$integration$;
RESET ROLE;

-- Model a generic command captured before the guard existed, with an earlier
-- retryable domain failure. Verify that the public replay path preserves it.
ALTER TABLE public.sync_command_log DISABLE TRIGGER guard_offline_task_structure_command;
ALTER TABLE public.sync_command_log DISABLE TRIGGER zzz_sync_command_domain_apply;
DO $legacy_fixture$
DECLARE
  v_owner uuid := '7a4e3c11-1111-4111-8111-111111111111';
  v_project uuid := '7a4e3c11-2222-4222-8222-222222222222';
  v_task uuid := '7a4e3c11-3333-4333-8333-333333333333';
  v_operation uuid := '7a4e3c11-1234-4234-8234-123456789abc';
  v_patch jsonb := jsonb_build_object('projectId', v_project,
    'structureRestore', '{}'::jsonb, 'task', jsonb_build_object('id', v_task, 'title', 'must not replay'));
  v_envelope jsonb := jsonb_build_object(
    'schemaVersion', 1, 'operationId', v_operation, 'ownerUserId', v_owner,
    'installationId', 'sql-offline-relation-installation', 'deviceId', 'sql-offline-relation-device',
    'logicalClock', jsonb_build_object('physicalMs', 1797000000000, 'logical', 2),
    'entityType', 'task', 'entityId', v_task, 'projectId', v_project, 'command', 'task.update',
    'intent', jsonb_build_object('source', 'action-queue', 'operationType', 'update'),
    'normalizedResultPatch', v_patch, 'dependencyOperationIds', '[]'::jsonb);
BEGIN
  INSERT INTO public.sync_command_log (
    operation_id, user_id, installation_id, device_id, entity_type, entity_id,
    command, logical_clock_physical_ms, logical_clock_logical, normalized_result_patch, envelope)
  VALUES (v_operation, v_owner, v_envelope->>'installationId', v_envelope->>'deviceId',
    'task', v_task, 'task.update', 1797000000000, 2, v_patch, v_envelope);
  INSERT INTO public.sync_command_domain_apply_log (operation_id, user_id, entity_type, entity_id, status, result)
  VALUES (v_operation, v_owner, 'task', v_task, 'domain-apply-error', '{"sqlState":"40P01"}'::jsonb);
END;
$legacy_fixture$;
ALTER TABLE public.sync_command_log ENABLE TRIGGER zzz_sync_command_domain_apply;
ALTER TABLE public.sync_command_log ENABLE TRIGGER guard_offline_task_structure_command;

SET LOCAL ROLE authenticated;
DO $legacy_replay$
DECLARE
  v_operation uuid := '7a4e3c11-1234-4234-8234-123456789abc';
  v_before public.sync_command_log%ROWTYPE;
  v_after public.sync_command_log%ROWTYPE;
  v_attempt public.sync_command_domain_apply_log%ROWTYPE;
BEGIN
  SELECT * INTO STRICT v_before FROM public.sync_command_log WHERE operation_id = v_operation;
  SELECT * INTO STRICT v_attempt FROM public.sync_command_domain_apply_log WHERE operation_id = v_operation;
  BEGIN
    PERFORM public.sync_apply_offline_command(v_before.envelope);
    RAISE EXCEPTION 'generic historical task structure replay bypassed the guard';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM <> 'task_structure_dedicated_action_queue_required' THEN RAISE; END IF;
  END;
  SELECT * INTO STRICT v_after FROM public.sync_command_log WHERE operation_id = v_operation;
  IF v_after IS DISTINCT FROM v_before
     OR NOT EXISTS (SELECT 1 FROM public.sync_command_domain_apply_log l
                    WHERE l.operation_id = v_operation AND l IS NOT DISTINCT FROM v_attempt)
     OR NOT EXISTS (SELECT 1 FROM public.tasks WHERE id = v_before.entity_id AND title = 'a' AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'guard changed the historical command, prior attempt or task';
  END IF;
  RAISE NOTICE 'PASS: historical task structure command stays inspectable and cannot retry';
END;
$legacy_replay$;
RESET ROLE;

-- Exercise the trigger boundary independently after the real integration case.
CREATE TEMP TABLE connection_payload_capture(payload jsonb NOT NULL);
CREATE OR REPLACE FUNCTION public.sync_upsert_connection(payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $stub$
BEGIN
  INSERT INTO pg_temp.connection_payload_capture VALUES(payload);
  RETURN jsonb_build_object('status', 'applied', 'synthetic', true);
END;
$stub$;

CREATE TEMP TABLE offline_connection_command_fixture
  (LIKE public.sync_command_log INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
CREATE TRIGGER test_offline_connection_domain
  AFTER INSERT ON offline_connection_command_fixture
  FOR EACH ROW EXECUTE FUNCTION public.sync_apply_command_domain_tables();

DO $boundary$
DECLARE
  v_owner uuid := '7a4e3c11-1111-4111-8111-111111111111';
  v_project uuid := '7a4e3c11-2222-4222-8222-222222222222';
  v_task_a uuid := '7a4e3c11-3333-4333-8333-333333333333';
  v_task_b uuid := '7a4e3c11-4444-4444-8444-444444444444';
  v_operation uuid;
  v_entity uuid;
  v_payload jsonb;
  v_captured jsonb;
  v_count integer;
BEGIN
  v_operation := '7a4e3c11-7777-4777-8777-777777777777';
  v_entity := '7a4e3c11-8888-4888-8888-888888888888';
  INSERT INTO offline_connection_command_fixture(
    operation_id, user_id, installation_id, device_id, entity_type, entity_id,
    command, logical_clock_physical_ms, logical_clock_logical, normalized_result_patch, envelope)
  VALUES(v_operation, v_owner, 'synthetic', 'synthetic', 'connection', v_entity,
    'connection.create', 1, 0,
    jsonb_build_object('connection', jsonb_build_object(
      'id', v_entity, 'source', v_task_a, 'target', v_task_b,
      'deletedAt', NULL, 'updatedAt', '2026-12-11T03:10:00Z',
      'identityVersion', 2, 'relationKind', 'reference'), 'projectId', v_project),
    jsonb_build_object('projectId', v_project));
  SELECT payload INTO v_captured FROM pg_temp.connection_payload_capture ORDER BY ctid DESC LIMIT 1;
  IF v_captured->'connection'->>'source_id' IS DISTINCT FROM v_task_a::text
     OR v_captured->'connection'->>'target_id' IS DISTINCT FROM v_task_b::text
     OR v_captured->'connection'->>'project_id' IS DISTINCT FROM v_project::text
     OR v_captured->'connection'->>'identity_version' IS DISTINCT FROM '2'
     OR v_captured->'connection'->>'relation_kind' IS DISTINCT FROM 'reference'
     OR v_captured->'connection'->>'updated_at' IS DISTINCT FROM '2026-12-11T03:10:00Z'
     OR v_captured->'connection' ? 'deleted_at' THEN
    RAISE EXCEPTION 'camelCase connection payload was not normalized: %', v_captured;
  END IF;

  v_operation := '7a4e3c11-9999-4999-8999-999999999999';
  v_entity := '7a4e3c11-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  INSERT INTO offline_connection_command_fixture(
    operation_id, user_id, installation_id, device_id, entity_type, entity_id,
    command, logical_clock_physical_ms, logical_clock_logical, normalized_result_patch, envelope)
  VALUES(v_operation, v_owner, 'synthetic', 'synthetic', 'connection', v_entity,
    'connection.update', 2, 0,
    jsonb_build_object('connection', jsonb_build_object(
      'id', v_entity, 'project_id', v_project, 'source_id', v_task_a, 'target_id', v_task_b,
      'identity_version', 1, 'relation_kind', 'dependency', 'updated_at', '2026-12-11T03:11:00Z')),
    '{}'::jsonb);
  SELECT payload INTO v_captured FROM pg_temp.connection_payload_capture ORDER BY ctid DESC LIMIT 1;
  IF v_captured->'connection'->>'relation_kind' IS DISTINCT FROM 'dependency'
     OR v_captured->'connection'->>'source_id' IS DISTINCT FROM v_task_a::text
     OR v_captured->'connection'->>'project_id' IS DISTINCT FROM v_project::text THEN
    RAISE EXCEPTION 'snake_case connection payload was changed: %', v_captured;
  END IF;

  v_operation := '7a4e3c11-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  v_entity := '7a4e3c11-cccc-4ccc-8ccc-cccccccccccc';
  INSERT INTO offline_connection_command_fixture(
    operation_id, user_id, installation_id, device_id, entity_type, entity_id,
    command, logical_clock_physical_ms, logical_clock_logical, normalized_result_patch, envelope)
  VALUES(v_operation, v_owner, 'synthetic', 'synthetic', 'connection', v_entity,
    'connection.update', 3, 0,
    jsonb_build_object('connection', jsonb_build_object(
      'id', v_entity, 'source', v_task_a, 'target', v_task_b,
      'updatedAt', '2026-12-11T03:12:00Z', 'identityVersion', 1,
      'relationKind', NULL), 'projectId', v_project),
    '{}'::jsonb);
  SELECT payload INTO v_captured FROM pg_temp.connection_payload_capture ORDER BY ctid DESC LIMIT 1;
  IF v_captured->'connection' ? 'relation_kind' THEN
    RAISE EXCEPTION 'absent/null relation kind must remain omitted: %', v_captured;
  END IF;

  v_operation := '7a4e3c11-dddd-4ddd-8ddd-dddddddddddd';
  v_entity := '7a4e3c11-eeee-4eee-8eee-eeeeeeeeeeee';
  INSERT INTO offline_connection_command_fixture(
    operation_id, user_id, installation_id, device_id, entity_type, entity_id,
    command, logical_clock_physical_ms, logical_clock_logical, normalized_result_patch, envelope)
  VALUES(v_operation, v_owner, 'synthetic', 'synthetic', 'connection', v_entity,
    'connection.create', 4, 0,
    jsonb_build_object(
      'id', v_entity, 'source', v_task_a, 'target', v_task_b,
      'updatedAt', '2026-12-11T03:13:00Z', 'identityVersion', 1,
      'relationKind', 'reference', 'projectId', v_project),
    '{}'::jsonb);
  SELECT payload INTO v_captured FROM pg_temp.connection_payload_capture ORDER BY ctid DESC LIMIT 1;
  IF v_captured->'connection'->>'source_id' IS DISTINCT FROM v_task_a::text
     OR v_captured->'connection'->>'target_id' IS DISTINCT FROM v_task_b::text
     OR v_captured->'connection'->>'project_id' IS DISTINCT FROM v_project::text
     OR v_captured->'connection'->>'relation_kind' IS DISTINCT FROM 'reference' THEN
    RAISE EXCEPTION 'flat camelCase connection payload was not normalized: %', v_captured;
  END IF;

  SELECT count(*) INTO v_count FROM pg_temp.connection_payload_capture;
  IF v_count <> 4 THEN RAISE EXCEPTION 'unexpected capture count: %', v_count; END IF;
  RAISE NOTICE 'PASS: real offline command persisted relation_kind and four boundary mappings passed';
END;
$boundary$;

DO $postcondition$
DECLARE
  v_body text;
BEGIN
  SELECT replace(p.prosrc, chr(13) || chr(10), chr(10)) INTO v_body
    FROM pg_catalog.pg_proc p
   WHERE p.oid = 'public.sync_apply_command_domain_tables()'::regprocedure;
  IF position('public.sync_offline_connection_rpc_payload(NEW.normalized_result_patch)' IN v_body) = 0
     OR position('COALESCE(NEW.normalized_result_patch->''connection'',NEW.normalized_result_patch)' IN v_body) > 0 THEN
    RAISE EXCEPTION 'offline connection domain branch drift';
  END IF;
  RAISE NOTICE 'PASS: offline connection normalization postcondition';
END;
$postcondition$;

ROLLBACK;
