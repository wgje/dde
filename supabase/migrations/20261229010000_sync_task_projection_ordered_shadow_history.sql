BEGIN;
SET LOCAL lock_timeout = '5s';

-- A projection with proven task history can be rebuilt in business order.
-- Domain application requires its own ordered receipt and writer contract.
CREATE OR REPLACE FUNCTION public.sync_rebuild_shadow_task_projection()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $rebuild$
DECLARE
  projection public.sync_command_projection%ROWTYPE;
  command_row public.sync_command_log%ROWTYPE;
  first_command TEXT;
  history_incomplete BOOLEAN;
  next_fields JSONB := '{}'::jsonb;
  next_versions JSONB := '{}'::jsonb;
  next_tombstone JSONB;
  next_restore JSONB;
  command_version JSONB;
  field_key TEXT;
  field_value JSONB;
  field_version JSONB;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.sync_protocol_state
    WHERE scope = 'global' AND capabilities @> '["field-lww-v1"]'::jsonb
      AND NOT capabilities @> '["domain-apply-v1"]'::jsonb
  ) THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    NEW.user_id::text || ':' || NEW.entity_type || ':' || NEW.entity_id::text, 401201
  ));
  SELECT * INTO projection FROM public.sync_command_projection
  WHERE user_id = NEW.user_id AND entity_type = NEW.entity_type AND entity_id = NEW.entity_id
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;

  SELECT c.command INTO first_command FROM public.sync_command_log c
  WHERE c.user_id = NEW.user_id AND c.entity_type = NEW.entity_type AND c.entity_id = NEW.entity_id
  ORDER BY c.logical_clock_physical_ms, c.logical_clock_logical, c.device_id, c.operation_id
  LIMIT 1;
  IF first_command IS DISTINCT FROM 'task.create' THEN RETURN NEW; END IF;

  SELECT COUNT(*) FILTER (WHERE c.command = 'task.create') <> 1
    OR bool_or(c.tombstone_rejection IS NOT NULL OR d.operation_id IS NOT NULL)
    OR NOT bool_or(c.command IN ('task.delete', 'task.permanently_delete', 'task.restore'))
    INTO history_incomplete
  FROM public.sync_command_log c
  LEFT JOIN public.sync_command_domain_apply_log d
    ON d.operation_id = c.operation_id AND d.user_id = c.user_id
  WHERE c.user_id = NEW.user_id AND c.entity_type = NEW.entity_type AND c.entity_id = NEW.entity_id;
  IF history_incomplete IS DISTINCT FROM FALSE THEN RETURN NEW; END IF;

  -- A legacy field or a restore from a dedicated domain RPC may have no log row.
  -- The shadow replay cannot replace any projection carrying that authority.
  IF EXISTS (
    SELECT 1 FROM (
      SELECT projection.field_versions->key AS version FROM jsonb_object_keys(projection.fields) AS keys(key)
      UNION ALL SELECT projection.tombstone WHERE projection.tombstone IS NOT NULL
      UNION ALL SELECT projection.restore_version WHERE projection.restore_version IS NOT NULL
    ) AS current_versions
    WHERE NOT EXISTS (
      SELECT 1 FROM public.sync_command_log c
      WHERE c.user_id = NEW.user_id AND c.entity_type = NEW.entity_type AND c.entity_id = NEW.entity_id
        AND c.operation_id::text = current_versions.version->>'operationId'
    )
  ) THEN RETURN NEW; END IF;

  FOR command_row IN
    SELECT c.* FROM public.sync_command_log c
    WHERE c.user_id = NEW.user_id AND c.entity_type = NEW.entity_type AND c.entity_id = NEW.entity_id
    ORDER BY c.logical_clock_physical_ms, c.logical_clock_logical, c.device_id, c.operation_id
  LOOP
    command_version := jsonb_build_object(
      'physicalMs', command_row.logical_clock_physical_ms, 'logical', command_row.logical_clock_logical,
      'deviceId', command_row.device_id, 'operationId', command_row.operation_id
    );
    IF command_row.command IN ('task.delete', 'task.permanently_delete') THEN
      next_tombstone := command_version;
      CONTINUE;
    ELSIF command_row.command = 'task.restore' THEN
      next_tombstone := NULL;
      next_restore := command_version;
    ELSIF next_tombstone IS NOT NULL THEN
      CONTINUE;
    END IF;

    FOR field_key, field_value IN SELECT key, value FROM jsonb_each(command_row.normalized_result_patch)
    LOOP
      field_version := COALESCE(command_row.field_versions->field_key, command_version);
      IF public.sync_compare_command_version(next_versions->field_key, field_version) > 0 THEN
        next_fields := jsonb_set(next_fields, ARRAY[field_key], field_value, true);
        next_versions := jsonb_set(next_versions, ARRAY[field_key], field_version, true);
      END IF;
    END LOOP;
  END LOOP;

  UPDATE public.sync_command_projection p
  SET fields = next_fields, field_versions = next_versions,
      tombstone = next_tombstone, restore_version = next_restore, updated_at = clock_timestamp()
  WHERE p.user_id = NEW.user_id AND p.entity_type = NEW.entity_type AND p.entity_id = NEW.entity_id
    AND (p.fields, p.field_versions, p.tombstone, p.restore_version)
      IS DISTINCT FROM (next_fields, next_versions, next_tombstone, next_restore);
  RETURN NEW;
