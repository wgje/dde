-- Clear only the registration that produced a definitive FCM token rejection.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

CREATE OR REPLACE FUNCTION public.clear_widget_push_tokens_if_current(
  p_user_id uuid,
  p_candidates jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_count integer;
BEGIN
  IF p_user_id IS NULL OR jsonb_typeof(p_candidates) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_widget_push_token_cleanup_scope';
  END IF;

  IF jsonb_array_length(p_candidates) > 100 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'widget_push_token_cleanup_batch_too_large';
  END IF;

  UPDATE public.widget_devices AS device
     SET push_token = NULL
    FROM jsonb_to_recordset(p_candidates) AS candidate(
      device_id uuid, binding_generation integer, token_sha256 text
    )
   WHERE device.id = candidate.device_id
     AND device.user_id = p_user_id
     AND device.platform = 'android-widget'
     AND device.revoked_at IS NULL
     AND device.binding_generation = candidate.binding_generation
     AND device.push_token IS NOT NULL
     AND encode(sha256(convert_to(device.push_token, 'UTF8')), 'hex') = candidate.token_sha256;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.clear_widget_push_tokens_if_current(uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.clear_widget_push_tokens_if_current(uuid, jsonb)
  TO service_role;

COMMIT;
