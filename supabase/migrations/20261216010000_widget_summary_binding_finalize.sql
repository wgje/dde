-- Atomically validate and touch the complete widget-summary binding snapshot.
-- The Edge handler previously performed independent device and instance CAS
-- updates. A device-only revoke (or token expiry change) committed between
-- those round-trips could therefore return a summary after the binding had
-- already been revoked. This RPC makes the complete authorization decision
-- and both touches one transaction under the existing device -> instance lock
-- order used by registration and uninstall settlement.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

CREATE OR REPLACE FUNCTION public.finalize_widget_summary_binding(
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
  p_host_instance_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $widget_summary_binding_finalize$
DECLARE
  v_device public.widget_devices%ROWTYPE;
  v_instance public.widget_instances%ROWTYPE;
  v_now TIMESTAMPTZ;
BEGIN
  -- Match the global writer lock order: device row, then instance row.
  SELECT device.* INTO v_device
    FROM public.widget_devices AS device
    WHERE device.id = p_device_id
    FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'device_mismatch');
  END IF;

  v_now := pg_catalog.clock_timestamp();
  IF v_device.user_id IS DISTINCT FROM p_user_id
    OR v_device.platform IS DISTINCT FROM p_platform
    OR v_device.installation_id IS DISTINCT FROM p_installation_id
    OR v_device.secret_hash IS DISTINCT FROM p_secret_hash
    OR v_device.binding_generation IS DISTINCT FROM p_binding_generation
    OR v_device.revoked_at IS NOT NULL
    OR v_device.expires_at <= v_now
    OR p_require_null_token_hash IS NULL
    OR (p_require_null_token_hash AND v_device.token_hash IS NOT NULL)
    OR (
      NOT p_require_null_token_hash
      AND (
        p_token_hash IS NULL
        OR v_device.token_hash IS DISTINCT FROM p_token_hash
      )
    )
    OR p_capabilities IS NULL
  THEN
    RETURN pg_catalog.jsonb_build_object('status', 'device_mismatch');
  END IF;

  SELECT instance.* INTO v_instance
    FROM public.widget_instances AS instance
    WHERE instance.id = p_instance_id
      AND instance.device_id = p_device_id
    FOR UPDATE;

  IF NOT FOUND
    OR v_instance.device_id IS DISTINCT FROM p_device_id
    OR v_instance.user_id IS DISTINCT FROM p_user_id
    OR v_instance.platform IS DISTINCT FROM p_platform
    OR v_instance.host_instance_id IS DISTINCT FROM p_host_instance_id
    OR v_instance.binding_generation IS DISTINCT FROM p_binding_generation
    OR v_instance.uninstalled_at IS NOT NULL
  THEN
    RETURN pg_catalog.jsonb_build_object('status', 'instance_mismatch');
  END IF;

  -- Row-lock waits can cross the token expiry boundary. Re-evaluate the
  -- locked device at the actual commit decision point.
  v_now := pg_catalog.clock_timestamp();
  IF v_device.revoked_at IS NOT NULL OR v_device.expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object('status', 'device_mismatch');
  END IF;

  UPDATE public.widget_devices
    SET last_seen_at = v_now,
        updated_at = v_now,
        capabilities = p_capabilities
    WHERE id = p_device_id;

  UPDATE public.widget_instances
    SET last_seen_at = v_now,
        updated_at = v_now
    WHERE id = p_instance_id;

  RETURN pg_catalog.jsonb_build_object('status', 'matched');
END;
$widget_summary_binding_finalize$;

ALTER FUNCTION public.finalize_widget_summary_binding(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, JSONB, UUID, TEXT)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.finalize_widget_summary_binding(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, JSONB, UUID, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.finalize_widget_summary_binding(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, JSONB, UUID, TEXT)
  TO service_role;
COMMENT ON FUNCTION public.finalize_widget_summary_binding(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, JSONB, UUID, TEXT) IS
  'Atomically revalidates the authorized widget device and instance snapshots, then touches both rows or returns a structured mismatch without partial writes.';

COMMIT;