END;
$rebuild$;

REVOKE ALL ON FUNCTION public.sync_rebuild_shadow_task_projection() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS zzzzz_sync_rebuild_shadow_task_projection ON public.sync_command_log;
CREATE TRIGGER zzzzz_sync_rebuild_shadow_task_projection
AFTER INSERT ON public.sync_command_log
FOR EACH ROW WHEN (NEW.entity_type = 'task' AND NEW.tombstone_rejection IS NULL)
EXECUTE FUNCTION public.sync_rebuild_shadow_task_projection();

COMMENT ON FUNCTION public.sync_rebuild_shadow_task_projection() IS
  'Rebuilds owner-scoped task shadow projections in business order using a complete command history. Bypasses domain-apply mode.';

-- Guard the most recent confirmed task delete/restore interval in domain mode.
-- Both boundaries must have applied receipts. A wall clock alone grants no authority.
CREATE OR REPLACE FUNCTION public.sync_guard_task_edit_in_restored_interval()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $interval$
DECLARE
  restore_version JSONB;
  previous_lifecycle RECORD;
  previous_version JSONB;
  incoming_version JSONB;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.sync_protocol_state WHERE scope = 'global'
      AND capabilities @> '["field-lww-v1", "domain-apply-v1"]'::jsonb
  ) THEN RETURN NEW; END IF;

  -- The prior admission trigger takes the same owner/entity lock before INSERT.
  SELECT p.restore_version INTO restore_version
  FROM public.sync_command_projection p
  WHERE p.user_id = NEW.user_id AND p.entity_type = NEW.entity_type AND p.entity_id = NEW.entity_id
    AND p.tombstone IS NULL;
  IF restore_version IS NULL THEN RETURN NEW; END IF;
  incoming_version := jsonb_build_object('physicalMs', NEW.logical_clock_physical_ms,
    'logical', NEW.logical_clock_logical, 'deviceId', NEW.device_id, 'operationId', NEW.operation_id);
  IF public.sync_compare_command_version(restore_version, incoming_version) >= 0 THEN RETURN NEW; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.sync_command_log c
    JOIN public.sync_command_domain_apply_log d
      ON d.operation_id = c.operation_id AND d.user_id = c.user_id
      AND d.entity_type = c.entity_type AND d.entity_id = c.entity_id
    WHERE c.user_id = NEW.user_id AND c.entity_type = NEW.entity_type AND c.entity_id = NEW.entity_id
      AND c.command = 'task.restore' AND c.tombstone_rejection IS NULL
      AND d.status IN ('applied', 'idempotent-replay')
      AND c.operation_id::text = restore_version->>'operationId'
      AND jsonb_build_object('physicalMs', c.logical_clock_physical_ms, 'logical', c.logical_clock_logical,
        'deviceId', c.device_id, 'operationId', c.operation_id) = restore_version
  ) THEN RETURN NEW; END IF;

  SELECT c.command, c.operation_id, c.logical_clock_physical_ms, c.logical_clock_logical, c.device_id
  INTO previous_lifecycle
  FROM public.sync_command_log c
  JOIN public.sync_command_domain_apply_log d
    ON d.operation_id = c.operation_id AND d.user_id = c.user_id
    AND d.entity_type = c.entity_type AND d.entity_id = c.entity_id
  WHERE c.user_id = NEW.user_id AND c.entity_type = NEW.entity_type AND c.entity_id = NEW.entity_id
    AND c.command IN ('task.delete', 'task.permanently_delete', 'task.restore')
    AND c.tombstone_rejection IS NULL AND d.status IN ('applied', 'idempotent-replay')
    AND public.sync_compare_command_version(incoming_version,
      jsonb_build_object('physicalMs', c.logical_clock_physical_ms, 'logical', c.logical_clock_logical,
        'deviceId', c.device_id, 'operationId', c.operation_id)) < 0
  ORDER BY c.logical_clock_physical_ms DESC, c.logical_clock_logical DESC, c.device_id DESC, c.operation_id DESC
  LIMIT 1;
  IF NOT FOUND OR previous_lifecycle.command = 'task.restore' THEN RETURN NEW; END IF;
  previous_version := jsonb_build_object('physicalMs', previous_lifecycle.logical_clock_physical_ms,
    'logical', previous_lifecycle.logical_clock_logical, 'deviceId', previous_lifecycle.device_id,
    'operationId', previous_lifecycle.operation_id);
  IF public.sync_compare_command_version(previous_version, incoming_version) <= 0 THEN RETURN NEW; END IF;

  NEW.tombstone_rejection := jsonb_build_object('status', 'blocked-by-tombstone',
    'reason', 'edit-blocked-by-tombstone', 'winningVersion', previous_version,
    'winningTombstone', previous_version, 'latestRestoreVersion', restore_version, 'retryable', false);
  RETURN NEW;
