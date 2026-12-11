-- Settle a single Android widget removal against the currently active binding.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.apply_widget_uninstall_instance(
  p_device_id UUID,
  p_user_id UUID,
  p_platform TEXT,
  p_installation_id TEXT,
  p_token_hash TEXT,
  p_secret_hash TEXT,
  p_binding_generation INTEGER,
  p_instance_id UUID,
  p_host_instance_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $widget_uninstall_settlement$
DECLARE
  v_device public.widget_devices%ROWTYPE;
  v_instance public.widget_instances%ROWTYPE;
  v_now TIMESTAMPTZ;
BEGIN
  -- Bind the device before the instance, matching the registration lock order.
  SELECT device.* INTO v_device
    FROM public.widget_devices AS device
    WHERE device.id = p_device_id
    FOR UPDATE;

  IF NOT FOUND
    OR v_device.user_id IS DISTINCT FROM p_user_id
    OR v_device.platform IS DISTINCT FROM p_platform
    OR v_device.installation_id IS DISTINCT FROM p_installation_id
    OR v_device.token_hash IS NULL
    OR v_device.token_hash IS DISTINCT FROM p_token_hash
    OR v_device.secret_hash IS DISTINCT FROM p_secret_hash
    OR v_device.binding_generation IS DISTINCT FROM p_binding_generation
    OR v_device.revoked_at IS NOT NULL
    OR v_device.expires_at <= pg_catalog.clock_timestamp()
  THEN
    RETURN pg_catalog.jsonb_build_object('status', 'stale_binding');
  END IF;

  SELECT instance.* INTO v_instance
    FROM public.widget_instances AS instance
    WHERE instance.id = p_instance_id
    FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'instance_not_found');
  END IF;
  IF v_instance.device_id IS DISTINCT FROM p_device_id
    OR v_instance.user_id IS DISTINCT FROM p_user_id
    OR v_instance.platform IS DISTINCT FROM p_platform
    OR v_instance.host_instance_id IS DISTINCT FROM p_host_instance_id
    OR v_instance.binding_generation IS DISTINCT FROM p_binding_generation
  THEN
    RETURN pg_catalog.jsonb_build_object('status', 'instance_conflict');
  END IF;
  IF v_instance.uninstalled_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_uninstalled');
  END IF;

  v_now := pg_catalog.clock_timestamp();
  UPDATE public.widget_instances
    SET uninstalled_at = v_now, updated_at = v_now
    WHERE id = p_instance_id;

  RETURN pg_catalog.jsonb_build_object('status', 'uninstalled');
END;
$widget_uninstall_settlement$;

REVOKE ALL ON FUNCTION public.apply_widget_uninstall_instance(UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_uninstall_instance(UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, TEXT)
  TO service_role;
COMMENT ON FUNCTION public.apply_widget_uninstall_instance(UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, TEXT) IS
  'Retires one widget instance after locking and checking the current device binding. Repeated requests preserve the first uninstall timestamp.';

COMMIT;
