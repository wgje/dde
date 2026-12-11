-- Synthetic local database only. Run against init plus the tombstone admission migrations.
-- Use the real ingest, domain RPC, status, and retry paths. All fixtures roll back.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';

CREATE FUNCTION pg_temp.assert_domain_admission(ok BOOLEAN, label TEXT)
RETURNS VOID LANGUAGE plpgsql AS $assert$
BEGIN
  IF ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'TOMBSTONE_DOMAIN_ADMISSION_ASSERT: %', label;
  END IF;
END;
$assert$;

CREATE FUNCTION pg_temp.command_envelope(
  p_owner UUID, p_entity UUID, p_operation UUID, p_command TEXT, p_physical_ms BIGINT, p_title TEXT
)
RETURNS JSONB LANGUAGE sql AS $envelope$
  SELECT jsonb_build_object(
    'schemaVersion', 1, 'operationId', p_operation, 'ownerUserId', p_owner,
    'installationId', 'sql-synthetic-installation', 'deviceId', 'sql-synthetic-device',
    'logicalClock', jsonb_build_object('physicalMs', p_physical_ms, 'logical', 0),
    'entityType', 'project', 'entityId', p_entity, 'command', p_command,
    'baseUpdatedAt', '2026-01-01T00:00:00Z', 'intent', '{}'::jsonb,
    'normalizedResultPatch', jsonb_build_object(
      'id', p_entity, 'title', p_title, 'updated_at', '2026-12-10T00:00:00Z'
    ),
    'dependencyOperationIds', '[]'::jsonb, 'fieldVersions', '{}'::jsonb
  );
$envelope$;

CREATE FUNCTION pg_temp.inject_retryable_project_error()
RETURNS TRIGGER LANGUAGE plpgsql AS $fault$
BEGIN
  IF current_setting('test.tombstone_admission_retry_fault', true) = 'on' THEN
    RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'synthetic retryable project update';
  END IF;
  RETURN NEW;
END;
$fault$;

CREATE TRIGGER test_tombstone_admission_retry_fault BEFORE UPDATE ON public.projects
FOR EACH ROW EXECUTE FUNCTION pg_temp.inject_retryable_project_error();

