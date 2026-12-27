-- Forward transaction-boundary repair for Widget Focus action receipts.
--
-- 1. Focus and task writes share one exception subtransaction. A task CAS
--    miss, task trigger exception, or Focus trigger exception rolls the whole
--    business write back before a terminal not_applied receipt is recorded.
-- 2. The terminal receipt is immutable, retained, and returned byte-for-byte
--    on same-operation replay. It is never re-applied.
-- 3. Existing UNKNOWN receipts are resolved once. Later mutable Focus/task
--    state cannot change that first resolution. The prior thirty-second
--    timestamp heuristic and all variable-state completion guesses are removed.
-- 4. Only a fully checked legacy dock-created missing-row branch may recover
--    completed; incomplete evidence remains manual reconciliation.
--
-- This is a local forward candidate. Do not apply without target-bound pre-image,
-- inverse/replay evidence, and explicit production authorization.

BEGIN;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

ALTER TABLE public.widget_focus_action_receipts
  ADD COLUMN IF NOT EXISTS task_patch_updated_at TIMESTAMPTZ;

ALTER TABLE public.widget_focus_action_receipts
  DROP CONSTRAINT IF EXISTS widget_focus_action_receipts_status_check;
ALTER TABLE public.widget_focus_action_receipts
  ADD CONSTRAINT widget_focus_action_receipts_status_check
  CHECK (status IN ('completed', 'unknown', 'not_applied'));

ALTER TABLE public.widget_focus_action_receipts
  DROP CONSTRAINT IF EXISTS widget_focus_action_receipts_failure_stage_check;
ALTER TABLE public.widget_focus_action_receipts
  ADD CONSTRAINT widget_focus_action_receipts_failure_stage_check
  CHECK (
    failure_stage IS NULL
    OR failure_stage IN (
      'focus_session_cas',
      'focus_session_exception',
      'task_precheck',
      'task_cas',
      'task_provenance',
      'task_patch_exception'
    )
  );

CREATE OR REPLACE FUNCTION public.guard_widget_focus_action_receipt_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $guard_widget_focus_action_receipt_mutation$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'unknown' THEN
    RAISE EXCEPTION 'unknown widget focus action receipts are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'not_applied' THEN
    RAISE EXCEPTION 'not_applied widget focus action receipts are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' AND OLD.status = 'unknown' THEN
    RAISE EXCEPTION 'unknown widget focus action receipts cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' AND OLD.status = 'not_applied' THEN
    RAISE EXCEPTION 'not_applied widget focus action receipts cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$guard_widget_focus_action_receipt_mutation$;

DROP TRIGGER IF EXISTS trg_widget_focus_action_receipt_immutable
  ON public.widget_focus_action_receipts;
CREATE TRIGGER trg_widget_focus_action_receipt_immutable
  BEFORE UPDATE OR DELETE ON public.widget_focus_action_receipts
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_widget_focus_action_receipt_mutation();

