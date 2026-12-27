BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

CREATE OR REPLACE FUNCTION public.finalize_widget_summary_binding_v2(
  p_device_id UUID,
  p_user_id UUID,
  p_platform TEXT,
  p_installation_id TEXT,
  p_secret_hash TEXT,
  p_token_hash TEXT,
  p_require_null_token_hash BOOLEAN,
  p_binding_generation INTEGER,
  p_capabilities JSONB,
  p_instance_id UUID,
  p_host_instance_id TEXT,
  p_push_token TEXT,
  p_expected_push_token TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $widget_summary_binding_finalize_v2$
DECLARE
  v_result JSONB;
  v_device public.widget_devices%ROWTYPE;
  v_now TIMESTAMPTZ;
  v_push_status TEXT;
  v_push_accepted_at TIMESTAMPTZ;
BEGIN
  -- Reuse the established device -> instance lock, authorization and touch
  -- contract. The outer function is one transaction, so a returned mismatch
  -- discards every write and a later token CAS exercises the same row locks.
  v_result := public.finalize_widget_summary_binding(
    p_device_id,
    p_user_id,
    p_platform,
    p_installation_id,
    p_secret_hash,
    p_token_hash,
    p_require_null_token_hash,
    p_binding_generation,
    p_capabilities,
    p_instance_id,
    p_host_instance_id
  );
  IF v_result->>'status' IS DISTINCT FROM 'matched' THEN
    RETURN v_result;
  END IF;

  IF p_push_token IS NULL THEN
    RETURN v_result;
  END IF;

  v_now := pg_catalog.clock_timestamp();
  IF p_push_token = ''
    OR pg_catalog.octet_length(p_push_token) > 4096
    OR p_push_token <> pg_catalog.btrim(p_push_token)
  THEN
    RETURN v_result || pg_catalog.jsonb_build_object('push_token_status', 'rejected');
  END IF;

  SELECT device.* INTO v_device
    FROM public.widget_devices AS device
    WHERE device.id = p_device_id
    FOR UPDATE;

  IF NOT FOUND
    OR v_device.revoked_at IS NOT NULL
    OR v_device.expires_at <= v_now
  THEN
    RETURN pg_catalog.jsonb_build_object('status', 'device_mismatch');
  END IF;

  IF v_device.push_token IS NOT DISTINCT FROM p_push_token THEN
    v_push_status := 'registered';
    v_push_accepted_at := v_now;
  ELSIF v_device.push_token IS NOT DISTINCT FROM p_expected_push_token THEN
    UPDATE public.widget_devices
      SET push_token = p_push_token,
          push_token_updated_at = v_now,
          updated_at = v_now
      WHERE id = p_device_id;
    v_push_status := 'registered';
    v_push_accepted_at := v_now;
  ELSE
    v_push_status := 'retryable_failure';
  END IF;

  RETURN v_result || pg_catalog.jsonb_build_object(
    'push_token_status', v_push_status,
    'push_token_accepted_at', v_push_accepted_at
  );
END;
$widget_summary_binding_finalize_v2$;

ALTER FUNCTION public.finalize_widget_summary_binding_v2(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, JSONB, UUID, TEXT, TEXT, TEXT)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.finalize_widget_summary_binding_v2(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, JSONB, UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.finalize_widget_summary_binding_v2(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, JSONB, UUID, TEXT, TEXT, TEXT)
  TO service_role;
COMMENT ON FUNCTION public.finalize_widget_summary_binding_v2(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, JSONB, UUID, TEXT, TEXT, TEXT) IS
  'Atomically finalizes the authorized widget binding and optionally commits a push-token preimage CAS; any binding mismatch leaves all rows unchanged.';

COMMIT;
