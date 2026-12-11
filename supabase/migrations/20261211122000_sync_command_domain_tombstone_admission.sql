BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Keep projection and domain writes behind the same tombstone decision.
-- The domain RPC trigger body differs between frozen init and the live migration chain.
-- Its existing implementation and grants are preserved.
ALTER TABLE public.sync_command_log
  ADD COLUMN IF NOT EXISTS tombstone_rejection JSONB;

DO $preflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.sync_command_projection'::regclass
      AND attname = 'restore_version' AND atttypid = 'jsonb'::regtype AND NOT attisdropped
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.sync_command_log'::regclass
      AND attname = 'tombstone_rejection' AND atttypid = 'jsonb'::regtype AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'offline tombstone projection columns must be jsonb';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public.sync_apply_command_projection()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
  v_capabilities JSONB;
  current_row public.sync_command_projection%ROWTYPE;
  next_fields JSONB;
  next_versions JSONB;
  incoming_version JSONB;
  field_version JSONB;
  existing_version JSONB;
  field_key TEXT;
  field_value JSONB;
  is_delete BOOLEAN := NEW.command LIKE '%.delete' OR NEW.command LIKE '%.permanently_delete';
  is_restore BOOLEAN := NEW.command LIKE '%.restore';
BEGIN
  SELECT s.capabilities INTO v_capabilities
    FROM public.sync_protocol_state AS s WHERE s.scope = 'global';
  IF NOT (COALESCE(v_capabilities, '[]'::jsonb) @> '["field-lww-v1"]'::jsonb) THEN
    RETURN NEW;
  END IF;

  IF (is_delete OR is_restore)
    AND COALESCE(v_capabilities, '[]'::jsonb) @> '["domain-apply-v1"]'::jsonb
    AND NOT EXISTS (
      SELECT 1 FROM public.sync_command_domain_apply_log
      WHERE operation_id = NEW.operation_id AND user_id = NEW.user_id
        AND entity_type = NEW.entity_type AND entity_id = NEW.entity_id
        AND status IN ('applied', 'idempotent-replay')
    ) THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    NEW.user_id::text || ':' || NEW.entity_type || ':' || NEW.entity_id::text,
    401201
  ));
  SELECT * INTO current_row
    FROM public.sync_command_projection
    WHERE user_id = NEW.user_id
      AND entity_type = NEW.entity_type
      AND entity_id = NEW.entity_id
    FOR UPDATE;

  next_fields := COALESCE(current_row.fields, '{}'::jsonb);
  next_versions := COALESCE(current_row.field_versions, '{}'::jsonb);
  incoming_version := jsonb_build_object(
    'physicalMs', NEW.logical_clock_physical_ms,
    'logical', NEW.logical_clock_logical,
    'deviceId', NEW.device_id,
    'operationId', NEW.operation_id
  );

  IF is_delete THEN
    IF current_row.restore_version IS NOT NULL
       AND public.sync_compare_command_version(current_row.restore_version, incoming_version) <= 0 THEN
      RETURN NEW;
    END IF;
    IF current_row.tombstone IS NULL
       OR public.sync_compare_command_version(current_row.tombstone, incoming_version) > 0 THEN
      INSERT INTO public.sync_command_projection(
        user_id, entity_type, entity_id, fields, field_versions, tombstone, updated_at
      ) VALUES (
        NEW.user_id, NEW.entity_type, NEW.entity_id, next_fields, next_versions,
        incoming_version, now()
      )
      ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET
        fields = EXCLUDED.fields,
        field_versions = EXCLUDED.field_versions,
        tombstone = EXCLUDED.tombstone,
        updated_at = EXCLUDED.updated_at;
    END IF;
    RETURN NEW;
  END IF;

  IF is_restore THEN
    IF current_row.restore_version IS NOT NULL
       AND public.sync_compare_command_version(current_row.restore_version, incoming_version) <= 0 THEN
      RETURN NEW;
    END IF;
    IF current_row.tombstone IS NOT NULL
       AND public.sync_compare_command_version(current_row.tombstone, incoming_version) <= 0 THEN
      RETURN NEW;
    END IF;

    FOR field_key, field_value IN
      SELECT key, value FROM jsonb_each(NEW.normalized_result_patch)
    LOOP
      field_version := COALESCE(
        NEW.field_versions->field_key,
        jsonb_build_object(
          'physicalMs', NEW.logical_clock_physical_ms,
          'logical', NEW.logical_clock_logical,
          'deviceId', NEW.device_id,
          'operationId', NEW.operation_id
        )
      );
      existing_version := next_versions->field_key;
      IF public.sync_compare_command_version(existing_version, field_version) > 0 THEN
        next_fields := jsonb_set(next_fields, ARRAY[field_key], field_value, true);
        next_versions := jsonb_set(next_versions, ARRAY[field_key], field_version, true);
      END IF;
    END LOOP;

    INSERT INTO public.sync_command_projection(
      user_id, entity_type, entity_id, fields, field_versions, tombstone, restore_version, updated_at
    ) VALUES (
      NEW.user_id, NEW.entity_type, NEW.entity_id, next_fields, next_versions,
      NULL, incoming_version, now()
    )
    ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET
      fields = EXCLUDED.fields,
      field_versions = EXCLUDED.field_versions,
      tombstone = NULL,
      restore_version = EXCLUDED.restore_version,
      updated_at = EXCLUDED.updated_at;
    RETURN NEW;
  END IF;

  -- Ordinary edits never cross a tombstone. Only restore may clear it.
  IF current_row.tombstone IS NOT NULL THEN
    RETURN NEW;
  END IF;

  FOR field_key, field_value IN
    SELECT key, value FROM jsonb_each(NEW.normalized_result_patch)
  LOOP
    field_version := COALESCE(
      NEW.field_versions->field_key,
      jsonb_build_object(
        'physicalMs', NEW.logical_clock_physical_ms,
        'logical', NEW.logical_clock_logical,
        'deviceId', NEW.device_id,
        'operationId', NEW.operation_id
      )
    );
    existing_version := next_versions->field_key;
    IF public.sync_compare_command_version(existing_version, field_version) > 0 THEN
      next_fields := jsonb_set(next_fields, ARRAY[field_key], field_value, true);
      next_versions := jsonb_set(next_versions, ARRAY[field_key], field_version, true);
    END IF;
  END LOOP;

  INSERT INTO public.sync_command_projection(
    user_id, entity_type, entity_id, fields, field_versions, tombstone, updated_at
  ) VALUES (
    NEW.user_id, NEW.entity_type, NEW.entity_id, next_fields, next_versions,
    NULL, now()
  )
  ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET
    fields = EXCLUDED.fields,
    field_versions = EXCLUDED.field_versions,
    tombstone = EXCLUDED.tombstone,
    updated_at = EXCLUDED.updated_at;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_apply_command_projection() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_projection() TO service_role;

