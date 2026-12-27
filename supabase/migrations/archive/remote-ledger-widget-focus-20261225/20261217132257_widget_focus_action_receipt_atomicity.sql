-- P1 repair for widget focus action receipts.
--
-- 1. Owner/existence/deleted/base checks now precede focus_sessions mutation so
--    deterministic task rejections never create unknown receipts.
-- 2. Existing unknown receipts are resolved by an append-only audit classifier.
--    Resolution never rewrites the original receipt and never auto-replays the
--    business action.
-- 3. Unknown receipts are immutable and exempt from retention deletion; only
--    completed receipts retain the 30-day cleanup/reuse boundary.
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.widget_focus_action_receipts
  ADD COLUMN IF NOT EXISTS next_session_state JSONB,
  ADD COLUMN IF NOT EXISTS action_result JSONB,
  ADD COLUMN IF NOT EXISTS failure_stage TEXT,
  ADD COLUMN IF NOT EXISTS focus_updated_at TIMESTAMPTZ;

DO $widget_focus_receipt_failure_stage_guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = 'public.widget_focus_action_receipts'::regclass
      AND constraint_row.conname = 'widget_focus_action_receipts_failure_stage_check'
  ) THEN
    ALTER TABLE public.widget_focus_action_receipts
      ADD CONSTRAINT widget_focus_action_receipts_failure_stage_check
      CHECK (
        failure_stage IS NULL
        OR failure_stage IN ('focus_session_cas', 'task_cas', 'task_patch_exception')
      );
  END IF;
END;
$widget_focus_receipt_failure_stage_guard$;

CREATE TABLE IF NOT EXISTS public.widget_focus_action_receipt_resolutions (
  device_id UUID NOT NULL,
  operation_id UUID NOT NULL,
  resolution_version INTEGER NOT NULL CHECK (resolution_version >= 1),
  classification TEXT NOT NULL CHECK (
    classification IN ('completed', 'not_applied', 'manual_reconciliation_required')
  ),
  reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 128),
  evidence JSONB NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  evidence_digest TEXT NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
  resolved_response JSONB NOT NULL CHECK (jsonb_typeof(resolved_response) = 'object'),
  resolved_at TIMESTAMPTZ NOT NULL,
  resolver_version INTEGER NOT NULL DEFAULT 1 CHECK (resolver_version >= 1),
  PRIMARY KEY (device_id, operation_id, resolution_version),
  FOREIGN KEY (device_id, operation_id)
    REFERENCES public.widget_focus_action_receipts (device_id, operation_id)
    ON DELETE RESTRICT
);

ALTER TABLE public.widget_focus_action_receipt_resolutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_focus_action_receipt_resolutions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.widget_focus_action_receipt_resolutions
  FROM PUBLIC, anon, authenticated, service_role;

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
  IF TG_OP = 'DELETE' AND OLD.status = 'unknown' THEN
    RAISE EXCEPTION 'unknown widget focus action receipts cannot be deleted'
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

CREATE OR REPLACE FUNCTION public.guard_widget_focus_action_receipt_resolution_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $guard_widget_focus_action_receipt_resolution_mutation$
BEGIN
  RAISE EXCEPTION 'widget focus action receipt resolutions are append-only'
    USING ERRCODE = '55000';
END;
$guard_widget_focus_action_receipt_resolution_mutation$;

DROP TRIGGER IF EXISTS trg_widget_focus_action_resolution_append_only
  ON public.widget_focus_action_receipt_resolutions;
CREATE TRIGGER trg_widget_focus_action_resolution_append_only
  BEFORE UPDATE OR DELETE ON public.widget_focus_action_receipt_resolutions
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_widget_focus_action_receipt_resolution_mutation();

DROP TRIGGER IF EXISTS trg_widget_focus_action_resolution_no_truncate
  ON public.widget_focus_action_receipt_resolutions;
