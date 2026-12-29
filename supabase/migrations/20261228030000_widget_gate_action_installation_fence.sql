-- Settle a widget Gate action only for the installation that sent it.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.apply_widget_black_box_action_for_instance(
  p_user_id UUID, p_device_id UUID, p_entry_id UUID, p_action TEXT,
  p_origin_binding_generation INTEGER, p_operation_id UUID,
  p_instance_id UUID, p_activation_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $widget_gate_installation$
BEGIN
  -- Registration and removal lock the device, then the instance. Hold both
  -- locks until the existing atomic action and receipt transaction completes.
  PERFORM 1 FROM public.widget_devices AS device
  WHERE device.id = p_device_id AND device.user_id = p_user_id
    AND device.platform = 'android-widget' FOR UPDATE;
  IF FOUND THEN
    PERFORM 1 FROM public.widget_instances AS instance
    WHERE instance.id = p_instance_id AND instance.device_id = p_device_id
      AND instance.user_id = p_user_id AND instance.platform = 'android-widget'
      AND instance.binding_generation = p_origin_binding_generation
      AND instance.uninstalled_at IS NULL
      AND instance.activation_id IS NOT DISTINCT FROM p_activation_id
    FOR UPDATE;
    IF FOUND THEN
      RETURN public.apply_widget_black_box_action(p_user_id, p_device_id, p_entry_id,
        p_action, p_origin_binding_generation, p_operation_id);
    END IF;
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', FALSE, 'status', 409,
    'code', 'WIDGET_ACTIVATION_MISMATCH', 'error', 'Widget installation changed before the action was applied');
END;
$widget_gate_installation$;

REVOKE ALL ON FUNCTION public.apply_widget_black_box_action_for_instance(UUID, UUID, UUID, TEXT, INTEGER, UUID, UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_black_box_action_for_instance(UUID, UUID, UUID, TEXT, INTEGER, UUID, UUID, UUID)
  TO service_role;

COMMIT;