END;
$interval$;

REVOKE ALL ON FUNCTION public.sync_guard_task_edit_in_restored_interval() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS guard_z_offline_task_edit_in_restored_interval ON public.sync_command_log;
CREATE TRIGGER guard_z_offline_task_edit_in_restored_interval
BEFORE INSERT ON public.sync_command_log
FOR EACH ROW WHEN (NEW.entity_type = 'task' AND NEW.tombstone_rejection IS NULL
  AND NEW.command IN ('task.create', 'task.update', 'task.move', 'task.reorder', 'task.detach', 'task.assign',
    'task.tags.update', 'task.parking_meta.update', 'task.attention_items.update', 'task.todo.update'))
EXECUTE FUNCTION public.sync_guard_task_edit_in_restored_interval();

-- The delete writer owns its audit identity. Keep the caller's GUC frame,
-- including the RPC digest already bound by the stable replay resolver.
DO $delete_audit_binding$
DECLARE
  writer REGPROCEDURE := 'public.sync_delete_tasks__unguarded_20260628(jsonb)'::regprocedure;
  body TEXT;
  definition TEXT;
  write_boundary CONSTANT TEXT := '  IF v_delete_mode = ''soft'' THEN';
  scoped_keys CONSTANT TEXT[] := ARRAY['app.operation_id', 'app.client_git_sha',
    'app.client_origin', 'app.deployment_epoch', 'app.origin_unverified'];
  setting TEXT;