REVOKE ALL ON FUNCTION public.guard_widget_focus_action_receipt_mutation()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_widget_focus_action_receipt(
  p_device_id UUID,
  p_operation_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $resolve_widget_focus_action_receipt$
DECLARE
  v_receipt public.widget_focus_action_receipts%ROWTYPE;
  v_latest_resolution public.widget_focus_action_receipt_resolutions%ROWTYPE;
  v_session public.focus_sessions%ROWTYPE;
  v_task public.tasks%ROWTYPE;
  v_project_owner_id UUID;
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_original_code TEXT;
  v_failure_stage TEXT;
  v_focus_found BOOLEAN := FALSE;
  v_focus_revision_matches BOOLEAN := FALSE;
  v_focus_state_matches BOOLEAN := FALSE;
  v_focus_evidence_ok BOOLEAN := FALSE;
  v_task_found BOOLEAN := FALSE;
  v_task_owned BOOLEAN := FALSE;
  v_task_deleted BOOLEAN := FALSE;
  v_task_revision_matches BOOLEAN := FALSE;
  v_task_state_matches BOOLEAN := FALSE;
  v_task_patch_confirmed BOOLEAN := FALSE;
  v_legacy_dock_evidence_ok BOOLEAN := FALSE;
  v_legacy_dock_reason TEXT := 'legacy_dock_evidence_incomplete';
  v_classification TEXT := 'manual_reconciliation_required';
  v_reason TEXT := 'receipt_outcome_unverified';
  v_evidence JSONB;
  v_evidence_digest TEXT;
  v_receipt_digest TEXT;
  v_resolution_version INTEGER := 1;
  v_resolved_at TIMESTAMPTZ := v_now;
  v_response JSONB;
  v_entry JSONB;
  v_entry_count INTEGER := 0;
  v_duplicate_source_count INTEGER := 0;
  v_saved_at TIMESTAMPTZ;
  v_wait_end_at TIMESTAMPTZ;
BEGIN
  IF p_device_id IS NULL OR p_operation_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_OPERATION_IDENTITY',
      'error', 'deviceId and operationId are required to resolve a receipt'
    );
  END IF;

  SELECT receipts.*
  INTO v_receipt
  FROM public.widget_focus_action_receipts AS receipts
  WHERE receipts.device_id = p_device_id
    AND receipts.operation_id = p_operation_id
  FOR UPDATE OF receipts;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 425, 'code', 'RECEIPT_NOT_FOUND',
      'error', 'No durable result exists for this operation'
    );
  END IF;
  IF v_receipt.status IN ('completed', 'not_applied') THEN
    RETURN v_receipt.canonical_response;
  END IF;

  -- The first resolution is terminal for API replay. Do not recompute it from
  -- mutable Focus/task state on later calls.
  SELECT resolutions.*
  INTO v_latest_resolution
  FROM public.widget_focus_action_receipt_resolutions AS resolutions
  WHERE resolutions.device_id = p_device_id
    AND resolutions.operation_id = p_operation_id
  ORDER BY resolutions.resolution_version DESC
  LIMIT 1;
  IF FOUND THEN
    RETURN v_latest_resolution.resolved_response;
  END IF;

  v_original_code := COALESCE(v_receipt.canonical_response->>'code', '');
  v_failure_stage := COALESCE(
    v_receipt.failure_stage,
    CASE
      WHEN v_original_code = 'FOCUS_SESSION_CHANGED' THEN 'focus_session_cas'
      WHEN v_original_code = 'TASK_PATCH_OUTCOME_UNKNOWN' THEN 'legacy_task_patch_unknown'
      ELSE 'legacy_unknown'
    END
  );

  SELECT sessions.*
  INTO v_session
  FROM public.focus_sessions AS sessions
  WHERE sessions.id = v_receipt.focus_session_id
    AND sessions.user_id = v_receipt.user_id
  FOR SHARE OF sessions;
  v_focus_found := FOUND;

  IF v_focus_found THEN
    v_focus_revision_matches := v_receipt.focus_updated_at IS NOT NULL
      AND v_session.updated_at = v_receipt.focus_updated_at;
    v_focus_state_matches := v_receipt.next_session_state IS NOT NULL
      AND v_session.session_state = v_receipt.next_session_state;
    v_focus_evidence_ok := v_focus_revision_matches AND v_focus_state_matches;
  END IF;

  IF v_receipt.task_patch_id IS NULL AND v_receipt.task_patch_kind IS NULL THEN
    v_task_patch_confirmed := TRUE;
  ELSIF v_receipt.task_patch_id IS NOT NULL AND v_receipt.task_patch_kind IS NOT NULL THEN
    SELECT tasks.*
    INTO v_task
    FROM public.tasks AS tasks
    WHERE tasks.id = v_receipt.task_patch_id
    FOR SHARE OF tasks;
    v_task_found := FOUND;

    IF v_task_found THEN
      SELECT projects.owner_id
      INTO v_project_owner_id
      FROM public.projects AS projects
      WHERE projects.id = v_task.project_id;
      v_task_owned := COALESCE(v_project_owner_id = v_receipt.user_id, FALSE);
      v_task_deleted := v_task.deleted_at IS NOT NULL;
      v_task_revision_matches := v_receipt.task_patch_updated_at IS NOT NULL
        AND v_task.updated_at = v_receipt.task_patch_updated_at;

      IF v_receipt.task_patch_kind = 'complete' THEN
        v_task_state_matches := v_task.status = 'completed'
          AND v_task.wait_minutes IS NULL;
      ELSIF v_receipt.task_patch_kind = 'wait' THEN
        v_task_state_matches := v_task.wait_minutes
          IS NOT DISTINCT FROM v_receipt.task_patch_wait_minutes;
      END IF;

      v_task_patch_confirmed := v_task_owned
        AND NOT v_task_deleted
        AND v_receipt.task_patch_base_updated_at IS NOT NULL
        AND v_task_revision_matches
        AND v_task_state_matches;
    END IF;
  END IF;

  -- Narrow legacy recovery for the previously deployed dock-created path. It
  -- requires the exact old missing-row branch plus the complete canonical Focus
  -- postimage, source identity, wait/completion evidence, savedAt identity, and
  -- proof that no tasks row exists. Any missing field remains manual.
  IF v_original_code = 'TASK_PATCH_OUTCOME_UNKNOWN'
    AND v_failure_stage IS DISTINCT FROM 'focus_session_cas'
    AND v_receipt.task_patch_base_updated_at IS NULL
    AND v_receipt.task_patch_id IS NOT NULL
    AND v_receipt.task_patch_id = v_receipt.task_id
    AND v_receipt.task_patch_kind IS NOT NULL
    AND v_receipt.focus_session_id IS NOT NULL
    AND v_receipt.action IN ('complete-front', 'wait-front')
    AND v_receipt.canonical_response->'ok' IS NOT DISTINCT FROM 'false'::JSONB
    AND v_receipt.canonical_response->'status' IS NOT DISTINCT FROM '503'::JSONB
    AND v_receipt.canonical_response->>'operationId' = p_operation_id::TEXT
    AND v_receipt.canonical_response->>'error' =
      'Focus action committed but task owner/base lookup was not confirmed'
    AND v_focus_found
    AND v_session.ended_at IS NULL
    AND pg_catalog.jsonb_typeof(v_session.session_state) = 'object'
    AND pg_catalog.jsonb_typeof(v_session.session_state->'entries') = 'array'
    AND pg_catalog.jsonb_typeof(v_session.session_state->'session') = 'object'
    AND v_session.session_state ? 'savedAt'
    AND pg_catalog.jsonb_typeof(v_session.session_state->'savedAt') = 'string'
    AND v_session.session_state->>'savedAt' ~
      '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
    AND pg_catalog.jsonb_typeof(v_session.session_state->'session'->'mainTaskId')
      IN ('string', 'null')
    AND pg_catalog.jsonb_typeof(v_session.session_state->'session'->'comboSelectIds') = 'array'
    AND pg_catalog.jsonb_typeof(v_session.session_state->'session'->'backupIds') = 'array'
    AND NOT EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_array_elements(v_session.session_state->'entries') AS entry
      WHERE pg_catalog.jsonb_typeof(entry) IS DISTINCT FROM 'object'
    )
    AND NOT EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_array_elements(v_session.session_state->'session'->'comboSelectIds') AS item
      WHERE pg_catalog.jsonb_typeof(item) IS DISTINCT FROM 'string'
    )
    AND NOT EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_array_elements(v_session.session_state->'session'->'backupIds') AS item
      WHERE pg_catalog.jsonb_typeof(item) IS DISTINCT FROM 'string'
    )
    AND NOT v_task_found
  THEN
    v_saved_at := (v_session.session_state->>'savedAt')::TIMESTAMPTZ;

    IF v_saved_at = v_receipt.created_at THEN
      SELECT count(*)::INTEGER
      INTO v_entry_count
      FROM pg_catalog.jsonb_array_elements(v_session.session_state->'entries') AS entry
      WHERE entry->>'taskId' = v_receipt.task_patch_id::TEXT;

      SELECT count(*)::INTEGER
      INTO v_duplicate_source_count
      FROM (
        SELECT pg_catalog.lower(entry->>'sourceBlackBoxEntryId') AS source_id
        FROM pg_catalog.jsonb_array_elements(v_session.session_state->'entries') AS entry
        WHERE entry->>'sourceBlackBoxEntryId' IS NOT NULL
        GROUP BY 1
        HAVING pg_catalog.count(*) > 1
      ) AS duplicate_source;

      IF v_entry_count = 1 AND v_duplicate_source_count = 0 THEN
        SELECT entry
        INTO v_entry
        FROM pg_catalog.jsonb_array_elements(v_session.session_state->'entries') AS entry
        WHERE entry->>'taskId' = v_receipt.task_patch_id::TEXT;

        IF pg_catalog.jsonb_typeof(v_entry) = 'object'
          AND v_entry->>'sourceKind' = 'dock-created'
          AND v_entry ? 'sourceProjectId'
          AND v_entry->'sourceProjectId' IS NOT DISTINCT FROM 'null'::JSONB
          AND v_entry ? 'sourceBlackBoxEntryId'
          AND pg_catalog.jsonb_typeof(v_entry->'sourceBlackBoxEntryId') = 'string'
          AND v_entry->>'sourceBlackBoxEntryId' ~*
            '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        THEN
          IF v_receipt.action = 'complete-front'
            AND v_receipt.task_patch_kind = 'complete'
            AND v_receipt.task_patch_wait_minutes IS NULL
            AND v_entry->>'status' = 'completed'
            AND v_entry->'isMain' IS NOT DISTINCT FROM 'false'::JSONB
            AND v_entry ? 'waitMinutes'
            AND v_entry->'waitMinutes' IS NOT DISTINCT FROM 'null'::JSONB
            AND v_entry ? 'waitStartedAt'
            AND v_entry->'waitStartedAt' IS NOT DISTINCT FROM 'null'::JSONB
            AND v_entry ? 'waitEndAt'
            AND v_entry->'waitEndAt' IS NOT DISTINCT FROM 'null'::JSONB
          THEN
            v_legacy_dock_evidence_ok := TRUE;
            v_legacy_dock_reason := 'legacy_dock_completion_postimage_confirmed';
          ELSIF v_receipt.action = 'wait-front'
            AND v_receipt.task_patch_kind = 'wait'
            AND v_receipt.task_patch_wait_minutes > 0
            AND v_entry->>'status' = 'suspended_waiting'
            AND pg_catalog.jsonb_typeof(v_entry->'waitMinutes') = 'number'
            AND pg_catalog.jsonb_typeof(v_entry->'waitStartedAt') = 'string'
            AND v_entry->>'waitStartedAt' ~
              '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
            AND pg_catalog.jsonb_typeof(v_entry->'waitEndAt') = 'string'
            AND v_entry->>'waitEndAt' ~
              '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
          THEN
            IF (v_entry->>'waitMinutes')::NUMERIC
                = v_receipt.task_patch_wait_minutes::NUMERIC
              AND (v_entry->>'waitStartedAt')::TIMESTAMPTZ = v_receipt.created_at
              AND (v_entry->>'waitEndAt')::TIMESTAMPTZ =
                v_receipt.created_at + pg_catalog.make_interval(
                  mins => v_receipt.task_patch_wait_minutes
                )
            THEN
              v_wait_end_at := (v_entry->>'waitEndAt')::TIMESTAMPTZ;
              v_legacy_dock_evidence_ok := TRUE;
              v_legacy_dock_reason := 'legacy_dock_wait_postimage_confirmed';
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  IF v_failure_stage = 'focus_session_cas' THEN
    v_classification := 'not_applied';
    v_reason := 'focus_session_cas';
  ELSIF v_focus_evidence_ok AND v_task_patch_confirmed THEN
    v_classification := 'completed';
    v_reason := 'exact_receipt_postimage_and_revision_confirmed';
  ELSIF v_legacy_dock_evidence_ok THEN
    v_classification := 'completed';
    v_reason := v_legacy_dock_reason;
  ELSE
    v_classification := 'manual_reconciliation_required';
    IF NOT v_focus_found THEN
      v_reason := 'focus_session_missing';
    ELSIF v_receipt.focus_updated_at IS NULL OR v_receipt.next_session_state IS NULL THEN
      v_reason := 'legacy_revision_unavailable';
    ELSIF NOT v_focus_revision_matches THEN
      v_reason := 'focus_revision_changed';
    ELSIF NOT v_focus_state_matches THEN
      v_reason := 'focus_postimage_changed';
    ELSIF v_receipt.task_patch_id IS NOT NULL AND NOT v_task_found THEN
      v_reason := 'task_missing';
    ELSIF v_receipt.task_patch_id IS NOT NULL AND NOT v_task_owned THEN
      v_reason := 'task_owner_unverified';
    ELSIF v_receipt.task_patch_id IS NOT NULL AND v_task_deleted THEN
      v_reason := 'task_deleted';
    ELSIF v_receipt.task_patch_id IS NOT NULL AND v_receipt.task_patch_updated_at IS NULL THEN
      v_reason := 'task_revision_unavailable';
    ELSIF v_receipt.task_patch_id IS NOT NULL AND NOT v_task_revision_matches THEN
      v_reason := 'task_revision_changed';
    ELSIF v_receipt.task_patch_id IS NOT NULL AND NOT v_task_state_matches THEN
      v_reason := 'task_patch_state_unverified';
    ELSE
      v_reason := v_legacy_dock_reason;
    END IF;
  END IF;

  v_receipt_digest := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(pg_catalog.to_jsonb(v_receipt)::TEXT, 'UTF8'),
      'sha256'
    ),
    'hex'
  );
  v_evidence := pg_catalog.jsonb_build_object(
    'receiptStatus', v_receipt.status,
    'originalReceiptSha256', v_receipt_digest,
    'failureStage', v_failure_stage,
    'originalCode', v_original_code,
    'receiptCreatedAt', v_receipt.created_at,
    'receiptExpiresAt', v_receipt.expires_at,
    'expired', v_receipt.expires_at <= v_now,
    'legacyTimestampHeuristicUsed', FALSE,
    'focusSession', pg_catalog.jsonb_build_object(
      'found', v_focus_found,
      'ended', CASE WHEN v_focus_found THEN v_session.ended_at IS NOT NULL ELSE NULL END,
      'recordedPostimage', v_receipt.next_session_state IS NOT NULL,
      'recordedRevision', v_receipt.focus_updated_at,
      'revisionMatchesReceipt', v_focus_revision_matches,
      'stateMatchesRecordedPostimage', v_focus_state_matches
    ),
    'taskPatch', pg_catalog.jsonb_build_object(
      'requested', v_receipt.task_patch_id IS NOT NULL,
      'recordedBase', v_receipt.task_patch_base_updated_at,
      'recordedRevision', v_receipt.task_patch_updated_at,
      'found', v_task_found,
      'owned', v_task_owned,
      'deleted', v_task_deleted,
      'revisionMatchesReceipt', v_task_revision_matches,
      'stateMatchesRequestedPostimage', v_task_state_matches,
      'confirmed', v_task_patch_confirmed
    ),
    'legacyDockEvidence', pg_catalog.jsonb_build_object(
      'confirmed', v_legacy_dock_evidence_ok,
      'reason', v_legacy_dock_reason,
      'matchingEntryCount', v_entry_count,
      'duplicateSourceIdCount', v_duplicate_source_count,
      'recordedSavedAt', v_saved_at,
      'waitEndAt', v_wait_end_at
    )
  );
  v_evidence_digest := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(v_evidence::TEXT, 'UTF8'),
      'sha256'
    ),
    'hex'
  );

  IF v_classification = 'completed' THEN
    IF v_receipt.action_result IS NOT NULL THEN
      v_response := pg_catalog.jsonb_build_object(
        'ok', TRUE,
        'action', v_receipt.action,
        'taskId', COALESCE(
          v_receipt.action_result->'taskId',
          pg_catalog.to_jsonb(COALESCE(v_receipt.task_patch_id, v_receipt.task_id))
        ),
        'mainTaskId', COALESCE(v_receipt.action_result->'mainTaskId', 'null'::JSONB),
        'comboSelectIds', COALESCE(v_receipt.action_result->'comboSelectIds', '[]'::JSONB),
        'backupIds', COALESCE(v_receipt.action_result->'backupIds', '[]'::JSONB),
        'updatedAt', COALESCE(
          v_receipt.focus_updated_at,
          CASE WHEN v_focus_found THEN v_session.updated_at ELSE NULL END,
          v_receipt.created_at
        )
      );
      IF pg_catalog.jsonb_typeof(v_receipt.action_result->'waitEndAt') = 'string' THEN
        v_response := v_response
          || pg_catalog.jsonb_build_object('waitEndAt', v_receipt.action_result->'waitEndAt');
      END IF;
    ELSE
      v_response := pg_catalog.jsonb_build_object(
        'ok', TRUE,
        'action', v_receipt.action,
        'taskId', pg_catalog.to_jsonb(
          COALESCE(v_receipt.task_patch_id, v_receipt.task_id)
        ),
        'mainTaskId', COALESCE(
          v_session.session_state #> '{session,mainTaskId}',
          'null'::JSONB
        ),
        'comboSelectIds', COALESCE(
          v_session.session_state #> '{session,comboSelectIds}',
          '[]'::JSONB
        ),
        'backupIds', COALESCE(
          v_session.session_state #> '{session,backupIds}',
          '[]'::JSONB
        ),
        'updatedAt', COALESCE(
          v_receipt.focus_updated_at,
          CASE WHEN v_focus_found THEN v_session.updated_at ELSE NULL END,
          v_receipt.created_at
        )
      );
    END IF;
    IF v_wait_end_at IS NOT NULL THEN
      v_response := v_response || pg_catalog.jsonb_build_object('waitEndAt', v_wait_end_at);
    END IF;
    v_response := v_response || pg_catalog.jsonb_build_object(
      'resolution', 'completed',
      'resolutionVersion', v_resolution_version,
      'resolvedAt', v_resolved_at
    );
  ELSE
    v_response := pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 409,
      'code', CASE
        WHEN v_classification = 'not_applied' THEN 'WIDGET_FOCUS_ACTION_NOT_APPLIED'
        ELSE 'WIDGET_FOCUS_ACTION_MANUAL_RECONCILIATION_REQUIRED'
      END,
      'operationId', p_operation_id,
      'resolution', v_classification,
      'resolutionVersion', v_resolution_version,
      'resolvedAt', v_resolved_at,
      'reason', v_reason,
      'originalStatus', COALESCE(v_receipt.canonical_response->'status', '503'::JSONB),
      'expired', v_receipt.expires_at <= v_now,
      'error', CASE
        WHEN v_classification = 'not_applied'
          THEN 'The focus action was not applied; retry with a new operationId'
        ELSE 'The focus action outcome requires manual reconciliation'
      END
    );
  END IF;

  INSERT INTO public.widget_focus_action_receipt_resolutions (
    device_id,
    operation_id,
    resolution_version,
    classification,
    reason,
    evidence,
    evidence_digest,
    resolved_response,
    resolved_at,
    resolver_version
  ) VALUES (
    p_device_id,
    p_operation_id,
    v_resolution_version,
    v_classification,
    v_reason,
    v_evidence,
    v_evidence_digest,
    v_response,
    v_resolved_at,
    2
  );

  RETURN v_response;