COMMENT ON FUNCTION public.sync_apply_command_projection() IS
  'Projects field-LWW commands with the client tombstone policy: ordinary edits are fenced, newer deletes advance, newer restores apply their patch and clear the tombstone.';

CREATE OR REPLACE FUNCTION public.sync_guard_command_domain_tombstone()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $guard$
DECLARE
  v_tombstone JSONB;
  v_restore_version JSONB;
  v_winner JSONB;
  v_version JSONB;
  v_reason TEXT;
  v_is_retry BOOLEAN := TG_OP = 'UPDATE';
  v_is_delete BOOLEAN := NEW.command LIKE '%.delete' OR NEW.command LIKE '%.permanently_delete';
  v_is_restore BOOLEAN := NEW.command LIKE '%.restore';
  v_order INTEGER;
BEGIN
  IF NOT v_is_retry THEN
    NEW.tombstone_rejection := NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.sync_protocol_state WHERE scope = 'global'
      AND capabilities @> '["field-lww-v1", "domain-apply-v1"]'::jsonb) THEN
    RETURN NEW;
  END IF;

  -- Share the ingress and projection entity lock even before the first row.
  -- RPC retries already hold this lock before reading their command row.
  IF NOT v_is_retry THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      NEW.user_id::TEXT || ':' || NEW.entity_type || ':' || NEW.entity_id::TEXT, 401201
    ));
  END IF;

  SELECT tombstone, restore_version INTO v_tombstone, v_restore_version FROM public.sync_command_projection
    WHERE user_id = NEW.user_id AND entity_type = NEW.entity_type AND entity_id = NEW.entity_id
    FOR UPDATE;
  v_version := jsonb_build_object('physicalMs', NEW.logical_clock_physical_ms,
    'logical', NEW.logical_clock_logical, 'deviceId', NEW.device_id, 'operationId', NEW.operation_id);
  v_order := public.sync_compare_command_version(v_tombstone, v_version);

  v_winner := v_tombstone;
  IF v_restore_version IS NOT NULL
     AND public.sync_compare_command_version(v_restore_version, v_version) <= 0
     AND (v_is_retry OR v_is_delete OR v_is_restore) THEN
    v_reason := 'restore-supersedes-command';
    v_winner := v_restore_version;
  ELSIF v_tombstone IS NULL THEN
    RETURN NEW;
  ELSIF v_is_delete THEN
    -- An admitted delete may retry against its own projected tombstone.
    IF v_order < 0 OR (v_order = 0 AND NOT v_is_retry) THEN
      v_reason := 'stale-delete';
    END IF;
  ELSIF v_is_restore THEN
    IF v_order <= 0 THEN
      v_reason := 'stale-restore';
    ELSIF NEW.entity_type IN ('project', 'connection') THEN
      -- These domain upserts cannot restore a tombstoned entity through this envelope.
      v_reason := 'domain-restore-unsupported';
    ELSIF NEW.entity_type = 'task' AND EXISTS (
      SELECT 1 FROM public.task_tombstones AS tombstone
      JOIN public.projects AS project ON project.id = tombstone.project_id
      WHERE tombstone.task_id = NEW.entity_id AND project.owner_id = NEW.user_id
    ) THEN
      v_reason := 'permanent-task-tombstone';
    END IF;
  ELSE
    v_reason := 'edit-blocked-by-tombstone';
  END IF;

  IF v_reason IS NULL THEN
    RETURN NEW;
  END IF;

  NEW.tombstone_rejection := jsonb_build_object('status', 'blocked-by-tombstone',
    'reason', v_reason, 'winningVersion', v_winner, 'winningTombstone', v_tombstone,
    'latestRestoreVersion', v_restore_version, 'retryable', false);

  IF v_is_retry THEN
    UPDATE public.sync_command_domain_apply_log
      SET status = 'blocked-by-tombstone', result = NEW.tombstone_rejection
        || jsonb_build_object('previousResult', result),
        attempt_history = attempt_history || jsonb_build_array(jsonb_build_object(
          'event', 'retry-denied', 'status', 'blocked-by-tombstone', 'result', NEW.tombstone_rejection,
          'recordedAt', clock_timestamp(), 'commandDigest', NEW.command_digest
        ))
      WHERE operation_id = NEW.operation_id AND user_id = NEW.user_id
        AND status IN ('domain-apply-error', 'reconciliation-pending');
    -- Do not advance retry generation or fire the domain RPC.
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$guard$;

