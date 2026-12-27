-- Align the active replay and checked installer with the deployed Gate ACK.
-- Only the black-box function from production ledger 20261222192232 is used.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $gate_ack_convergence$
DECLARE
  target oid := to_regprocedure('public.apply_widget_black_box_action(uuid,uuid,uuid,text,integer,uuid)');
  current_function pg_catalog.pg_proc%ROWTYPE;
  body_md5 text;
BEGIN
  SELECT * INTO current_function FROM pg_catalog.pg_proc WHERE oid = target;
  IF NOT FOUND
    OR current_function.proowner <> 'postgres'::regrole
    OR NOT current_function.prosecdef
    OR current_function.provolatile <> 'v'
    OR current_function.prorettype <> 'jsonb'::regtype
    OR current_function.proretset
    OR current_function.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
    OR pg_catalog.pg_get_function_arguments(target) IS DISTINCT FROM
      'p_user_id uuid, p_device_id uuid, p_entry_id uuid, p_action text, p_origin_binding_generation integer, p_operation_id uuid DEFAULT NULL::uuid'
    OR NOT pg_catalog.has_function_privilege('service_role', target, 'EXECUTE')
    OR EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(current_function.proacl) AS grant_entry
      WHERE grant_entry.grantee <> current_function.proowner
        AND (grant_entry.grantee <> 'service_role'::regrole OR grant_entry.is_grantable)
    )
  THEN
    RAISE EXCEPTION 'Black-box action RPC identity, owner, settings or ACL drift';
  END IF;

  body_md5 := pg_catalog.md5(pg_catalog.replace(current_function.prosrc, E'\r\n', E'\n'));
  IF body_md5 = 'cc5112444a1537fe1e0b0ce91903801f' THEN
    RETURN;
  END IF;
  IF body_md5 NOT IN ('a0864ccda79e94b01dd8b116559aba5d', 'c0e429ddc6538d5f83826089145ec4bf') THEN
    RAISE EXCEPTION 'Unreviewed black-box action RPC body: %', body_md5;
  END IF;

  EXECUTE $black_box_ack_ddl$