END;
$resolve_widget_focus_action_receipt$;

REVOKE ALL ON FUNCTION public.resolve_widget_focus_action_receipt(UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.apply_widget_focus_action(
  p_user_id UUID,
  p_device_id UUID,
  p_binding_generation INTEGER,
  p_operation_id UUID,
  p_action TEXT,
  p_task_id UUID,
  p_wait_minutes INTEGER,
  p_apply BOOLEAN,
  p_focus_session_id UUID,
  p_expected_updated_at TIMESTAMPTZ,
  p_next_session_state JSONB,
  p_action_result JSONB,
  p_action_now TIMESTAMPTZ,
  p_task_patch_id UUID,
  p_task_patch_kind TEXT,
  p_task_patch_wait_minutes INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $widget_focus_action$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_device public.widget_devices%ROWTYPE;
  v_receipt public.widget_focus_action_receipts%ROWTYPE;
  v_original_session public.focus_sessions%ROWTYPE;
  v_provenance_entry JSONB;
  v_payload_digest TEXT;
  v_action_target_text TEXT;
  v_action_target_task_id UUID;
  v_source_kind TEXT;
  v_source_project_id_text TEXT;
  v_source_project_id UUID;
  v_provenance_match_count INTEGER := 0;
  v_task_project_id UUID;
  v_task_base_updated_at TIMESTAMPTZ;
  v_task_deleted_at TIMESTAMPTZ;
  v_task_owner_id UUID;
  v_focus_updated_at TIMESTAMPTZ;
  v_task_updated_at TIMESTAMPTZ;
  v_response JSONB;
  v_write_stage TEXT := 'focus_session';
  v_failure_stage TEXT;
  v_rejection_code TEXT;
  v_rejection_error TEXT;
  v_sqlstate TEXT;
  v_error_message TEXT;
BEGIN
  IF p_user_id IS NULL OR p_device_id IS NULL OR p_operation_id IS NULL
    OR p_binding_generation IS NULL OR p_binding_generation < 1
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_OPERATION_IDENTITY',
      'error', 'userId, deviceId, operationId, and binding generation are required'
    );
  END IF;

  IF p_action NOT IN ('promote-secondary', 'complete-front', 'wait-front') THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_ACTION',
      'error', 'action is not supported'
    );
  END IF;
  IF p_action = 'promote-secondary' AND p_task_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_TASK_ID', 'error', 'taskId is required'
    );
  END IF;
  IF p_action = 'wait-front' AND (p_wait_minutes IS NULL OR p_wait_minutes <= 0) THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_WAIT_MINUTES',
      'error', 'waitMinutes must be a positive number'
    );
  END IF;
  IF p_action <> 'wait-front' AND p_wait_minutes IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_ACTION_PAYLOAD',
      'error', 'waitMinutes is only valid for wait-front'
    );
  END IF;

  v_payload_digest := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(
        pg_catalog.jsonb_build_object(
          'action', p_action,
          'taskId', p_task_id,
          'waitMinutes', p_wait_minutes
        )::TEXT,
        'UTF8'
      ),
      'sha256'
    ),
    'hex'
  );

  SELECT devices.*
  INTO v_device
  FROM public.widget_devices AS devices
  WHERE devices.id = p_device_id
  FOR UPDATE OF devices;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 401, 'code', 'TOKEN_INVALID',
      'error', 'Widget device does not exist'
    );
  END IF;
  IF v_device.user_id IS DISTINCT FROM p_user_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 401, 'code', 'BINDING_MISMATCH',
      'error', 'Widget device belongs to another user'
    );
  END IF;
  IF v_device.revoked_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 401, 'code', 'DEVICE_REVOKED',
      'error', 'Widget binding has been revoked'
    );
  END IF;
  IF v_device.expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 401, 'code', 'TOKEN_EXPIRED',
      'error', 'Widget token has expired'
    );
  END IF;
  IF v_device.binding_generation IS DISTINCT FROM p_binding_generation THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'BINDING_GENERATION_MISMATCH',
      'error', 'Widget action originated from a stale binding generation'
    );
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_operation_id::TEXT, 0)
  );
  SELECT receipts.*
  INTO v_receipt
  FROM public.widget_focus_action_receipts AS receipts
  WHERE receipts.operation_id = p_operation_id
  FOR UPDATE OF receipts;

  IF FOUND THEN
    IF v_receipt.status = 'completed' AND v_receipt.expires_at <= v_now THEN
      DELETE FROM public.widget_focus_action_receipts AS receipts
      WHERE receipts.operation_id = p_operation_id
        AND receipts.status = 'completed'
        AND receipts.expires_at <= v_now;
    ELSE
      IF v_receipt.device_id IS DISTINCT FROM p_device_id
        OR v_receipt.user_id IS DISTINCT FROM p_user_id
        OR v_receipt.binding_generation IS DISTINCT FROM p_binding_generation
        OR v_receipt.action IS DISTINCT FROM p_action
        OR v_receipt.task_id IS DISTINCT FROM p_task_id
        OR v_receipt.wait_minutes IS DISTINCT FROM p_wait_minutes
        OR v_receipt.payload_digest IS DISTINCT FROM v_payload_digest
      THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', FALSE, 'status', 409, 'code', 'OPERATION_ID_CONFLICT',
          'error', 'operationId is already bound to a different Widget focus action'
        );
      END IF;

      IF v_receipt.status = 'unknown' THEN
        RETURN public.resolve_widget_focus_action_receipt(p_device_id, p_operation_id);
      END IF;
      RETURN v_receipt.canonical_response;
    END IF;
  END IF;

  IF NOT p_apply THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 425, 'code', 'RECEIPT_NOT_FOUND',
      'error', 'No durable result exists; load current focus state and submit the mutation'
    );
  END IF;
  IF p_focus_session_id IS NULL OR p_expected_updated_at IS NULL
    OR p_action_now IS NULL OR p_action_result IS NULL
    OR pg_catalog.jsonb_typeof(p_action_result) IS DISTINCT FROM 'object'
    OR pg_catalog.jsonb_typeof(p_action_result->'comboSelectIds') IS DISTINCT FROM 'array'
    OR pg_catalog.jsonb_typeof(p_action_result->'backupIds') IS DISTINCT FROM 'array'
    OR p_action_result->>'action' IS DISTINCT FROM p_action
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_ACTION_RESULT',
      'error', 'Focus action result is incomplete'
    );
  END IF;
  IF p_task_patch_kind IS NOT NULL
    AND (p_task_patch_kind NOT IN ('complete', 'wait') OR p_task_patch_id IS NULL)
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_TASK_PATCH',
      'error', 'Task patch identity is invalid'
    );
  END IF;
  IF p_task_patch_kind = 'wait'
    AND (p_task_patch_wait_minutes IS NULL OR p_task_patch_wait_minutes <= 0)
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_TASK_PATCH',
      'error', 'Wait task patch is invalid'
    );
  END IF;
  IF p_task_patch_kind = 'complete' AND p_task_patch_wait_minutes IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_TASK_PATCH',
      'error', 'Complete task patch cannot carry wait minutes'
    );
  END IF;
  IF p_task_patch_kind IS NULL AND p_task_patch_wait_minutes IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_TASK_PATCH',
      'error', 'Task patch wait minutes require a task patch kind'
    );
  END IF;
  IF p_action = 'promote-secondary'
    AND (p_task_patch_id IS NOT NULL
      OR p_task_patch_kind IS NOT NULL
      OR p_task_patch_wait_minutes IS NOT NULL)
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_TASK_PATCH',
      'error', 'promote-secondary cannot carry a task patch'
    );
  END IF;

  v_write_stage := 'focus_session';
  BEGIN
    SELECT sessions.*
    INTO v_original_session
    FROM public.focus_sessions AS sessions
    WHERE sessions.id = p_focus_session_id
      AND sessions.user_id = p_user_id
    FOR UPDATE OF sessions;

    IF NOT FOUND THEN
      v_failure_stage := 'focus_session_cas';
      v_rejection_code := 'WIDGET_FOCUS_ACTION_NOT_APPLIED';
      v_rejection_error := 'Focus session changed; no business write was applied';
      RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
    END IF;
    IF v_original_session.updated_at IS DISTINCT FROM p_expected_updated_at
      OR v_original_session.ended_at IS NOT NULL
    THEN
      v_failure_stage := 'focus_session_cas';
      v_rejection_code := 'WIDGET_FOCUS_ACTION_NOT_APPLIED';
      v_rejection_error := 'Focus session changed; no business write was applied';
      RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
    END IF;

    IF p_action IN ('complete-front', 'wait-front') THEN
      v_action_target_text := NULLIF(
        pg_catalog.btrim(p_action_result->>'taskId'),
        ''
      );
      IF v_action_target_text IS NULL THEN
        v_action_target_text := COALESCE(
          p_task_patch_id::TEXT,
          p_task_id::TEXT
        );
      END IF;

      IF v_action_target_text IS NULL
        OR v_action_target_text !~*
          '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN
        v_failure_stage := 'task_provenance';
        v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
        v_rejection_error := 'Action target task id is not a valid UUID';
        RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
      END IF;
      v_action_target_task_id := v_action_target_text::UUID;

      IF (p_task_id IS NOT NULL AND p_task_id IS DISTINCT FROM v_action_target_task_id)
        OR (p_task_patch_id IS NOT NULL
          AND p_task_patch_id IS DISTINCT FROM v_action_target_task_id)
      THEN
        v_failure_stage := 'task_provenance';
        v_rejection_code := 'TASK_PATCH_PROVENANCE_MISMATCH';
        v_rejection_error := 'Task patch, request, and action result identities disagree';
        RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
      END IF;

      IF pg_catalog.jsonb_typeof(v_original_session.session_state) IS DISTINCT FROM 'object'
        OR pg_catalog.jsonb_typeof(v_original_session.session_state->'entries') IS DISTINCT FROM 'array'
      THEN
        v_failure_stage := 'task_provenance';
        v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
        v_rejection_error := 'Original focus session lacks a verifiable entries array';
        RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
      END IF;

      SELECT count(*)::INTEGER
      INTO v_provenance_match_count
      FROM pg_catalog.jsonb_array_elements(
        v_original_session.session_state->'entries'
      ) AS entry
      WHERE pg_catalog.lower(pg_catalog.btrim(entry->>'taskId'))
        = v_action_target_task_id::TEXT;

      IF v_provenance_match_count <> 1 THEN
        v_failure_stage := 'task_provenance';
        v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
        v_rejection_error := 'Original focus session must contain exactly one target task entry';
        RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
      END IF;

      SELECT entry
      INTO v_provenance_entry
      FROM pg_catalog.jsonb_array_elements(
        v_original_session.session_state->'entries'
      ) AS entry
      WHERE pg_catalog.lower(pg_catalog.btrim(entry->>'taskId'))
        = v_action_target_task_id::TEXT;

      IF pg_catalog.jsonb_typeof(v_provenance_entry) IS DISTINCT FROM 'object' THEN
        v_failure_stage := 'task_provenance';
        v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
        v_rejection_error := 'Target task provenance entry is not an object';
        RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
      END IF;
      v_source_kind := v_provenance_entry->>'sourceKind';

      IF v_source_kind = 'project-task' THEN
        IF p_task_patch_id IS DISTINCT FROM v_action_target_task_id
          OR p_task_patch_kind IS DISTINCT FROM (CASE
            WHEN p_action = 'complete-front' THEN 'complete'
            WHEN p_action = 'wait-front' THEN 'wait'
            ELSE NULL
          END)
        THEN
          v_failure_stage := 'task_provenance';
          v_rejection_code := 'TASK_PATCH_PROVENANCE_MISMATCH';
          v_rejection_error := 'project-task provenance requires an exact task patch';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;

        IF NOT (v_provenance_entry ? 'sourceProjectId')
          OR pg_catalog.jsonb_typeof(v_provenance_entry->'sourceProjectId') IS DISTINCT FROM 'string'
        THEN
          v_failure_stage := 'task_provenance';
          v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
          v_rejection_error := 'project-task entry requires an explicit sourceProjectId';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
        v_source_project_id_text := pg_catalog.btrim(
          v_provenance_entry->>'sourceProjectId'
        );
        IF v_source_project_id_text !~*
          '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        THEN
          v_failure_stage := 'task_provenance';
          v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
          v_rejection_error := 'sourceProjectId is not a valid UUID';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
        v_source_project_id := v_source_project_id_text::UUID;

        SELECT task.project_id,
               task.updated_at,
               task.deleted_at,
               project.owner_id
        INTO v_task_project_id,
             v_task_base_updated_at,
             v_task_deleted_at,
             v_task_owner_id
        FROM public.tasks AS task
        LEFT JOIN public.projects AS project ON project.id = task.project_id
        WHERE task.id = v_action_target_task_id;

        IF NOT FOUND THEN
          v_failure_stage := 'task_precheck';
          v_rejection_code := 'TASK_PATCH_NOT_APPLICABLE';
          v_rejection_error := 'Task patch target is missing, deleted, or not owned by this user';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
        IF v_task_project_id IS DISTINCT FROM v_source_project_id THEN
          v_failure_stage := 'task_provenance';
          v_rejection_code := 'TASK_PATCH_PROVENANCE_MISMATCH';
          v_rejection_error := 'Task project does not match the captured sourceProjectId';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
        IF v_task_deleted_at IS NOT NULL
          OR v_task_owner_id IS DISTINCT FROM p_user_id
          OR v_task_base_updated_at IS NULL
        THEN
          v_failure_stage := 'task_precheck';
          v_rejection_code := 'TASK_PATCH_NOT_APPLICABLE';
          v_rejection_error := 'Task patch target is missing, deleted, or not owned by this user';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
      ELSIF v_source_kind = 'dock-created' THEN
        IF p_task_patch_id IS NOT NULL OR p_task_patch_kind IS NOT NULL THEN
          v_failure_stage := 'task_provenance';
          v_rejection_code := 'TASK_PATCH_PROVENANCE_MISMATCH';
          v_rejection_error := 'dock-created source must not carry a tasks patch';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
        IF NOT (v_provenance_entry ? 'sourceProjectId')
          OR v_provenance_entry->'sourceProjectId' IS DISTINCT FROM 'null'::JSONB
        THEN
          v_failure_stage := 'task_provenance';
          v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
          v_rejection_error := 'dock-created entry requires an explicit null sourceProjectId';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
      ELSE
        v_failure_stage := 'task_provenance';
        v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
        v_rejection_error := 'Target task sourceKind must be project-task or dock-created';
        RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    UPDATE public.focus_sessions AS focus
    SET session_state = p_next_session_state,
        updated_at = p_action_now
    WHERE focus.id = p_focus_session_id
      AND focus.user_id = p_user_id
      AND focus.updated_at = p_expected_updated_at
      AND focus.ended_at IS NULL
    RETURNING focus.updated_at INTO v_focus_updated_at;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'WIDGET_FOCUS_SESSION_CAS_LOST'
        USING ERRCODE = 'P0001';
    END IF;

    IF p_task_patch_id IS NOT NULL AND p_task_patch_kind IS NOT NULL THEN
      v_write_stage := 'task_patch';
      IF p_task_patch_kind = 'complete' THEN
        UPDATE public.tasks AS task
        SET status = 'completed',
            wait_minutes = NULL,
            updated_at = p_action_now
        FROM public.projects AS project
        WHERE task.id = p_task_patch_id
          AND task.project_id = v_task_project_id
          AND project.id = task.project_id
          AND project.owner_id = p_user_id
          AND task.updated_at = v_task_base_updated_at
          AND task.deleted_at IS NULL
        RETURNING task.updated_at INTO v_task_updated_at;
      ELSE
        UPDATE public.tasks AS task
        SET wait_minutes = p_task_patch_wait_minutes,
            updated_at = p_action_now
        FROM public.projects AS project
        WHERE task.id = p_task_patch_id
          AND task.project_id = v_task_project_id
          AND project.id = task.project_id
          AND project.owner_id = p_user_id
          AND task.updated_at = v_task_base_updated_at
          AND task.deleted_at IS NULL
        RETURNING task.updated_at INTO v_task_updated_at;
      END IF;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'WIDGET_FOCUS_TASK_CAS_LOST'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS
      v_sqlstate = RETURNED_SQLSTATE,
      v_error_message = MESSAGE_TEXT;

    IF v_sqlstate IN ('40001', '40P01', '55P03', '57014') THEN
      RAISE;
    END IF;

    IF v_error_message = 'WIDGET_FOCUS_PROVENANCE_REJECTED' THEN
      NULL;
    ELSIF v_error_message = 'WIDGET_FOCUS_SESSION_CAS_LOST' THEN
      v_failure_stage := 'focus_session_cas';
      v_rejection_code := 'WIDGET_FOCUS_ACTION_NOT_APPLIED';
      v_rejection_error := 'Focus session changed; no business write was applied';
    ELSIF v_error_message = 'WIDGET_FOCUS_TASK_CAS_LOST' THEN
      v_failure_stage := 'task_cas';
      v_rejection_code := 'WIDGET_FOCUS_ACTION_NOT_APPLIED';
      v_rejection_error := 'Task changed before its patch; the focus action was rolled back';
    ELSIF v_write_stage = 'task_patch' THEN
      v_failure_stage := 'task_patch_exception';
      v_rejection_code := 'WIDGET_FOCUS_ACTION_NOT_APPLIED';
      v_rejection_error := 'Task patch failed; the focus action was rolled back';
    ELSE
      v_failure_stage := 'focus_session_exception';
      v_rejection_code := 'WIDGET_FOCUS_ACTION_NOT_APPLIED';
      v_rejection_error := 'Focus session write failed; no business write was applied';
    END IF;

    v_response := pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 409,
      'code', v_rejection_code,
      'resolution', 'not_applied',
      'operationId', p_operation_id,
      'failureStage', v_failure_stage,
      'reason', v_failure_stage,
      'error', v_rejection_error
    );
    INSERT INTO public.widget_focus_action_receipts (
      device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
      payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
      task_patch_wait_minutes, task_patch_base_updated_at, task_patch_updated_at,
      canonical_response, created_at, expires_at, next_session_state, action_result,
      failure_stage, focus_updated_at
    ) VALUES (
      p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id,
      p_wait_minutes, v_payload_digest, p_focus_session_id, p_task_patch_id,
      p_task_patch_kind, 'not_applied', p_task_patch_wait_minutes,
      v_task_base_updated_at, NULL, v_response, p_action_now,
      p_action_now + INTERVAL '30 days', p_next_session_state, p_action_result,
      v_failure_stage, NULL
    );
    RETURN v_response;
  END;

  v_response := pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'action', p_action,
    'taskId', p_action_result->'taskId',
    'mainTaskId', p_action_result->'mainTaskId',
    'comboSelectIds', p_action_result->'comboSelectIds',
    'backupIds', p_action_result->'backupIds',
    'updatedAt', v_focus_updated_at
  );
  IF pg_catalog.jsonb_typeof(p_action_result->'waitEndAt') = 'string' THEN
    v_response := v_response
      || pg_catalog.jsonb_build_object('waitEndAt', p_action_result->'waitEndAt');
  END IF;

  INSERT INTO public.widget_focus_action_receipts (
    device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
    payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
    task_patch_wait_minutes, task_patch_base_updated_at, task_patch_updated_at,
    canonical_response, created_at, expires_at, next_session_state, action_result,
    failure_stage, focus_updated_at
  ) VALUES (
    p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id,
    p_wait_minutes, v_payload_digest, p_focus_session_id, p_task_patch_id,
    p_task_patch_kind, 'completed', p_task_patch_wait_minutes,
    v_task_base_updated_at, v_task_updated_at, v_response, p_action_now,
    p_action_now + INTERVAL '30 days', p_next_session_state, p_action_result,
    NULL, v_focus_updated_at
  );

  RETURN v_response;