BEGIN
  SELECT replace(prosrc, chr(13) || chr(10), chr(10)) INTO STRICT body FROM pg_proc
  WHERE oid = writer AND proowner = 'postgres'::regrole AND prosecdef
    AND NOT has_function_privilege('authenticated', oid, 'EXECUTE')
    AND NOT has_function_privilege('anon', oid, 'EXECUTE');
  IF md5(body) = '0ba4564a3cf1c11f63d59ca7e8b4d4ef' THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc WHERE oid = writer AND proconfig @> ARRAY[
        'app.operation_id=', 'app.client_git_sha=', 'app.client_origin=',
        'app.deployment_epoch=', 'app.origin_unverified=']::text[]
    ) THEN
      RAISE EXCEPTION 'task delete audit binding postimage lost its caller-scoped GUCs';
    END IF;
    RETURN;
  END IF;
  IF md5(body) NOT IN ('a4709f70276ceab3d954e656a552bc12', '821a094ca0c9f85e04fd93174d31cecf')
    OR length(body) - length(replace(body, write_boundary, '')) <> length(write_boundary) THEN
    RAISE EXCEPTION 'task delete audit binding requires the reviewed private writer';
  END IF;  definition := replace(pg_get_functiondef(writer), chr(13) || chr(10), chr(10));
  EXECUTE replace(definition, write_boundary, $audit_context$  PERFORM set_config('app.operation_id', v_op_id::text, true);
  PERFORM set_config('app.client_git_sha', COALESCE(v_client_git, ''), true);
  PERFORM set_config('app.client_origin', COALESCE(v_client_origin, ''), true);
  PERFORM set_config('app.deployment_epoch', v_client_epoch::text, true);
  PERFORM set_config('app.origin_unverified', 'true', true);

  IF v_delete_mode = 'soft' THEN$audit_context$);
  FOREACH setting IN ARRAY scoped_keys LOOP
    EXECUTE format('ALTER FUNCTION %s SET %s TO %L', writer,
      array_to_string(ARRAY(SELECT quote_ident(part) FROM unnest(string_to_array(setting, '.')) part), '.'), '');
  END LOOP;
END;
$delete_audit_binding$;