CREATE OR REPLACE FUNCTION public.sync_record_command_tombstone_rejection()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $record$
BEGIN
  INSERT INTO public.sync_command_domain_apply_log (
    operation_id, user_id, entity_type, entity_id, status, result, attempt_count, attempt_history
  ) VALUES (NEW.operation_id, NEW.user_id, NEW.entity_type, NEW.entity_id,
    'blocked-by-tombstone', NEW.tombstone_rejection, 1, jsonb_build_array(jsonb_build_object(
      'attempt', 1, 'status', 'blocked-by-tombstone', 'result', NEW.tombstone_rejection,
      'recordedAt', clock_timestamp(), 'commandDigest', NEW.command_digest
    )));
  RETURN NEW;
END;
$record$;

REVOKE ALL ON FUNCTION public.sync_guard_command_domain_tombstone() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_guard_command_domain_tombstone() TO service_role;
REVOKE ALL ON FUNCTION public.sync_record_command_tombstone_rejection() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_record_command_tombstone_rejection() TO service_role;

-- Keep the structural command guard ahead of this admission check.
DROP TRIGGER IF EXISTS guard_offline_task_structure_tombstone ON public.sync_command_log;
CREATE TRIGGER guard_offline_task_structure_tombstone
BEFORE INSERT OR UPDATE OF domain_retry_generation ON public.sync_command_log
FOR EACH ROW EXECUTE FUNCTION public.sync_guard_command_domain_tombstone();

DROP TRIGGER IF EXISTS trg_sync_command_tombstone_rejection ON public.sync_command_log;
CREATE TRIGGER trg_sync_command_tombstone_rejection
AFTER INSERT ON public.sync_command_log FOR EACH ROW WHEN (NEW.tombstone_rejection IS NOT NULL)
EXECUTE FUNCTION public.sync_record_command_tombstone_rejection();

DROP TRIGGER trg_sync_command_projection ON public.sync_command_log;
CREATE TRIGGER trg_sync_command_projection
AFTER INSERT ON public.sync_command_log FOR EACH ROW WHEN (
  NEW.tombstone_rejection IS NULL AND NEW.command NOT LIKE '%.delete'
    AND NEW.command NOT LIKE '%.permanently_delete' AND NEW.command NOT LIKE '%.restore'
) EXECUTE FUNCTION public.sync_apply_command_projection();

-- Lifecycle projection waits for the domain trigger, including on a retry.
DROP TRIGGER IF EXISTS zzzz_sync_command_lifecycle_projection ON public.sync_command_log;
CREATE TRIGGER zzzz_sync_command_lifecycle_projection
AFTER INSERT OR UPDATE OF domain_retry_generation ON public.sync_command_log FOR EACH ROW WHEN (
  NEW.tombstone_rejection IS NULL AND (NEW.command LIKE '%.delete'
    OR NEW.command LIKE '%.permanently_delete' OR NEW.command LIKE '%.restore')
) EXECUTE FUNCTION public.sync_apply_command_projection();

DROP TRIGGER zzz_sync_command_domain_apply ON public.sync_command_log;
CREATE TRIGGER zzz_sync_command_domain_apply
AFTER INSERT OR UPDATE OF domain_retry_generation ON public.sync_command_log
FOR EACH ROW WHEN (NEW.tombstone_rejection IS NULL)
EXECUTE FUNCTION public.sync_apply_command_domain_tables();

COMMENT ON COLUMN public.sync_command_log.tombstone_rejection IS
  'Owner/entity tombstone admission evidence assigned at ingest. Excluded from the client command identity and digest.';
COMMIT;
