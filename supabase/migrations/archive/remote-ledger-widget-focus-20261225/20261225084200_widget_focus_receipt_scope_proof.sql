-- Restore Focus task actionability and wait normalization while preserving canonical ACK and session-bound replay with authenticated receipt proof.
BEGIN;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';

DO $focus_contract_preimage$
DECLARE
  rpc oid := 'public.apply_widget_focus_action(uuid,uuid,integer,uuid,text,uuid,integer,boolean,uuid,timestamp with time zone,jsonb,jsonb,timestamp with time zone,uuid,text,integer)'::regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid = rpc
      AND pg_catalog.encode(extensions.digest(p.prosrc, 'sha256'), 'hex') = 'c5b608e68db50815a959fe1c7acd4338ea6a8e1bc0c9f40516471a4e4f044f45'
      AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
      AND p.prosecdef
      AND p.proconfig = ARRAY['search_path=""']::text[]
      AND p.proacl::text = '{postgres=X/postgres,service_role=X/postgres}'
  ) THEN
    RAISE EXCEPTION 'WIDGET_FOCUS_CONTRACT_PREIMAGE_DRIFT';
  END IF;
END;
$focus_contract_preimage$;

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
  v_task_status TEXT;
  v_successor_id_text TEXT;
  v_successor_task_id UUID;
  v_successor_entry JSONB;
  v_successor_match_count INTEGER := 0;
  v_successor_source_kind TEXT;
  v_successor_source_project_id_text TEXT;
  v_successor_source_project_id UUID;
  v_successor_task_project_id UUID;
  v_successor_task_updated_at TIMESTAMPTZ;
  v_successor_task_deleted_at TIMESTAMPTZ;
  v_successor_task_owner_id UUID;
  v_successor_task_status TEXT;
  v_focus_updated_at TIMESTAMPTZ;
  v_task_updated_at TIMESTAMPTZ;
  v_response JSONB;
  v_receipt_context JSONB;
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
        OR (
          p_focus_session_id IS NOT NULL
          AND v_receipt.focus_session_id IS DISTINCT FROM p_focus_session_id
        )
      THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', FALSE, 'status', 409, 'code', 'OPERATION_ID_CONFLICT',
          'error', 'operationId is already bound to a different Widget focus action'
        );
      END IF;

      IF v_receipt.status = 'unknown' THEN
        v_response := public.resolve_widget_focus_action_receipt(p_device_id, p_operation_id);
      ELSE
        v_response := v_receipt.canonical_response;
      END IF;

      -- Only an explicit probe needs proof, after all receipt identity checks.
      -- Keep it out of the stored canonical receipt, apply ACK and legacy probes.
      v_receipt_context := CASE
        WHEN NOT p_apply AND p_focus_session_id IS NOT NULL
          THEN pg_catalog.jsonb_build_object('receiptFocusSessionId', v_receipt.focus_session_id)
        ELSE '{}'::JSONB
      END;
      -- Preserve terminal rejections and reconciliation metadata.
      -- Successful receipts may have missing legacy identity fields added.
      IF pg_catalog.jsonb_typeof(v_response) = 'object'
        AND v_response->'ok' = 'false'::JSONB
      THEN
        RETURN v_response;
      END IF;
      v_action_target_text := COALESCE(
        v_receipt.task_id::TEXT,
        v_receipt.task_patch_id::TEXT,
        v_receipt.action_result->>'taskId',
        v_response->>'taskId'
      );
      IF pg_catalog.jsonb_typeof(v_response) IS DISTINCT FROM 'object'
        OR v_response->'ok' IS DISTINCT FROM 'true'::JSONB
        OR v_action_target_text IS NULL
        OR v_action_target_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        OR (v_response ? 'operationId' AND (
          pg_catalog.jsonb_typeof(v_response->'operationId') IS DISTINCT FROM 'string'
          OR v_response->>'operationId' IS DISTINCT FROM v_receipt.operation_id::TEXT
        ))
        OR (v_response ? 'action' AND (
          pg_catalog.jsonb_typeof(v_response->'action') IS DISTINCT FROM 'string'
          OR v_response->>'action' IS DISTINCT FROM v_receipt.action
        ))
        OR (v_response ? 'taskId' AND (
          pg_catalog.jsonb_typeof(v_response->'taskId') IS DISTINCT FROM 'string'
          OR v_response->>'taskId' IS DISTINCT FROM v_action_target_text
        ))
        OR (v_response ? 'status' AND (
          pg_catalog.jsonb_typeof(v_response->'status') IS DISTINCT FROM 'number'
          OR v_response->>'status' !~ '^2[0-9]{2}$'
        ))
        OR (v_response ? 'receiptOnly' AND v_response->'receiptOnly' IS DISTINCT FROM 'false'::JSONB)
        OR (v_response ? 'resolution' AND v_response->'resolution' IS DISTINCT FROM '"completed"'::JSONB)
      THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', FALSE, 'status', 502, 'code', 'INVALID_DURABLE_RESPONSE',
          'error', 'Durable focus receipt contains an invalid success acknowledgement',
          'operationId', v_receipt.operation_id
        );
      END IF;
      -- A contradictory existing value is never overwritten with request data.
      -- These additive fields come only from the identity-checked durable row.
      RETURN v_response || pg_catalog.jsonb_build_object(
        'operationId', v_receipt.operation_id,
        'action', v_receipt.action,
        'taskId', v_action_target_text
      ) || v_receipt_context;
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

    IF p_action IN ('complete-front', 'wait-front', 'promote-secondary') THEN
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

      IF p_action = 'promote-secondary' AND p_task_id IS NULL
        OR (p_task_id IS NOT NULL AND p_task_id IS DISTINCT FROM v_action_target_task_id)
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
        IF p_action = 'promote-secondary' THEN
          IF p_task_patch_id IS NOT NULL
            OR p_task_patch_kind IS NOT NULL
            OR p_task_patch_wait_minutes IS NOT NULL
          THEN
            v_failure_stage := 'task_provenance';
            v_rejection_code := 'TASK_PATCH_PROVENANCE_MISMATCH';
            v_rejection_error := 'promote-secondary must not carry a task patch';
            RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
          END IF;
        ELSIF p_task_patch_id IS DISTINCT FROM v_action_target_task_id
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
               project.owner_id,
               task.status
        INTO v_task_project_id,
             v_task_base_updated_at,
             v_task_deleted_at,
             v_task_owner_id,
             v_task_status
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
          OR v_task_status IS DISTINCT FROM 'active'
        THEN
          v_failure_stage := 'task_precheck';
          v_rejection_code := 'TASK_PATCH_NOT_APPLICABLE';
          v_rejection_error := 'Task target is missing, deleted, inactive, or not owned by this user';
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

    -- Any task that will be made actionable by the next snapshot (focusing or
    -- main) must have trusted provenance and be active for the current owner.
    -- This covers automatic successor promotion without rejecting trusted inline
    -- dock-created tasks that intentionally have no public.tasks row.
    FOR v_successor_id_text IN
      SELECT DISTINCT candidate.task_id
      FROM (
        SELECT NULLIF(
          pg_catalog.btrim(entry->>'taskId'),
          ''
        ) AS task_id
        FROM pg_catalog.jsonb_array_elements(
          CASE
            WHEN pg_catalog.jsonb_typeof(p_next_session_state->'entries') = 'array'
            THEN p_next_session_state->'entries'
            ELSE '[]'::JSONB
          END
        ) AS entry
        WHERE entry->>'status' = 'focusing'
          OR entry->>'isMain' = 'true'
        UNION ALL
        SELECT NULLIF(
          pg_catalog.btrim(p_next_session_state->'session'->>'mainTaskId'),
          ''
        )
        WHERE pg_catalog.jsonb_typeof(p_next_session_state->'session') = 'object'
      ) AS candidate
      WHERE candidate.task_id IS NOT NULL
    LOOP
      IF v_successor_id_text !~*
        '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN
        v_failure_stage := 'task_provenance';
        v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
        v_rejection_error := 'Actionable successor task id is not a valid UUID';
        RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
      END IF;
      v_successor_task_id := v_successor_id_text::UUID;

      SELECT count(*)::INTEGER
      INTO v_successor_match_count
      FROM pg_catalog.jsonb_array_elements(
        v_original_session.session_state->'entries'
      ) AS entry
      WHERE pg_catalog.lower(pg_catalog.btrim(entry->>'taskId'))
        = v_successor_task_id::TEXT;

      IF v_successor_match_count <> 1 THEN
        v_failure_stage := 'task_provenance';
        v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
        v_rejection_error := 'Actionable successor must have exactly one original session entry';
        RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
      END IF;

      SELECT entry
      INTO v_successor_entry
      FROM pg_catalog.jsonb_array_elements(
        v_original_session.session_state->'entries'
      ) AS entry
      WHERE pg_catalog.lower(pg_catalog.btrim(entry->>'taskId'))
        = v_successor_task_id::TEXT;

      IF pg_catalog.jsonb_typeof(v_successor_entry) IS DISTINCT FROM 'object' THEN
        v_failure_stage := 'task_provenance';
        v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
        v_rejection_error := 'Actionable successor provenance entry is not an object';
        RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
      END IF;
      v_successor_source_kind := v_successor_entry->>'sourceKind';

      IF v_successor_source_kind = 'project-task' THEN
        IF NOT (v_successor_entry ? 'sourceProjectId')
          OR pg_catalog.jsonb_typeof(v_successor_entry->'sourceProjectId') IS DISTINCT FROM 'string'
        THEN
          v_failure_stage := 'task_provenance';
          v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
          v_rejection_error := 'Actionable successor requires an explicit sourceProjectId';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
        v_successor_source_project_id_text := pg_catalog.btrim(
          v_successor_entry->>'sourceProjectId'
        );
        IF v_successor_source_project_id_text !~*
          '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        THEN
          v_failure_stage := 'task_provenance';
          v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
          v_rejection_error := 'Actionable successor sourceProjectId is not a valid UUID';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
        v_successor_source_project_id := v_successor_source_project_id_text::UUID;

        SELECT task.project_id,
               task.updated_at,
               task.deleted_at,
               project.owner_id,
               task.status
        INTO v_successor_task_project_id,
             v_successor_task_updated_at,
             v_successor_task_deleted_at,
             v_successor_task_owner_id,
             v_successor_task_status
        FROM public.tasks AS task
        LEFT JOIN public.projects AS project ON project.id = task.project_id
        WHERE task.id = v_successor_task_id;

        IF NOT FOUND THEN
          v_failure_stage := 'task_precheck';
          v_rejection_code := 'TASK_PATCH_NOT_APPLICABLE';
          v_rejection_error := 'Actionable successor is missing, deleted, inactive, or not owned by this user';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
        IF v_successor_task_project_id IS DISTINCT FROM v_successor_source_project_id THEN
          v_failure_stage := 'task_provenance';
          v_rejection_code := 'TASK_PATCH_PROVENANCE_MISMATCH';
          v_rejection_error := 'Actionable successor project does not match captured sourceProjectId';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
        IF v_successor_task_deleted_at IS NOT NULL
          OR v_successor_task_owner_id IS DISTINCT FROM p_user_id
          OR v_successor_task_updated_at IS NULL
          OR v_successor_task_status IS DISTINCT FROM 'active'
        THEN
          v_failure_stage := 'task_precheck';
          v_rejection_code := 'TASK_PATCH_NOT_APPLICABLE';
          v_rejection_error := 'Actionable successor is missing, deleted, inactive, or not owned by this user';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
      ELSIF v_successor_source_kind = 'dock-created' THEN
        IF NOT (v_successor_entry ? 'sourceProjectId')
          OR v_successor_entry->'sourceProjectId' IS DISTINCT FROM 'null'::JSONB
        THEN
          v_failure_stage := 'task_provenance';
          v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
          v_rejection_error := 'Dock-created actionable successor requires an explicit null sourceProjectId';
          RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
        END IF;
      ELSE
        v_failure_stage := 'task_provenance';
        v_rejection_code := 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
        v_rejection_error := 'Actionable successor sourceKind must be project-task or dock-created';
        RAISE EXCEPTION 'WIDGET_FOCUS_PROVENANCE_REJECTED' USING ERRCODE = 'P0001';
      END IF;
    END LOOP;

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
        SET expected_minutes = CASE
              WHEN task.expected_minutes IS NULL
                OR task.expected_minutes < p_task_patch_wait_minutes
              THEN p_task_patch_wait_minutes
              ELSE task.expected_minutes
            END,
            wait_minutes = p_task_patch_wait_minutes,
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
    'operationId', p_operation_id,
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
  'Atomically commits or replays one owner/device/binding-bound Widget Focus action with task actionability checks, wait normalization, canonical ACK, and session-bound replay with authenticated receipt proof.';

REVOKE ALL ON FUNCTION public.apply_widget_focus_action(
  UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ,
  JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_widget_focus_action(
  UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ,
  JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER
) TO service_role;

DO $focus_contract_postimage$
DECLARE
  rpc oid := 'public.apply_widget_focus_action(uuid,uuid,integer,uuid,text,uuid,integer,boolean,uuid,timestamp with time zone,jsonb,jsonb,timestamp with time zone,uuid,text,integer)'::regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid = rpc
      AND pg_catalog.encode(extensions.digest(p.prosrc, 'sha256'), 'hex') = '356376e835a4c938995e7cc33b6c1934c8b0f55ff1d8f2f71f50550b0cecda3b'
      AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
      AND p.prosecdef
      AND p.proconfig = ARRAY['search_path=""']::text[]
      AND p.proacl::text = '{postgres=X/postgres,service_role=X/postgres}'
  ) THEN
    RAISE EXCEPTION 'WIDGET_FOCUS_CONTRACT_POSTIMAGE_DRIFT';
  END IF;
END;
$focus_contract_postimage$;
COMMIT;
