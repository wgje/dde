-- Synthetic local database only. Run against init plus the tombstone admission migrations.
-- Proves a tombstone-blocked command-envelope delete is never acknowledged as a shadow apply.
-- All fixtures roll back.

BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';

CREATE FUNCTION pg_temp.assert_tombstone_receipt(ok BOOLEAN, label TEXT)
RETURNS VOID LANGUAGE plpgsql AS $assert$
BEGIN
  IF ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'OFFLINE_COMMAND_TOMBSTONE_RECEIPT_ASSERT: %', label;
  END IF;
END;
$assert$;

CREATE FUNCTION pg_temp.delete_envelope(
  p_owner UUID, p_project UUID, p_task UUID, p_operation UUID, p_physical_ms BIGINT
)
RETURNS JSONB LANGUAGE sql AS $envelope$
  SELECT jsonb_build_object(
    'schemaVersion', 1,
    'operationId', p_operation,
    'ownerUserId', p_owner,
    'installationId', 'sql-synthetic-installation',
    'deviceId', 'sql-synthetic-device',
    'logicalClock', jsonb_build_object('physicalMs', p_physical_ms, 'logical', 0),
    'entityType', 'task',
    'entityId', p_task,
    'projectId', p_project,
    'command', 'task.delete',
    'baseUpdatedAt', '2026-01-01T00:00:00Z',
    'intent', '{}'::jsonb,
    'normalizedResultPatch', jsonb_build_object(
      'id', p_task, 'project_id', p_project, 'write_intent', 'task_soft_delete',
      'updated_at', '2026-12-10T00:00:00Z'
    ),
    'dependencyOperationIds', '[]'::jsonb,
    'fieldVersions', '{}'::jsonb
  );
$envelope$;

DO $receipt$
DECLARE
  v_owner CONSTANT UUID := 'f1111111-1111-4111-8111-111111111111';
  v_project CONSTANT UUID := 'f2222222-2222-4222-8222-222222222222';
  v_task CONSTANT UUID := 'f3333333-3333-4333-8333-333333333333';
  v_tombstone_op CONSTANT UUID := 'f4444444-4444-4444-8444-444444444444';
  v_delete_op CONSTANT UUID := 'f5555555-5555-4555-8555-555555555555';
  v_envelope JSONB;
  v_first JSONB;
  v_replay JSONB;
  v_status JSONB;
  v_row public.sync_command_log%ROWTYPE;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner);
  PERFORM set_config('request.jwt.claim.sub', v_owner::TEXT, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::TEXT, true);
  UPDATE public.sync_protocol_state
    SET capabilities = '["command-envelope-v1", "field-lww-v1", "domain-apply-v1"]'::jsonb
    WHERE scope = 'global';

  INSERT INTO public.projects(id, owner_id, title, updated_at)
    VALUES (v_project, v_owner, 'synthetic project', '2026-01-01T00:00:00Z');
  INSERT INTO public.tasks(id, project_id, title, content, updated_at)
    VALUES (v_task, v_project, 'retained task', 'retained content', '2026-01-01T00:00:00Z');

  -- A newer tombstone owns this entity before the stale delete arrives.
  INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, fields, field_versions, tombstone)
    VALUES (v_owner, 'task', v_task,
      jsonb_build_object('id', v_task, 'project_id', v_project, 'title', 'retained task'),
      '{}'::jsonb,
      jsonb_build_object('physicalMs', 500, 'logical', 0, 'deviceId', 'sql-synthetic-device', 'operationId', v_tombstone_op));

  v_envelope := pg_temp.delete_envelope(v_owner, v_project, v_task, v_delete_op, 100);
  v_first := public.sync_apply_offline_command(v_envelope);

  PERFORM pg_temp.assert_tombstone_receipt(v_first->>'status' = 'rejected',
    format('blocked delete must not be acknowledged as a shadow apply: %s', v_first));
  PERFORM pg_temp.assert_tombstone_receipt(v_first->'projectionApplied' = 'false'::jsonb,
    'blocked delete must not claim the projection applied');
  PERFORM pg_temp.assert_tombstone_receipt(v_first->'appliedToDomainTables' = 'false'::jsonb,
    'blocked delete must not claim the domain applied');
  PERFORM pg_temp.assert_tombstone_receipt(v_first->>'operationId' = v_delete_op::TEXT,
    'blocked delete must echo the original operation id');
  PERFORM pg_temp.assert_tombstone_receipt(v_first->>'domainApplyStatus' = 'blocked-by-tombstone'
    AND v_first->'domainApplyResult'->>'reason' = 'stale-delete',
    format('blocked delete must carry the tombstone decision: %s', v_first));
  PERFORM pg_temp.assert_tombstone_receipt(v_first->>'commandDigest' IS NOT NULL,
    'blocked delete keeps the command digest for historical replay');

  SELECT * INTO v_row FROM public.sync_command_log WHERE operation_id = v_delete_op;
  PERFORM pg_temp.assert_tombstone_receipt(FOUND AND v_row.status = 'accepted-shadow'
    AND v_row.command_digest = v_first->>'commandDigest',
    'blocked delete row keeps its historical shadow status and digest');
  PERFORM pg_temp.assert_tombstone_receipt((SELECT status = 'blocked-by-tombstone'
      AND result->>'reason' = 'stale-delete'
    FROM public.sync_command_domain_apply_log WHERE operation_id = v_delete_op AND user_id = v_owner),
    'blocked delete keeps terminal tombstone evidence');
  PERFORM pg_temp.assert_tombstone_receipt((SELECT fields->>'title' = 'retained task'
      AND tombstone->>'operationId' = v_tombstone_op::TEXT
    FROM public.sync_command_projection WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_task),
    'blocked delete must not move the projection or tombstone identity');
  PERFORM pg_temp.assert_tombstone_receipt((SELECT deleted_at IS NULL FROM public.tasks WHERE id = v_task),
    'blocked delete must not delete the domain row');

  v_replay := public.sync_apply_offline_command(v_envelope);
  PERFORM pg_temp.assert_tombstone_receipt(v_replay->>'status' = 'rejected'
    AND v_replay->>'operationId' = v_delete_op::TEXT,
    format('replay of a blocked delete keeps the rejection: %s', v_replay));

  v_status := public.sync_get_offline_command_status(jsonb_build_object('operationId', v_delete_op));
  PERFORM pg_temp.assert_tombstone_receipt(v_status->>'status' = 'rejected'
    AND v_status->>'domainApplyStatus' = 'blocked-by-tombstone'
    AND v_status->'appliedToDomainTables' = 'false'::jsonb,
    'status readback agrees with the synchronous rejection');

  RAISE NOTICE 'PASS: command-envelope delete blocked by tombstone reports no shadow success';
END;
$receipt$;

SELECT 'OFFLINE_COMMAND_TOMBSTONE_RECEIPT_SQL_PASS' AS result;
ROLLBACK;