CREATE TRIGGER trg_widget_focus_action_resolution_no_truncate
  BEFORE TRUNCATE ON public.widget_focus_action_receipt_resolutions
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.guard_widget_focus_action_receipt_resolution_mutation();

REVOKE ALL ON FUNCTION public.guard_widget_focus_action_receipt_mutation()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_widget_focus_action_receipt_resolution_mutation()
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
  v_resolved_at TIMESTAMPTZ;
  v_original_code TEXT;
  v_failure_stage TEXT;
  v_focus_found BOOLEAN := FALSE;
  v_focus_updated_matches BOOLEAN := FALSE;
  v_focus_timestamp_delta_seconds NUMERIC;
  v_focus_state_matches BOOLEAN := FALSE;
  v_focus_evidence_ok BOOLEAN := FALSE;
  v_task_found BOOLEAN := FALSE;
  v_task_owned BOOLEAN := FALSE;
  v_task_deleted BOOLEAN := FALSE;
  v_task_updated_matches BOOLEAN := FALSE;
  v_task_base_recorded BOOLEAN := FALSE;
  v_task_base_matches BOOLEAN := FALSE;
  v_task_state_matches BOOLEAN := FALSE;
  v_classification TEXT := 'manual_reconciliation_required';
  v_reason TEXT := 'receipt_outcome_unverified';
  v_evidence JSONB;
  v_evidence_digest TEXT;
  v_resolution_version INTEGER;
  v_response JSONB;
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
  IF v_receipt.status = 'completed' THEN
    RETURN v_receipt.canonical_response;
  END IF;

  v_original_code := COALESCE(v_receipt.canonical_response->>'code', '');
  v_failure_stage := COALESCE(
    v_receipt.failure_stage,
    CASE
      WHEN v_original_code = 'FOCUS_SESSION_CHANGED' THEN 'focus_session_cas'
      WHEN v_original_code = 'TASK_PATCH_OUTCOME_UNKNOWN'
        AND v_receipt.task_patch_base_updated_at IS NULL
        THEN 'legacy_task_lookup_or_exception'
      WHEN v_original_code = 'TASK_PATCH_OUTCOME_UNKNOWN'
        THEN 'legacy_task_cas_or_exception'
      ELSE 'legacy_unknown'
    END
  );

  SELECT sessions.*
  INTO v_session
  FROM public.focus_sessions AS sessions
  WHERE sessions.id = v_receipt.focus_session_id
    AND sessions.user_id = v_receipt.user_id;
  v_focus_found := FOUND;
  IF v_focus_found THEN
    IF v_receipt.focus_updated_at IS NOT NULL THEN
      v_focus_updated_matches := COALESCE(
        v_session.updated_at = v_receipt.focus_updated_at,
        FALSE
      );
    ELSE
      -- Legacy rows stored only the Edge wall-clock action time. Database
      -- updated_at triggers write transaction NOW(), so accept a bounded
      -- sub-minute skew while requiring task/base evidence below as well.
      v_focus_timestamp_delta_seconds := EXTRACT(
        EPOCH FROM (v_session.updated_at - v_receipt.created_at)
      );
      v_focus_updated_matches := COALESCE(
        pg_catalog.abs(v_focus_timestamp_delta_seconds) <= 30,
        FALSE
      );
    END IF;
    IF v_receipt.next_session_state IS NOT NULL THEN
      v_focus_state_matches := COALESCE(
        v_session.session_state = v_receipt.next_session_state,
        FALSE
      );
    END IF;
  END IF;
  v_focus_evidence_ok := v_focus_updated_matches
    AND (v_receipt.next_session_state IS NULL OR v_focus_state_matches);

  IF v_failure_stage = 'focus_session_cas' THEN
    v_classification := 'not_applied';
    v_reason := 'focus_session_cas';
  ELSIF v_receipt.task_patch_id IS NULL AND v_receipt.task_patch_kind IS NULL THEN
    IF v_focus_evidence_ok THEN
      v_classification := 'completed';
      v_reason := 'focus_session_confirmed';
    ELSE
      v_classification := 'manual_reconciliation_required';
      v_reason := 'focus_session_outcome_unverified';
    END IF;
  ELSE
    SELECT tasks.*
    INTO v_task
    FROM public.tasks AS tasks
    WHERE tasks.id = v_receipt.task_patch_id;
    v_task_found := FOUND;
    IF v_task_found THEN
      SELECT projects.owner_id
      INTO v_project_owner_id
      FROM public.projects AS projects
      WHERE projects.id = v_task.project_id;
      v_task_owned := COALESCE(v_project_owner_id = v_receipt.user_id, FALSE);
      v_task_deleted := v_task.deleted_at IS NOT NULL;
      IF v_receipt.focus_updated_at IS NOT NULL THEN
        v_task_updated_matches := COALESCE(
          v_task.updated_at = v_receipt.focus_updated_at,
          FALSE
        );
      ELSE
        v_task_updated_matches := COALESCE(
          v_task.updated_at = v_session.updated_at,
          FALSE
        );
      END IF;
      v_task_base_recorded := v_receipt.task_patch_base_updated_at IS NOT NULL;
      v_task_base_matches := COALESCE(
        v_task_base_recorded
          AND v_task.updated_at = v_receipt.task_patch_base_updated_at,
        FALSE
      );
      IF v_receipt.task_patch_kind = 'complete' THEN
        v_task_state_matches := v_task.status = 'completed'
          AND v_task.wait_minutes IS NULL;
      ELSIF v_receipt.task_patch_kind = 'wait' THEN
        v_task_state_matches := v_task.wait_minutes
          IS NOT DISTINCT FROM v_receipt.task_patch_wait_minutes;
      END IF;
    END IF;

    IF v_focus_evidence_ok
      AND v_task_found
      AND v_task_owned
      AND NOT v_task_deleted
      AND v_task_base_recorded
      AND v_task_updated_matches
      AND v_task_state_matches
    THEN
      v_classification := 'completed';
      v_reason := 'focus_session_and_task_patch_confirmed';
    ELSE
      v_classification := 'manual_reconciliation_required';
      IF NOT v_focus_evidence_ok THEN
        v_reason := 'focus_session_outcome_unverified';
      ELSIF NOT v_task_found THEN
        v_reason := 'task_missing';
      ELSIF NOT v_task_owned THEN
        v_reason := 'task_owner_unverified';
      ELSIF v_task_deleted THEN
        v_reason := 'task_deleted';
      ELSIF NOT v_task_base_recorded THEN
        v_reason := 'task_base_unrecorded';
      ELSIF v_task_base_matches THEN
        v_reason := 'task_patch_not_applied';
      ELSE
        v_reason := 'task_patch_state_unverified';
      END IF;
    END IF;
  END IF;

  v_evidence := pg_catalog.jsonb_build_object(
    'receiptStatus', v_receipt.status,
    'failureStage', v_failure_stage,
    'originalCode', v_original_code,
    'receiptCreatedAt', v_receipt.created_at,
    'receiptExpiresAt', v_receipt.expires_at,
    'focusUpdatedAt', v_receipt.focus_updated_at,
    'legacyTimestampDeltaSeconds', v_focus_timestamp_delta_seconds,
    'expired', v_receipt.expires_at <= v_now,
    'focusSession', pg_catalog.jsonb_build_object(
      'found', v_focus_found,
      'updatedAtMatchesAction', v_focus_updated_matches,
      'stateMatchesRecordedPostimage',
        CASE
          WHEN v_receipt.next_session_state IS NULL THEN NULL
          ELSE v_focus_state_matches
        END
    ),
    'taskPatch', pg_catalog.jsonb_build_object(
      'requested', v_receipt.task_patch_id IS NOT NULL,
      'found', v_task_found,
      'owned', v_task_owned,
      'deleted', v_task_deleted,
      'baseRecorded', v_task_base_recorded,
      'updatedAtMatchesAction', v_task_updated_matches,
      'matchesBase', v_task_base_matches,
      'matchesRequestedState', v_task_state_matches
    )
  );
  v_evidence_digest := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(v_evidence::TEXT, 'UTF8'),
      'sha256'
    ),
    'hex'
  );

  SELECT resolutions.*
  INTO v_latest_resolution
  FROM public.widget_focus_action_receipt_resolutions AS resolutions
  WHERE resolutions.device_id = p_device_id
    AND resolutions.operation_id = p_operation_id
  ORDER BY resolutions.resolution_version DESC
  LIMIT 1;

  IF FOUND
    AND v_latest_resolution.classification = v_classification
    AND v_latest_resolution.evidence_digest = v_evidence_digest
  THEN
    RETURN v_latest_resolution.resolved_response;
  END IF;

  v_resolution_version := COALESCE(v_latest_resolution.resolution_version, 0) + 1;
  v_resolved_at := GREATEST(
    v_now,
    COALESCE(v_latest_resolution.resolved_at + INTERVAL '1 microsecond', v_now)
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
        'mainTaskId', COALESCE(v_receipt.action_result->'mainTaskId', 'null'::jsonb),
        'comboSelectIds', COALESCE(v_receipt.action_result->'comboSelectIds', '[]'::jsonb),
        'backupIds', COALESCE(v_receipt.action_result->'backupIds', '[]'::jsonb),
        'updatedAt', COALESCE(
          v_receipt.focus_updated_at,
          v_session.updated_at,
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
          'null'::jsonb
        ),
        'comboSelectIds', COALESCE(
          v_session.session_state #> '{session,comboSelectIds}',
          '[]'::jsonb
        ),
        'backupIds', COALESCE(
          v_session.session_state #> '{session,backupIds}',
          '[]'::jsonb
        ),
        'updatedAt', COALESCE(
          v_receipt.focus_updated_at,
          v_session.updated_at,
          v_receipt.created_at
        )
      );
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
      'error', CASE
        WHEN v_classification = 'not_applied'
          THEN 'The focus action was not applied; retry with a new operationId'
        ELSE 'The focus action outcome requires manual reconciliation'
      END,
      'operationId', p_operation_id,
      'resolution', v_classification,
      'resolutionVersion', v_resolution_version,
      'resolvedAt', v_resolved_at,
      'reason', v_reason,
      'originalStatus', COALESCE(v_receipt.canonical_response->'status', '503'::jsonb),
      'expired', v_receipt.expires_at <= v_now
    );
  END IF;

  INSERT INTO public.widget_focus_action_receipt_resolutions (
    device_id, operation_id, resolution_version, classification, reason,
    evidence, evidence_digest, resolved_response, resolved_at, resolver_version
  ) VALUES (
    p_device_id, p_operation_id, v_resolution_version, v_classification, v_reason,
    v_evidence, v_evidence_digest, v_response, v_resolved_at, 1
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
  v_payload_digest TEXT;
  v_updated_at TIMESTAMPTZ;
  v_task_base_updated_at TIMESTAMPTZ;
  v_task_project_id UUID;
  v_response JSONB;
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

  -- Serialize reuse of an operation ID, including the rare cross-device collision.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_operation_id::TEXT, 0)
  );
  -- Expired completed receipts retain their historical 30-day reuse semantics.
  -- Unknown receipts are immutable evidence: never delete or rewrite them.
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

  IF p_task_patch_id IS NOT NULL AND p_task_patch_kind IS NOT NULL THEN
    -- Resolve owner, existence, deletion state, and the CAS baseline before any
    -- focus business state changes. Deterministic failures therefore cannot
    -- become unknown receipts or mutate the focus session.
    SELECT task.project_id, task.updated_at
    INTO v_task_project_id, v_task_base_updated_at
    FROM public.tasks AS task
    JOIN public.projects AS project ON project.id = task.project_id
    WHERE task.id = p_task_patch_id
      AND project.owner_id = p_user_id
      AND task.deleted_at IS NULL
      AND task.updated_at IS NOT NULL;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'TASK_PATCH_NOT_APPLICABLE',
        'operationId', p_operation_id,
        'error', 'Task patch target is missing, deleted, or not owned by this user'
      );
    END IF;
  END IF;

  UPDATE public.focus_sessions AS focus
  SET session_state = p_next_session_state,
      updated_at = p_action_now
  WHERE focus.id = p_focus_session_id
    AND focus.user_id = p_user_id
    AND focus.updated_at = p_expected_updated_at
    AND focus.ended_at IS NULL
  RETURNING focus.updated_at INTO v_updated_at;

  IF NOT FOUND THEN
    v_response := pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'FOCUS_SESSION_CHANGED',
      'operationId', p_operation_id,
      'error', 'Focus session changed before update'
    );
    INSERT INTO public.widget_focus_action_receipts (
      device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
      payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
      task_patch_wait_minutes, task_patch_base_updated_at, canonical_response,
      created_at, expires_at, next_session_state, action_result, failure_stage,
      focus_updated_at
    ) VALUES (
      p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id, p_wait_minutes,
      v_payload_digest, p_focus_session_id, p_task_patch_id, p_task_patch_kind, 'unknown',
      p_task_patch_wait_minutes, v_task_base_updated_at, v_response,
      p_action_now, p_action_now + INTERVAL '30 days', NULL, p_action_result, 'focus_session_cas',
      NULL
    );
    RETURN v_response;
  END IF;

  IF p_task_patch_id IS NOT NULL AND p_task_patch_kind IS NOT NULL THEN
    BEGIN
      IF p_task_patch_kind = 'complete' THEN
        UPDATE public.tasks AS task
        SET status = 'completed', wait_minutes = NULL, updated_at = p_action_now
        FROM public.projects AS project
        WHERE task.id = p_task_patch_id
          AND task.project_id = v_task_project_id
          AND project.id = task.project_id
          AND project.owner_id = p_user_id
          AND task.updated_at = v_task_base_updated_at
          AND task.deleted_at IS NULL;
      ELSE
        UPDATE public.tasks AS task
        SET wait_minutes = p_task_patch_wait_minutes, updated_at = p_action_now
        FROM public.projects AS project
        WHERE task.id = p_task_patch_id
          AND task.project_id = v_task_project_id
          AND project.id = task.project_id
          AND project.owner_id = p_user_id
          AND task.updated_at = v_task_base_updated_at
          AND task.deleted_at IS NULL;
      END IF;

      IF NOT FOUND THEN
        v_response := pg_catalog.jsonb_build_object(
          'ok', FALSE, 'status', 503, 'code', 'TASK_PATCH_OUTCOME_UNKNOWN',
          'operationId', p_operation_id,
          'error', 'Focus action committed but task CAS update was not confirmed'
        );
        INSERT INTO public.widget_focus_action_receipts (
          device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
          payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
          task_patch_wait_minutes, task_patch_base_updated_at, canonical_response,
          created_at, expires_at, next_session_state, action_result, failure_stage,
          focus_updated_at
        ) VALUES (
          p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id, p_wait_minutes,
          v_payload_digest, p_focus_session_id, p_task_patch_id, p_task_patch_kind, 'unknown',
          p_task_patch_wait_minutes, v_task_base_updated_at, v_response,
          p_action_now, p_action_now + INTERVAL '30 days', p_next_session_state, p_action_result, 'task_cas',
          v_updated_at
        );
        RETURN v_response;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_response := pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 503, 'code', 'TASK_PATCH_OUTCOME_UNKNOWN',
        'operationId', p_operation_id,
        'error', 'Focus action committed but task patch outcome is unknown'
      );
      INSERT INTO public.widget_focus_action_receipts (
        device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
        payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
        task_patch_wait_minutes, task_patch_base_updated_at, canonical_response,
        created_at, expires_at, next_session_state, action_result, failure_stage,
        focus_updated_at
      ) VALUES (
        p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id, p_wait_minutes,
        v_payload_digest, p_focus_session_id, p_task_patch_id, p_task_patch_kind, 'unknown',
        p_task_patch_wait_minutes, v_task_base_updated_at, v_response,
        p_action_now, p_action_now + INTERVAL '30 days', p_next_session_state, p_action_result, 'task_patch_exception',
        v_updated_at
      );
      RETURN v_response;
    END;
  END IF;

  v_response := pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'action', p_action,
    'taskId', p_action_result->'taskId',
    'mainTaskId', p_action_result->'mainTaskId',
    'comboSelectIds', p_action_result->'comboSelectIds',
    'backupIds', p_action_result->'backupIds',
    'updatedAt', v_updated_at
  );
  IF pg_catalog.jsonb_typeof(p_action_result->'waitEndAt') = 'string' THEN
    v_response := v_response || pg_catalog.jsonb_build_object('waitEndAt', p_action_result->'waitEndAt');
  END IF;

  INSERT INTO public.widget_focus_action_receipts (
    device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
    payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
    task_patch_wait_minutes, task_patch_base_updated_at, canonical_response,
    created_at, expires_at, focus_updated_at
  ) VALUES (
    p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id, p_wait_minutes,
    v_payload_digest, p_focus_session_id, p_task_patch_id, p_task_patch_kind,
    'completed', p_task_patch_wait_minutes, v_task_base_updated_at, v_response,
    p_action_now, p_action_now + INTERVAL '30 days', v_updated_at
  );

  RETURN v_response;