-- Resolve the common contiguous text-edit case at the domain transaction boundary.
-- No projection or audit row alone authorizes a change to the task.
CREATE OR REPLACE FUNCTION public.sync_apply_task_restore_with_history(
  restore_command public.sync_command_log, task_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $ordered_restore$
DECLARE
  deletion_version JSONB;
  incoming_restore_version JSONB := jsonb_build_object('physicalMs', restore_command.logical_clock_physical_ms,
    'logical', restore_command.logical_clock_logical, 'deviceId', restore_command.device_id,
    'operationId', restore_command.operation_id);
  deletion_id UUID;
  target_project UUID := NULLIF(task_payload->'task'->>'project_id', '')::uuid;
  interval_edits UUID[];
  unverified_interval_count INTEGER;
  restore_audit_ids BIGINT[];
  final_audit_id BIGINT;
  restore_payload_digest TEXT;
  restore_client_git_sha TEXT;
  restore_client_origin TEXT;
  restore_deployment_epoch TEXT;
  edit_audit public.task_change_audit%ROWTYPE;
  delete_audit public.task_change_audit%ROWTYPE;
  final_audit public.task_change_audit%ROWTYPE;
  locked_task public.tasks%ROWTYPE;
  restored_task public.tasks%ROWTYPE;
  restored_result JSONB;
  final_result JSONB;
  corrected_values JSONB;
  corrected_versions JSONB;
  corrected_fields TEXT[];
  receipt_changed_fields TEXT[];
  content_value TEXT;
  title_value TEXT;
  pending_result CONSTANT JSONB := '{"status":"reconciliation-pending","reason":"task-restore-history-unverified"}'::jsonb;
BEGIN
  SELECT p.tombstone INTO deletion_version FROM public.sync_command_projection p
  WHERE p.user_id = restore_command.user_id AND p.entity_type = 'task' AND p.entity_id = restore_command.entity_id;
  IF deletion_version IS NULL THEN
    RETURN public.sync_upsert_task(task_payload);
  END IF;

  SELECT c.operation_id INTO deletion_id
  FROM public.sync_command_log c
  JOIN public.sync_command_domain_apply_log d USING (operation_id, user_id, entity_type, entity_id)
  WHERE c.user_id = restore_command.user_id AND c.entity_type = 'task' AND c.entity_id = restore_command.entity_id
    AND c.command = 'task.delete' AND c.tombstone_rejection IS NULL
    AND c.operation_id::text = deletion_version->>'operationId'
    AND jsonb_build_object('physicalMs', c.logical_clock_physical_ms, 'logical', c.logical_clock_logical,
      'deviceId', c.device_id, 'operationId', c.operation_id) = deletion_version
    AND d.status IN ('applied', 'idempotent-replay') AND d.result->>'deleted_count' = '1'
    AND d.result->'skipped_ids' = '[]'::jsonb;
  IF deletion_id IS NULL THEN
    -- Legacy projections can lack the delete receipt. A plain restore remains
    -- compatible, but any command in its interval still makes correction unsafe.
    SELECT count(*) INTO unverified_interval_count
    FROM public.sync_command_log c
    CROSS JOIN LATERAL (SELECT jsonb_build_object('physicalMs', c.logical_clock_physical_ms,
      'logical', c.logical_clock_logical, 'deviceId', c.device_id, 'operationId', c.operation_id) AS value) AS version
    WHERE c.user_id = restore_command.user_id AND c.entity_type = 'task' AND c.entity_id = restore_command.entity_id
      AND c.command NOT IN ('task.delete', 'task.permanently_delete', 'task.restore')
      AND c.tombstone_rejection IS NULL
      AND public.sync_compare_command_version(deletion_version, version.value) > 0
      AND public.sync_compare_command_version(version.value, incoming_restore_version) > 0;
    IF unverified_interval_count > 0 THEN
      RETURN pending_result || '{"evidence":"delete-receipt-unverified"}'::jsonb;
    END IF;
    RETURN public.sync_upsert_task(task_payload);
  END IF;
  -- A command in the interval without a confirmed domain write makes the
  -- suffix incomplete even if the row currently looks clean.
  SELECT count(*) INTO unverified_interval_count
  FROM public.sync_command_log c
  LEFT JOIN public.sync_command_domain_apply_log d
    ON d.operation_id = c.operation_id AND d.user_id = c.user_id
    AND d.entity_type = c.entity_type AND d.entity_id = c.entity_id
  CROSS JOIN LATERAL (SELECT jsonb_build_object('physicalMs', c.logical_clock_physical_ms,
    'logical', c.logical_clock_logical, 'deviceId', c.device_id, 'operationId', c.operation_id) AS value) AS version
  WHERE c.user_id = restore_command.user_id AND c.entity_type = 'task' AND c.entity_id = restore_command.entity_id
    AND c.command NOT IN ('task.delete', 'task.permanently_delete', 'task.restore')
    AND c.tombstone_rejection IS NULL
    AND public.sync_compare_command_version(deletion_version, version.value) > 0
    AND public.sync_compare_command_version(version.value, incoming_restore_version) > 0
    AND (d.operation_id IS NULL OR d.status NOT IN ('applied', 'idempotent-replay'));
  IF unverified_interval_count > 0 THEN
    RETURN pending_result || jsonb_build_object('evidence', 'interval-receipt-unverified',
      'unverifiedCommands', unverified_interval_count);
  END IF;

  SELECT array_agg(c.operation_id ORDER BY c.operation_id) INTO interval_edits
  FROM public.sync_command_log c
  JOIN public.sync_command_domain_apply_log d USING (operation_id, user_id, entity_type, entity_id)
  CROSS JOIN LATERAL (SELECT jsonb_build_object('physicalMs', c.logical_clock_physical_ms,
    'logical', c.logical_clock_logical, 'deviceId', c.device_id, 'operationId', c.operation_id) AS value) AS version
  WHERE c.user_id = restore_command.user_id AND c.entity_type = 'task' AND c.entity_id = restore_command.entity_id
    AND c.command NOT IN ('task.delete', 'task.permanently_delete', 'task.restore')
    AND c.tombstone_rejection IS NULL AND d.status IN ('applied', 'idempotent-replay')
    AND public.sync_compare_command_version(deletion_version, version.value) > 0
    AND public.sync_compare_command_version(version.value, incoming_restore_version) > 0;
  IF interval_edits IS NULL THEN
    RETURN public.sync_upsert_task(task_payload);
  END IF;

  -- The reviewed reconciler is deliberately limited to one contiguous,
  -- fully provable text update. Other shapes retain all evidence and hold.
  IF cardinality(interval_edits) <> 1 OR auth.uid() IS DISTINCT FROM restore_command.user_id THEN
    RETURN pending_result;
  END IF;
  PERFORM 1 FROM public.projects p WHERE p.id = target_project AND p.owner_id = restore_command.user_id
    AND p.deleted_at IS NULL FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN pending_result; END IF;
  SELECT t.* INTO locked_task FROM public.tasks t WHERE t.id = restore_command.entity_id
    AND t.project_id = target_project AND t.deleted_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN pending_result; END IF;

  SELECT a.* INTO edit_audit FROM public.sync_command_log c
  JOIN public.sync_command_domain_apply_log d USING (operation_id, user_id, entity_type, entity_id)
  JOIN public.sync_operation_log o ON o.operation_id = c.operation_id AND o.user_id = c.user_id
    AND o.entity_type = c.entity_type AND o.entity_id = c.entity_id
  JOIN public.task_change_audit a ON a.id::text = d.result->>'audit_id' AND a.operation_id = o.operation_id
    AND a.owner_id = o.user_id AND a.task_id = o.entity_id AND a.payload_digest = o.payload_digest
  WHERE c.operation_id = interval_edits[1] AND c.command = 'task.update'
    AND a.project_id = target_project AND a.op = 'UPDATE' AND a.old_deleted_at IS NULL AND a.new_deleted_at IS NULL
    AND o.client_origin = 'offline-command-domain-apply' AND o.status = 'applied'
    AND d.result = o.result_payload AND a.new_updated_at IS NOT NULL
    AND a.new_updated_at = (d.result->>'updated_at')::timestamptz;
  IF NOT FOUND THEN RETURN pending_result || '{"evidence":"edit-audit-unverified"}'::jsonb; END IF;

  -- Bind the following audit to the delete receipt. Older audits can have a
  -- misattributed operation ID, so the exact RPC digest is required as well.
  SELECT a.* INTO delete_audit FROM public.task_change_audit a
  JOIN public.sync_operation_log o ON o.operation_id = deletion_id AND o.user_id = restore_command.user_id
    AND o.entity_type = 'task-delete' AND o.entity_id = target_project AND o.payload_digest = a.payload_digest
  WHERE a.task_id = locked_task.id AND a.owner_id = restore_command.user_id AND a.project_id = target_project
    AND a.id > edit_audit.id AND a.op = 'UPDATE' AND a.old_deleted_at IS NULL
    AND a.new_deleted_at = locked_task.deleted_at AND a.old_updated_at = edit_audit.new_updated_at
    AND a.old_content IS NOT DISTINCT FROM edit_audit.new_content AND a.old_title IS NOT DISTINCT FROM edit_audit.new_title
    AND o.client_origin = 'offline-command-domain-apply' AND o.status = 'applied'
  ORDER BY a.id LIMIT 1;
  IF NOT FOUND THEN RETURN pending_result || '{"evidence":"delete-audit-unverified"}'::jsonb; END IF;
  IF delete_audit.new_content IS DISTINCT FROM locked_task.content
    OR delete_audit.new_title IS DISTINCT FROM locked_task.title
    OR delete_audit.new_updated_at IS DISTINCT FROM locked_task.updated_at
    OR (delete_audit.old_record - ARRAY['updated_at', 'content', 'title'])
      IS DISTINCT FROM (edit_audit.old_record - ARRAY['updated_at', 'content', 'title'])
    OR (to_jsonb(locked_task) - ARRAY['updated_at', 'deleted_at', 'structure_revision'])
      IS DISTINCT FROM (delete_audit.old_record - ARRAY['updated_at', 'deleted_at', 'structure_revision'])
    OR locked_task.structure_revision IS DISTINCT FROM (delete_audit.old_record->>'structure_revision')::bigint + 1
    OR EXISTS (SELECT 1 FROM public.task_change_audit a WHERE a.task_id = locked_task.id
      AND a.id > edit_audit.id AND a.id <> delete_audit.id)
    OR EXISTS (SELECT 1 FROM public.task_change_audit_archive a WHERE a.task_id = locked_task.id
      AND a.id > edit_audit.id) THEN
    RETURN pending_result || '{"evidence":"row-lineage-unverified"}'::jsonb;
  END IF;

  corrected_fields := ARRAY_REMOVE(ARRAY[
    CASE WHEN edit_audit.old_content IS DISTINCT FROM edit_audit.new_content THEN 'content' END,
    CASE WHEN edit_audit.old_title IS DISTINCT FROM edit_audit.new_title THEN 'title' END
  ], NULL);
  IF cardinality(corrected_fields) = 0 THEN RETURN pending_result; END IF;
  content_value := CASE WHEN task_payload->'task' ? 'content'
    THEN task_payload->'task'->>'content' ELSE edit_audit.old_content END;
  title_value := CASE WHEN task_payload->'task' ? 'title'
    THEN task_payload->'task'->>'title' ELSE edit_audit.old_title END;
  restored_result := public.sync_upsert_task(task_payload);
  IF restored_result->>'status' IS DISTINCT FROM 'applied' THEN RETURN restored_result; END IF;
  -- The nested task RPC owns and clears its own audit frame. Rebind the
  -- corrective trigger to the exact persisted restore operation digest.
  SELECT payload_digest, client_git_sha, client_origin, deployment_epoch::text
    INTO restore_payload_digest, restore_client_git_sha, restore_client_origin, restore_deployment_epoch
  FROM public.sync_operation_log
  WHERE operation_id = restore_command.operation_id AND user_id = restore_command.user_id
    AND entity_type = 'task' AND entity_id = restore_command.entity_id;
  IF NOT FOUND OR restore_payload_digest IS NULL THEN
    RAISE EXCEPTION 'ordered task restore lost its exact operation receipt';
  END IF;
  PERFORM set_config('app.operation_id', restore_command.operation_id::text, true);
  PERFORM set_config('app.client_git_sha', COALESCE(restore_client_git_sha, ''), true);
  PERFORM set_config('app.client_origin', COALESCE(restore_client_origin, ''), true);
  PERFORM set_config('app.deployment_epoch', COALESCE(restore_deployment_epoch, '0'), true);
  PERFORM set_config('app.payload_digest', restore_payload_digest, true);
  PERFORM set_config('app.origin_unverified', 'true', true);  UPDATE public.tasks t SET content = content_value, title = title_value
  WHERE t.id = locked_task.id AND t.project_id = target_project AND t.deleted_at IS NULL
    AND t.content IS NOT DISTINCT FROM locked_task.content AND t.title IS NOT DISTINCT FROM locked_task.title
  RETURNING t.* INTO restored_task;
  IF NOT FOUND THEN RAISE EXCEPTION 'ordered task restore lost its confirmed row'; END IF;

  -- Rebind the public receipt to the final corrective audit, not the earlier
  -- deleted_at update. The original audit remains immutable evidence.
  SELECT array_agg(a.id ORDER BY a.id), (array_agg(a.id ORDER BY a.id DESC))[1]
    INTO restore_audit_ids, final_audit_id
  FROM public.task_change_audit a
  JOIN public.sync_operation_log o ON o.operation_id = restore_command.operation_id
    AND o.user_id = restore_command.user_id AND o.entity_type = 'task' AND o.entity_id = restore_command.entity_id
    AND o.payload_digest = a.payload_digest
  WHERE a.task_id = restore_command.entity_id AND a.owner_id = restore_command.user_id
    AND a.project_id = target_project AND a.operation_id = restore_command.operation_id;
  IF cardinality(restore_audit_ids) IS DISTINCT FROM 2 OR final_audit_id IS NULL THEN
    RAISE EXCEPTION 'ordered task restore requires exactly two restore audit rows';
  END IF;
  SELECT a.* INTO final_audit FROM public.task_change_audit a WHERE a.id = final_audit_id;
  IF final_audit.old_deleted_at IS NOT NULL OR final_audit.new_deleted_at IS NOT NULL
    OR final_audit.old_content IS DISTINCT FROM locked_task.content
    OR final_audit.new_content IS DISTINCT FROM restored_task.content
    OR final_audit.old_title IS DISTINCT FROM locked_task.title
    OR final_audit.new_title IS DISTINCT FROM restored_task.title
    OR final_audit.new_updated_at IS DISTINCT FROM restored_task.updated_at THEN
    RAISE EXCEPTION 'ordered task restore final audit does not match the corrected row';
  END IF;
  receipt_changed_fields := ARRAY(
    SELECT DISTINCT field FROM (
      SELECT jsonb_array_elements_text(COALESCE(restored_result->'changed_fields', '[]'::jsonb)) AS field
      UNION ALL
      SELECT CASE WHEN final_audit.old_content IS DISTINCT FROM final_audit.new_content THEN 'content' END
      UNION ALL
      SELECT CASE WHEN final_audit.old_title IS DISTINCT FROM final_audit.new_title THEN 'title' END
    ) AS changed_fields WHERE field IS NOT NULL ORDER BY field
  );

  -- Only fields changed by the interval edit advance their projection clock.
  SELECT jsonb_object_agg(field, to_jsonb(restored_task)->field), jsonb_object_agg(field, incoming_restore_version)
  INTO corrected_values, corrected_versions FROM unnest(corrected_fields) AS field;
  UPDATE public.sync_command_projection p
  SET fields = p.fields || corrected_values,
      field_versions = p.field_versions || corrected_versions,
      updated_at = clock_timestamp()
  WHERE p.user_id = restore_command.user_id AND p.entity_type = 'task' AND p.entity_id = restore_command.entity_id;

  final_result := restored_result || jsonb_build_object(
    'updated_at', final_audit.new_updated_at,
    'audit_id', final_audit.id,
    'changed_fields', to_jsonb(receipt_changed_fields),
    'orderedRestore', jsonb_build_object(
      'supersededEdit', interval_edits[1], 'deleteOperation', deletion_id,
      'editAuditId', edit_audit.id, 'deleteAuditId', delete_audit.id,
      'auditIds', to_jsonb(restore_audit_ids), 'finalAuditId', final_audit.id,
      'restoredFields', to_jsonb(corrected_fields), 'changedFields', to_jsonb(receipt_changed_fields)));
  UPDATE public.sync_operation_log SET result_payload = final_result
  WHERE operation_id = restore_command.operation_id AND user_id = restore_command.user_id;
  RETURN final_result;
END;
$ordered_restore$;

REVOKE ALL ON FUNCTION public.sync_apply_task_restore_with_history(public.sync_command_log, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

DO $install_ordered_restore$
DECLARE
  writer CONSTANT REGPROCEDURE := 'public.sync_apply_command_domain_tables()'::regprocedure;
  body TEXT;
  direct_call CONSTANT TEXT := $call$        domain_result:=public.sync_upsert_task(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'task',COALESCE(NEW.normalized_result_patch->'task',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));$call$;
  ordered_call CONSTANT TEXT := $call$        IF NEW.command = 'task.restore' THEN
          domain_result := public.sync_apply_task_restore_with_history(NEW, jsonb_build_object(
            'operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at,
            'task', COALESCE(NEW.normalized_result_patch->'task', NEW.normalized_result_patch),
            'client_origin', 'offline-command-domain-apply'));
        ELSE
$call$ || direct_call || chr(10) || '        END IF;';
BEGIN
  SELECT replace(prosrc, chr(13) || chr(10), chr(10)) INTO STRICT body FROM pg_proc
  WHERE oid = writer AND proowner = 'postgres'::regrole AND prosecdef
    AND proconfig = ARRAY['search_path=public, extensions, pg_temp']::text[]
    AND NOT has_function_privilege('authenticated', oid, 'EXECUTE')
    AND NOT has_function_privilege('anon', oid, 'EXECUTE');
  IF md5(body) = '2a78ce86004a0793f6a4723b4e154ccd' THEN
    IF position('sync_apply_task_restore_with_history' IN body) = 0 THEN
      RAISE EXCEPTION 'ordered restore postimage lost its history dispatcher';
    END IF;
    RETURN;
  END IF;
  IF md5(body) NOT IN ('dc342513df28fb5deab86e517a9d389d', 'd35c14e7dbc1befe97ffdc5d5dac8f8d')
    OR length(body) - length(replace(body, direct_call, '')) <> length(direct_call) THEN
    RAISE EXCEPTION 'ordered restore requires the reviewed private domain writer';
  END IF;
  EXECUTE replace(replace(pg_get_functiondef(writer), chr(13) || chr(10), chr(10)), direct_call, ordered_call);
END;
$install_ordered_restore$;

COMMIT;