DO $regression$
DECLARE
  v_owner CONSTANT UUID := 'e1111111-1111-4111-8111-111111111111';
  v_blocked_entity CONSTANT UUID := 'e2222222-2222-4222-8222-222222222222';
  v_live_entity CONSTANT UUID := 'e3333333-3333-4333-8333-333333333333';
  v_tombstone_op CONSTANT UUID := 'e4444444-4444-4444-8444-444444444444';
  v_edit_op CONSTANT UUID := 'e5555555-5555-4555-8555-555555555555';
  v_live_op CONSTANT UUID := 'e6666666-6666-4666-8666-666666666666';
  v_retry_entity CONSTANT UUID := 'e7777777-7777-4777-8777-777777777777';
  v_retry_op CONSTANT UUID := 'e8888888-8888-4888-8888-888888888888';
  v_edit JSONB;
  v_retry JSONB;
  v_case RECORD;
  v_status JSONB;
  v_receipt_before JSONB;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner);
  PERFORM set_config('request.jwt.claim.sub', v_owner::TEXT, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::TEXT, true);
  UPDATE public.sync_protocol_state
    SET capabilities = '["command-envelope-v1", "field-lww-v1", "domain-apply-v1"]'::jsonb
    WHERE scope = 'global';

  INSERT INTO public.projects(id, owner_id, title, updated_at) VALUES
    (v_blocked_entity, v_owner, 'retained domain title', '2026-01-01T00:00:00Z'),
    (v_live_entity, v_owner, 'live title', '2026-01-01T00:00:00Z'),
    (v_retry_entity, v_owner, 'retry baseline', '2026-01-01T00:00:00Z');
  -- A tombstone can already exist in projection without a matching domain delete.
  INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, fields, field_versions, tombstone)
    VALUES (v_owner, 'project', v_blocked_entity, '{"title":"retained projection title"}', '{}',
      jsonb_build_object('physicalMs', 200, 'logical', 0, 'deviceId', 'sql-synthetic-device', 'operationId', v_tombstone_op));

  v_edit := pg_temp.command_envelope(v_owner, v_blocked_entity, v_edit_op, 'project.update', 300, 'blocked title');
  PERFORM public.sync_apply_offline_command(v_edit);
  PERFORM pg_temp.assert_domain_admission((SELECT title = 'retained domain title'
    FROM public.projects WHERE id = v_blocked_entity), 'a newer ordinary edit must not update the domain row under a tombstone');
  PERFORM pg_temp.assert_domain_admission((SELECT fields->>'title' = 'retained projection title'
      AND tombstone->>'operationId' = v_tombstone_op::TEXT
    FROM public.sync_command_projection WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_blocked_entity),
    'blocked edit must retain the projection fields and original tombstone identity');

  v_status := public.sync_get_offline_command_status(jsonb_build_object('operationId', v_edit_op));
  PERFORM pg_temp.assert_domain_admission(v_status->>'status' = 'rejected'
    AND v_status->'appliedToDomainTables' = 'false'::jsonb AND v_status->'domainRetryable' = 'false'::jsonb,
    'blocked edit must have explicit terminal readback and no success acknowledgement');
  SELECT to_jsonb(receipt) INTO v_receipt_before FROM public.sync_command_domain_apply_log AS receipt
    WHERE operation_id = v_edit_op AND user_id = v_owner;
  PERFORM pg_temp.assert_domain_admission(v_receipt_before IS NOT NULL, 'blocked edit keeps an owner-bound domain receipt');

  PERFORM public.sync_apply_offline_command(v_edit);
  PERFORM pg_temp.assert_domain_admission((SELECT to_jsonb(receipt) = v_receipt_before
    FROM public.sync_command_domain_apply_log AS receipt WHERE operation_id = v_edit_op AND user_id = v_owner),
    'replaying a terminal command keeps receipt bytes and never reissues the domain write');
  PERFORM pg_temp.assert_domain_admission((SELECT domain_retry_generation = 0
    FROM public.sync_command_log WHERE operation_id = v_edit_op AND user_id = v_owner),
    'terminal replay must not consume a retry generation');
  PERFORM pg_temp.assert_domain_admission((SELECT title = 'retained domain title'
    FROM public.projects WHERE id = v_blocked_entity), 'terminal replay must not update the domain row');

  FOR v_case IN SELECT * FROM (VALUES
    ('e9999999-9999-4999-8999-999999999991'::UUID, 'project.delete', 150, 'stale-delete'),
    ('e9999999-9999-4999-8999-999999999992'::UUID, 'project.restore', 150, 'stale-restore'),
    ('e9999999-9999-4999-8999-999999999993'::UUID, 'project.restore', 400, 'domain-restore-unsupported')
  ) AS cases(operation_id, command, physical_ms, reason)
  LOOP
    PERFORM public.sync_apply_offline_command(pg_temp.command_envelope(
      v_owner, v_blocked_entity, v_case.operation_id, v_case.command, v_case.physical_ms, 'blocked variant'
    ));
    v_status := public.sync_get_offline_command_status(jsonb_build_object('operationId', v_case.operation_id));
    PERFORM pg_temp.assert_domain_admission(v_status->>'status' = 'rejected'
      AND v_status->'domainApplyResult'->>'reason' = v_case.reason, v_case.reason || ' must have an explicit terminal reason');
  END LOOP;
  PERFORM pg_temp.assert_domain_admission((SELECT title = 'retained domain title' AND deleted_at IS NULL
    FROM public.projects WHERE id = v_blocked_entity), 'blocked delete or restore must never modify the domain entity');
  PERFORM pg_temp.assert_domain_admission((SELECT tombstone->>'operationId' = v_tombstone_op::TEXT
    FROM public.sync_command_projection WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_blocked_entity),
    'blocked deletes and restores must retain the original tombstone');

  v_retry := pg_temp.command_envelope(v_owner, v_retry_entity, v_retry_op, 'project.update', 300, 'retry would overwrite');
  PERFORM set_config('test.tombstone_admission_retry_fault', 'on', true);
  PERFORM public.sync_apply_offline_command(v_retry);
  PERFORM set_config('test.tombstone_admission_retry_fault', 'off', true);
  v_status := public.sync_get_offline_command_status(jsonb_build_object('operationId', v_retry_op));
  PERFORM pg_temp.assert_domain_admission(v_status->'domainRetryable' = 'true'::jsonb,
    'a real nested transient fault must yield a recoverable first receipt');

  -- Simulate a retained tombstone from the pre-fix history. It is older than
  -- the pending edit, so comparing versions alone would let the retry through.
  UPDATE public.sync_command_projection SET tombstone = jsonb_build_object('physicalMs', 200, 'logical', 0,
    'deviceId', 'sql-synthetic-device', 'operationId', v_tombstone_op)
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_retry_entity;
  PERFORM public.sync_apply_offline_command(v_retry);
  v_status := public.sync_get_offline_command_status(jsonb_build_object('operationId', v_retry_op));
  PERFORM pg_temp.assert_domain_admission(v_status->>'status' = 'rejected'
    AND v_status->'domainRetryable' = 'false'::jsonb
    AND v_status->'domainApplyResult'->>'reason' = 'edit-blocked-by-tombstone'
    AND v_status->'domainApplyResult'->'previousResult'->>'sqlState' = '40001',
    'retry must become terminal and preserve original fault evidence');
  PERFORM pg_temp.assert_domain_admission((SELECT domain_retry_generation = 0
    FROM public.sync_command_log WHERE operation_id = v_retry_op AND user_id = v_owner),
    'tombstone rejection must not spend a retry generation');
  PERFORM pg_temp.assert_domain_admission((SELECT title = 'retry baseline'
    FROM public.projects WHERE id = v_retry_entity), 'older retained tombstone must still fence a newer retry');

  PERFORM public.sync_apply_offline_command(
    pg_temp.command_envelope(v_owner, v_live_entity, v_live_op, 'project.update', 300, 'applied title')
  );
  v_status := public.sync_get_offline_command_status(jsonb_build_object('operationId', v_live_op));
  PERFORM pg_temp.assert_domain_admission(v_status->'appliedToDomainTables' = 'true'::jsonb,
    'untombstoned edit must still settle as applied');
  PERFORM pg_temp.assert_domain_admission((SELECT title = 'applied title'
    FROM public.projects WHERE id = v_live_entity), 'untombstoned edit must still reach the domain row');