END;
$widget_focus_action$;

COMMENT ON FUNCTION public.apply_widget_focus_action(
  UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ,
  JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER
) IS
  'Atomically commits or replays one owner/device/binding-bound Widget Focus action; task failures roll back Focus and record a terminal not_applied receipt.';

REVOKE ALL ON FUNCTION public.apply_widget_focus_action(
  UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ,
  JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_widget_focus_action(
  UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ,
  JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER
) TO service_role;

DO $widget_focus_action_transaction_boundary_postcondition$
DECLARE
  v_status_constraint TEXT;
  v_failure_constraint TEXT;
  v_apply_oid OID := pg_catalog.to_regprocedure(
    'public.apply_widget_focus_action(uuid,uuid,integer,uuid,text,uuid,integer,boolean,uuid,timestamp with time zone,jsonb,jsonb,timestamp with time zone,uuid,text,integer)'
  );
  v_resolve_oid OID := pg_catalog.to_regprocedure(
    'public.resolve_widget_focus_action_receipt(uuid,uuid)'
  );
  v_guard_oid OID := pg_catalog.to_regprocedure(
    'public.guard_widget_focus_action_receipt_mutation()'
  );
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.widget_focus_action_receipts'::regclass
      AND attname = 'task_patch_updated_at'
      AND attnotnull IS FALSE
  ) THEN
    RAISE EXCEPTION 'WIDGET_FOCUS_ACTION_TASK_REVISION_COLUMN_MISSING'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT pg_catalog.pg_get_constraintdef(constraint_row.oid, TRUE)
  INTO v_status_constraint
  FROM pg_catalog.pg_constraint AS constraint_row
  WHERE constraint_row.conrelid = 'public.widget_focus_action_receipts'::regclass
    AND constraint_row.conname = 'widget_focus_action_receipts_status_check';
  IF v_status_constraint IS NULL OR v_status_constraint NOT LIKE '%not_applied%' THEN
    RAISE EXCEPTION 'WIDGET_FOCUS_ACTION_STATUS_CONSTRAINT_DRIFT'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT pg_catalog.pg_get_constraintdef(constraint_row.oid, TRUE)
  INTO v_failure_constraint
  FROM pg_catalog.pg_constraint AS constraint_row
  WHERE constraint_row.conrelid = 'public.widget_focus_action_receipts'::regclass
    AND constraint_row.conname = 'widget_focus_action_receipts_failure_stage_check';
  IF v_failure_constraint IS NULL
    OR v_failure_constraint NOT LIKE '%task_precheck%'
    OR v_failure_constraint NOT LIKE '%task_provenance%'
    OR v_failure_constraint NOT LIKE '%focus_session_exception%'
  THEN
    RAISE EXCEPTION 'WIDGET_FOCUS_ACTION_FAILURE_STAGE_CONSTRAINT_DRIFT'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_apply_oid IS NULL OR v_resolve_oid IS NULL OR v_guard_oid IS NULL THEN
    RAISE EXCEPTION 'WIDGET_FOCUS_ACTION_TRANSACTION_FUNCTION_MISSING'
      USING ERRCODE = 'P0001';
  END IF;
  IF has_function_privilege('anon', v_apply_oid, 'EXECUTE')
    OR has_function_privilege('authenticated', v_apply_oid, 'EXECUTE')
    OR NOT has_function_privilege('service_role', v_apply_oid, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'WIDGET_FOCUS_ACTION_APPLY_ACL_DRIFT'
      USING ERRCODE = 'P0001';
  END IF;
  IF has_function_privilege('anon', v_resolve_oid, 'EXECUTE')
    OR has_function_privilege('authenticated', v_resolve_oid, 'EXECUTE')
    OR has_function_privilege('service_role', v_resolve_oid, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'WIDGET_FOCUS_ACTION_RESOLVER_ACL_DRIFT'
      USING ERRCODE = 'P0001';
  END IF;
END;
$widget_focus_action_transaction_boundary_postcondition$;

NOTIFY pgrst, 'reload schema';
COMMIT;