END;
$widget_focus_action$;

CREATE OR REPLACE FUNCTION public.cleanup_widget_focus_action_receipts(
  p_retention INTERVAL DEFAULT INTERVAL '30 days',
  p_batch_size INTEGER DEFAULT 5000
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $cleanup_widget_focus_action_receipts$
DECLARE
  v_deleted INTEGER := 0;
BEGIN
  IF p_retention IS NULL OR p_retention < INTERVAL '1 day' OR p_retention > INTERVAL '365 days' THEN
    RAISE EXCEPTION 'focus receipt retention must be between 1 and 365 days' USING ERRCODE = '22023';
  END IF;
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'focus receipt batch size must be between 1 and 10000' USING ERRCODE = '22023';
  END IF;
  WITH expired AS MATERIALIZED (
    SELECT ctid
    FROM public.widget_focus_action_receipts
    WHERE expires_at <= pg_catalog.clock_timestamp()
      AND status = 'completed'
    ORDER BY expires_at, operation_id
    FOR UPDATE SKIP LOCKED
    LIMIT p_batch_size
  ), deleted AS (
    DELETE FROM public.widget_focus_action_receipts AS receipts
    WHERE receipts.ctid IN (SELECT ctid FROM expired)
    RETURNING 1
  ) SELECT count(*)::INTEGER INTO v_deleted FROM deleted;
  RETURN v_deleted;
END;
$cleanup_widget_focus_action_receipts$;

COMMENT ON FUNCTION public.apply_widget_focus_action(UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ, JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER) IS
  'Atomically commits or replays one owner/device/binding-bound Widget Focus action without replaying unknown receipts.';

REVOKE ALL ON FUNCTION public.apply_widget_focus_action(UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ, JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_widget_focus_action(UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ, JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER)
  TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_widget_focus_action_receipts(INTERVAL, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;

DO $widget_focus_action_receipt_cron$
DECLARE
  v_job RECORD;
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    FOR v_job IN SELECT jobid FROM cron.job WHERE jobname = 'nanoflow-widget-focus-action-receipt-retention' LOOP
      PERFORM cron.unschedule(v_job.jobid);
    END LOOP;
    PERFORM cron.schedule(
      'nanoflow-widget-focus-action-receipt-retention',
      '45 3 * * *',
      $job$SELECT public.cleanup_widget_focus_action_receipts();$job$
    );
  END IF;
END
$widget_focus_action_receipt_cron$;

NOTIFY pgrst, 'reload schema';