END;
$regression$;

-- Verify that a real task restore's transient failure keeps the tombstone until retry succeeds.
CREATE FUNCTION pg_temp.inject_lifecycle_task_error()
RETURNS TRIGGER LANGUAGE plpgsql AS $fault$
BEGIN
  IF current_setting('test.tombstone_lifecycle_fault', true) = 'on' THEN
    RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'synthetic retryable task restore';
  END IF;
  RETURN NEW;
END;
$fault$;

CREATE TRIGGER test_tombstone_lifecycle_fault BEFORE UPDATE ON public.tasks
FOR EACH ROW EXECUTE FUNCTION pg_temp.inject_lifecycle_task_error();

DO $lifecycle$
DECLARE
  v_owner CONSTANT UUID := 'f1111111-1111-4111-8111-111111111111';
  v_project CONSTANT UUID := 'f2222222-2222-4222-8222-222222222222';
  v_task CONSTANT UUID := 'f3333333-3333-4333-8333-333333333333';
  v_delete CONSTANT UUID := 'f4444444-4444-4444-8444-444444444444';
  v_restore CONSTANT UUID := 'f5555555-5555-4555-8555-555555555555';
  v_stale_delete CONSTANT UUID := 'f6666666-6666-4666-8666-666666666666';
  v_envelope JSONB;
  v_stale_envelope JSONB;
  v_status JSONB;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner);
  PERFORM set_config('request.jwt.claim.sub', v_owner::TEXT, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::TEXT, true);
  INSERT INTO public.projects(id, owner_id, title, updated_at)
    VALUES (v_project, v_owner, 'lifecycle project', '2026-01-01T00:00:00Z');
  INSERT INTO public.tasks(id, project_id, title, content, updated_at, deleted_at)
    VALUES (v_task, v_project, 'lifecycle task', 'retained content', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  v_stale_envelope := pg_temp.command_envelope(v_owner, v_task, v_stale_delete, 'task.delete', 300, 'stale delete')
    || jsonb_build_object('entityType', 'task', 'projectId', v_project);
  -- A historical retry can already exist when newer lifecycle evidence arrives.
  INSERT INTO public.sync_command_log (
    operation_id, user_id, installation_id, device_id, entity_type, entity_id, command,
    logical_clock_physical_ms, logical_clock_logical, base_updated_at, dependency_operation_ids,
    intent, normalized_result_patch, field_versions, envelope, status, command_digest
  ) VALUES (v_stale_delete, v_owner, 'sql-synthetic-installation', 'sql-synthetic-device', 'task', v_task,
    'task.delete', 300, 0, '2026-01-01T00:00:00Z', '[]', '{}', v_stale_envelope->'normalizedResultPatch',
    '{}', v_stale_envelope, 'accepted-shadow', encode(extensions.digest(
      public.sync_offline_command_identity(v_stale_envelope, v_owner)::TEXT, 'sha256'), 'hex'));
  UPDATE public.sync_command_domain_apply_log SET status = 'domain-apply-error',
    result = '{"status":"domain-apply-error","sqlState":"40001","retryable":true}',
    attempt_history = '[{"attempt":1,"status":"domain-apply-error","result":{"sqlState":"40001"}}]'
    WHERE operation_id = v_stale_delete AND user_id = v_owner;
  -- Preserve only the synthetic historical receipt, independent of the old domain outcome.
  DELETE FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_task;
  INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, fields, field_versions, tombstone)
    VALUES (v_owner, 'task', v_task, '{}', '{}', jsonb_build_object(
      'physicalMs', 200, 'logical', 0, 'deviceId', 'sql-synthetic-device', 'operationId', v_delete));

  v_envelope := pg_temp.command_envelope(v_owner, v_task, v_restore, 'task.restore', 400, 'ignored title')
    || jsonb_build_object('entityType', 'task', 'projectId', v_project,
      'normalizedResultPatch', jsonb_build_object('id', v_task, 'project_id', v_project, 'title', 'ignored candidate title',
        'write_intent', 'task_soft_delete', 'deleted_at', NULL, 'updated_at', '2026-12-10T00:00:00Z'));
  PERFORM set_config('test.tombstone_lifecycle_fault', 'on', true);
  PERFORM public.sync_apply_offline_command(v_envelope);
  PERFORM set_config('test.tombstone_lifecycle_fault', 'off', true);
  v_status := public.sync_get_offline_command_status(jsonb_build_object('operationId', v_restore));
  PERFORM pg_temp.assert_domain_admission(v_status->'domainRetryable' = 'true'::jsonb,
    format('first task restore actually reaches the transient failure: %s', v_status - 'commandIdentity'));
  PERFORM pg_temp.assert_domain_admission((SELECT deleted_at IS NOT NULL FROM public.tasks WHERE id = v_task),
    'the domain row remains deleted during a failed restore');
  PERFORM pg_temp.assert_domain_admission((SELECT tombstone->>'operationId' = v_delete::TEXT AND restore_version IS NULL
    FROM public.sync_command_projection WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_task),
    'the projection remains deleted until the domain receipt succeeds');

  PERFORM public.sync_apply_offline_command(v_envelope);
  v_status := public.sync_get_offline_command_status(jsonb_build_object('operationId', v_restore));
  PERFORM pg_temp.assert_domain_admission(v_status->'appliedToDomainTables' = 'true'::jsonb,
    'retry settles the original restore operation');
  PERFORM pg_temp.assert_domain_admission((SELECT deleted_at IS NULL AND content = 'retained content'
    FROM public.tasks WHERE id = v_task), 'restore clears deletion and preserves task content');
  PERFORM pg_temp.assert_domain_admission((SELECT tombstone IS NULL AND restore_version->>'operationId' = v_restore::TEXT
    FROM public.sync_command_projection WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_task),
    'only a successful restore clears the tombstone and leaves an operation frontier');

  -- Per-field versions are independent of the restore operation clock. Model a
  -- restore that advanced lifecycle state but did not win any field.
  UPDATE public.sync_command_projection SET field_versions = '{}'
    WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_task;
  PERFORM public.sync_apply_offline_command(v_stale_envelope);
  v_status := public.sync_get_offline_command_status(jsonb_build_object('operationId', v_stale_delete));
  PERFORM pg_temp.assert_domain_admission(v_status->>'status' = 'rejected'
    AND v_status->'domainApplyResult'->>'reason' = 'restore-supersedes-command',
    'a newer restore also fences a historical delete retry without a current tombstone');
  PERFORM pg_temp.assert_domain_admission(v_status->'domainAttemptHistory'->1->>'event' = 'retry-denied'
    AND v_status->>'domainAttemptCount' = '1', 'retry denial retains the prior attempt and records the admission decision');
  PERFORM pg_temp.assert_domain_admission((SELECT deleted_at IS NULL FROM public.tasks WHERE id = v_task),
    'late older delete must not delete the recovered task');
END;
$lifecycle$;

SELECT 'SYNC_COMMAND_DOMAIN_TOMBSTONE_ADMISSION_SQL_PASS' AS result;
ROLLBACK;