CREATE OR REPLACE FUNCTION public.apply_widget_black_box_action(
  p_user_id UUID,
  p_device_id UUID,
  p_entry_id UUID,
  p_action TEXT,
  p_origin_binding_generation INTEGER,
  p_operation_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $widget_black_box_action$
DECLARE
  v_now TIMESTAMPTZ;
  v_device public.widget_devices%ROWTYPE;
  v_receipt public.widget_black_box_action_receipts%ROWTYPE;
  v_entry public.black_box_entries%ROWTYPE;
  v_result JSONB;
BEGIN
  IF p_user_id IS NULL OR p_device_id IS NULL OR p_entry_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 400,
      'code', 'INVALID_REQUEST',
      'error', 'userId, deviceId, and entryId are required'
    );
  END IF;

  IF p_action IS DISTINCT FROM 'read' AND p_action IS DISTINCT FROM 'complete' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 400,
      'code', 'INVALID_ACTION',
      'error', 'action must be read or complete'
    );
  END IF;

  IF p_origin_binding_generation IS NULL OR p_origin_binding_generation < 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 400,
      'code', 'INVALID_BINDING_GENERATION',
      'error', 'originBindingGeneration must be a positive integer'
    );
  END IF;

  SELECT devices.*
  INTO v_device
  FROM public.widget_devices AS devices
  WHERE devices.id = p_device_id
  FOR UPDATE OF devices;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 401,
      'code', 'TOKEN_INVALID',
      'error', 'Widget device does not exist'
    );
  END IF;

  IF p_operation_id IS NOT NULL THEN
    -- The operation lock also serializes the vanishingly rare cross-device
    -- UUID collision before the globally unique receipt is inspected.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(p_operation_id::TEXT, 0)
    );
    v_now := pg_catalog.clock_timestamp();

    DELETE FROM public.widget_black_box_action_receipts AS receipts
    WHERE receipts.operation_id = p_operation_id
      AND receipts.expires_at <= v_now;

    SELECT receipts.*
    INTO v_receipt
    FROM public.widget_black_box_action_receipts AS receipts
    WHERE receipts.operation_id = p_operation_id
    FOR UPDATE OF receipts;

    IF FOUND THEN
      IF v_device.user_id IS DISTINCT FROM p_user_id
        OR v_receipt.device_id IS DISTINCT FROM p_device_id
        OR v_receipt.user_id IS DISTINCT FROM p_user_id
        OR v_receipt.entry_id IS DISTINCT FROM p_entry_id
        OR v_receipt.action IS DISTINCT FROM p_action
        OR v_receipt.origin_binding_generation IS DISTINCT FROM p_origin_binding_generation
      THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', FALSE,
          'status', 409,
          'code', 'OPERATION_ID_CONFLICT',
          'error', 'operationId is already bound to a different Widget action'
        );
      END IF;

      IF v_receipt.canonical_response IS NULL
        OR pg_catalog.jsonb_typeof(v_receipt.canonical_response) IS DISTINCT FROM 'object'
        OR pg_catalog.jsonb_typeof(v_receipt.canonical_response -> 'ok') IS DISTINCT FROM 'boolean'
        OR (v_receipt.canonical_response -> 'ok') IS DISTINCT FROM 'true'::JSONB
        OR pg_catalog.jsonb_typeof(v_receipt.canonical_response -> 'entryId') IS DISTINCT FROM 'string'
        OR (v_receipt.canonical_response ->> 'entryId') IS DISTINCT FROM v_receipt.entry_id::TEXT
        OR pg_catalog.jsonb_typeof(v_receipt.canonical_response -> 'action') IS DISTINCT FROM 'string'
        OR (v_receipt.canonical_response ->> 'action') IS DISTINCT FROM v_receipt.action
        OR (
          v_receipt.canonical_response ? 'operationId'
          AND (
            pg_catalog.jsonb_typeof(v_receipt.canonical_response -> 'operationId') IS DISTINCT FROM 'string'
            OR (v_receipt.canonical_response ->> 'operationId')
              IS DISTINCT FROM v_receipt.operation_id::TEXT
          )
        )
        OR (v_receipt.canonical_response ? 'status' AND (
          pg_catalog.jsonb_typeof(v_receipt.canonical_response->'status') IS DISTINCT FROM 'number'
          OR v_receipt.canonical_response->>'status' !~ '^2[0-9]{2}$'
        ))
        OR (v_receipt.canonical_response ? 'receiptOnly'
          AND v_receipt.canonical_response->'receiptOnly' IS DISTINCT FROM 'false'::JSONB)
        OR (v_receipt.canonical_response ? 'resolution'
          AND v_receipt.canonical_response->'resolution' IS DISTINCT FROM '"completed"'::JSONB)
      THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', FALSE,
          'status', 409,
          'code', 'RECEIPT_MALFORMED',
          'error', 'Receipt response is invalid',
          'operationId', v_receipt.operation_id
        );
      END IF;

      RETURN v_receipt.canonical_response || pg_catalog.jsonb_build_object(
        'ok', TRUE,
        'operationId', v_receipt.operation_id,
        'entryId', v_receipt.entry_id,
        'action', v_receipt.action
      );
    END IF;
  END IF;

  v_now := pg_catalog.clock_timestamp();

  IF v_device.user_id IS DISTINCT FROM p_user_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 401,
      'code', 'BINDING_MISMATCH',
      'error', 'Widget device belongs to another user'
    );
  END IF;

  IF v_device.revoked_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 401,
      'code', 'DEVICE_REVOKED',
      'error', 'Widget binding has been revoked'
    );
  END IF;

  IF v_device.expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 401,
      'code', 'TOKEN_EXPIRED',
      'error', 'Widget token has expired'
    );
  END IF;

  IF v_device.binding_generation IS DISTINCT FROM p_origin_binding_generation THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 409,
      'code', 'BINDING_GENERATION_MISMATCH',
      'error', 'Widget action originated from a stale binding generation'
    );
  END IF;

  IF p_action = 'read' THEN
    UPDATE public.black_box_entries AS entries
    SET is_read = TRUE
    WHERE entries.id = p_entry_id
      AND entries.user_id = p_user_id
      AND entries.deleted_at IS NULL
    RETURNING entries.* INTO v_entry;
  ELSE
    UPDATE public.black_box_entries AS entries
    SET
      is_completed = TRUE,
      completed_at = COALESCE(entries.completed_at, v_now)
    WHERE entries.id = p_entry_id
      AND entries.user_id = p_user_id
      AND entries.deleted_at IS NULL
    RETURNING entries.* INTO v_entry;
  END IF;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 404,
      'code', 'ENTRY_NOT_FOUND',
      'error', 'Black box entry not found for user'
    );
  END IF;

  v_result := pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'operationId', p_operation_id,
    'entryId', v_entry.id,
    'action', p_action,
    'isRead', v_entry.is_read,
    'isCompleted', v_entry.is_completed,
    'completedAt', v_entry.completed_at,
    'snoozeUntil', v_entry.snooze_until,
    'updatedAt', v_entry.updated_at
  );

  IF p_operation_id IS NOT NULL THEN
    INSERT INTO public.widget_black_box_action_receipts (
      device_id,
      operation_id,
      user_id,
      entry_id,
      action,
      origin_binding_generation,
      canonical_response,
      created_at,
      expires_at
    )
    VALUES (
      p_device_id,
      p_operation_id,
      p_user_id,
      p_entry_id,
      p_action,
      p_origin_binding_generation,
      v_result,
      v_now,
      v_now + INTERVAL '30 days'
    );
  END IF;

  RETURN v_result;
END;
$widget_black_box_action$;
$black_box_ack_ddl$;

  IF (SELECT pg_catalog.md5(pg_catalog.replace(p.prosrc, E'\r\n', E'\n'))
        FROM pg_catalog.pg_proc AS p WHERE p.oid = target)
      IS DISTINCT FROM 'cc5112444a1537fe1e0b0ce91903801f' THEN
    RAISE EXCEPTION 'Black-box action RPC postimage mismatch';
  END IF;
  COMMENT ON FUNCTION public.apply_widget_black_box_action(uuid,uuid,uuid,text,integer,uuid) IS
    'Atomically applies or replays one owner-bound Widget Gate action and returns its canonical operationId/action/entryId ACK.';
  NOTIFY pgrst, 'reload schema';
END
$gate_ack_convergence$;
COMMIT;
