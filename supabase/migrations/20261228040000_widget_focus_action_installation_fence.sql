-- Keep instance validation and Focus action settlement in one transaction.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.apply_widget_focus_action_for_instance(
  p_user_id UUID, p_device_id UUID, p_binding_generation INTEGER,
  p_operation_id UUID, p_action TEXT, p_task_id UUID, p_wait_minutes INTEGER,
  p_focus_session_id UUID, p_expected_updated_at TIMESTAMPTZ,
  p_next_session_state JSONB, p_action_result JSONB, p_action_now TIMESTAMPTZ,
  p_task_patch_id UUID, p_task_patch_kind TEXT, p_task_patch_wait_minutes INTEGER,
  p_instance_id UUID, p_activation_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $widget_focus_installation$
BEGIN
  -- Registration and removal use the same device-to-instance lock order.
  PERFORM 1 FROM public.widget_devices AS device
    WHERE device.id = p_device_id AND device.user_id = p_user_id
      AND device.platform = 'android-widget'
    FOR UPDATE;
  IF FOUND THEN
    PERFORM 1 FROM public.widget_instances AS instance
      WHERE instance.id = p_instance_id AND instance.device_id = p_device_id
        AND instance.user_id = p_user_id AND instance.platform = 'android-widget'
        AND instance.binding_generation = p_binding_generation
        AND instance.uninstalled_at IS NULL
        AND instance.activation_id IS NOT DISTINCT FROM p_activation_id
      FOR UPDATE;
    IF FOUND THEN
      RETURN public.apply_widget_focus_action(p_user_id, p_device_id, p_binding_generation,
        p_operation_id, p_action, p_task_id, p_wait_minutes, TRUE,
        p_focus_session_id, p_expected_updated_at, p_next_session_state, p_action_result,
        p_action_now, p_task_patch_id, p_task_patch_kind, p_task_patch_wait_minutes);
    END IF;
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', FALSE, 'status', 409,
    'code', 'WIDGET_ACTIVATION_MISMATCH', 'error', 'Widget installation changed before the Focus action was applied');
END;
$widget_focus_installation$;

REVOKE ALL ON FUNCTION public.apply_widget_focus_action_for_instance(UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, UUID, TIMESTAMPTZ, JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER, UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_focus_action_for_instance(UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, UUID, TIMESTAMPTZ, JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER, UUID, UUID)
  TO service_role;

COMMIT;
