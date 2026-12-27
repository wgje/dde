-- Synthetic Supabase sandbox only. No production rows are read or changed.
BEGIN;
INSERT INTO auth.users (id) VALUES ('f1300000-0000-4000-8000-000000000001');
INSERT INTO public.widget_devices (
  id, user_id, platform, installation_id, token_hash, secret_hash,
  capabilities, binding_generation, expires_at, last_seen_at,
  last_bound_user_hash, updated_at
) VALUES (
  'f1300000-0000-4000-8000-000000000101',
  'f1300000-0000-4000-8000-000000000001',
  'android-widget',
  'synthetic-summary-finalize',
  repeat('a', 64),
  repeat('b', 64),
  '{"existing":true}'::jsonb,
  1,
  now() + INTERVAL '1 hour',
  '2026-12-14T00:00:00.000Z',
  repeat('c', 64),
  '2026-12-14T00:00:00.000Z'
);
INSERT INTO public.widget_instances (
  id, device_id, user_id, platform, host_instance_id, size_bucket,
  binding_generation, last_seen_at, updated_at
) VALUES (
  'f1300000-0000-4000-8000-000000000201',
  'f1300000-0000-4000-8000-000000000101',
  'f1300000-0000-4000-8000-000000000001',
  'android-widget',
  'synthetic-summary-host',
  '2x2',
  1,
  '2026-12-14T00:00:00.000Z',
  '2026-12-14T00:00:00.000Z'
);

DO $contract$
DECLARE
  routine REGPROCEDURE := 'public.finalize_widget_summary_binding(uuid,uuid,text,text,text,text,boolean,integer,jsonb,uuid,text)'::REGPROCEDURE;
  function_row RECORD;
BEGIN
  SELECT * INTO function_row FROM pg_catalog.pg_proc WHERE oid = routine;
  IF NOT FOUND
    OR NOT function_row.prosecdef
    OR function_row.proowner <> 'postgres'::regrole
    OR function_row.proconfig IS DISTINCT FROM ARRAY['search_path=""']::TEXT[]
  THEN
    RAISE EXCEPTION 'Widget summary finalizer security contract drifted';
  END IF;
  IF has_function_privilege('anon', routine, 'EXECUTE')
    OR has_function_privilege('authenticated', routine, 'EXECUTE')
    OR NOT has_function_privilege('service_role', routine, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'Widget summary finalizer must be restricted to service_role';
  END IF;
END;
$contract$;

DO $v2_contract$
DECLARE
  routine REGPROCEDURE := 'public.finalize_widget_summary_binding_v2(uuid,uuid,text,text,text,text,boolean,integer,jsonb,uuid,text,text,text)'::REGPROCEDURE;
  function_row RECORD;
BEGIN
  SELECT * INTO function_row FROM pg_catalog.pg_proc WHERE oid = routine;
  IF NOT FOUND
    OR NOT function_row.prosecdef
    OR function_row.proowner <> 'postgres'::regrole
    OR function_row.proconfig IS DISTINCT FROM ARRAY['search_path=""']::TEXT[]
  THEN
    RAISE EXCEPTION 'Widget summary push-token finalizer security contract drifted';
  END IF;
  IF has_function_privilege('anon', routine, 'EXECUTE')
    OR has_function_privilege('authenticated', routine, 'EXECUTE')
    OR NOT has_function_privilege('service_role', routine, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'Widget summary push-token finalizer must be restricted to service_role';
  END IF;
END;
$v2_contract$;

SET LOCAL ROLE service_role;
DO $behavior$
DECLARE
  device_id CONSTANT UUID := 'f1300000-0000-4000-8000-000000000101';
  instance_id CONSTANT UUID := 'f1300000-0000-4000-8000-000000000201';
  owner_id CONSTANT UUID := 'f1300000-0000-4000-8000-000000000001';
  token_hash CONSTANT TEXT := repeat('a', 64);
  secret_hash CONSTANT TEXT := repeat('b', 64);
  outcome TEXT;
  device_seen TIMESTAMPTZ;
  instance_seen TIMESTAMPTZ;
  device_capabilities JSONB;
  v_result JSONB;
BEGIN
  SELECT last_seen_at, capabilities INTO device_seen, device_capabilities
  FROM public.widget_devices WHERE id = device_id;
  SELECT last_seen_at INTO instance_seen
  FROM public.widget_instances WHERE id = instance_id;

  SELECT public.finalize_widget_summary_binding(
    device_id, owner_id, 'android-widget', 'synthetic-summary-finalize',
    secret_hash, repeat('d', 64), false, 1, '{"updated":true}'::jsonb,
    instance_id, 'synthetic-summary-host'
  ) INTO v_result;
  IF v_result->>'status' IS DISTINCT FROM 'device_mismatch' THEN
    RAISE EXCEPTION 'Wrong token hash must fail device validation: %', v_result;
  END IF;

  SELECT public.finalize_widget_summary_binding(
    device_id, owner_id, 'android-widget', 'synthetic-summary-finalize',
    secret_hash, token_hash, false, 1, '{"updated":true}'::jsonb,
    instance_id, 'synthetic-summary-host'
  ) INTO v_result;
  IF v_result->>'status' IS DISTINCT FROM 'matched' THEN
    RAISE EXCEPTION 'Active binding should finalize atomically: %', v_result;
  END IF;

  IF (SELECT last_seen_at FROM public.widget_devices WHERE id = device_id) <= device_seen
    OR (SELECT capabilities FROM public.widget_devices WHERE id = device_id) IS DISTINCT FROM '{"updated":true}'::jsonb
    OR (SELECT last_seen_at FROM public.widget_instances WHERE id = instance_id) <= instance_seen
  THEN
    RAISE EXCEPTION 'Matched finalization did not update both rows';
  END IF;

  UPDATE public.widget_instances SET uninstalled_at = now() WHERE id = instance_id;
  SELECT last_seen_at, capabilities INTO device_seen, device_capabilities
  FROM public.widget_devices WHERE id = device_id;
  SELECT last_seen_at INTO instance_seen
  FROM public.widget_instances WHERE id = instance_id;

  SELECT public.finalize_widget_summary_binding(
    device_id, owner_id, 'android-widget', 'synthetic-summary-finalize',
    secret_hash, token_hash, false, 1, '{"shouldNotWrite":true}'::jsonb,
    instance_id, 'synthetic-summary-host'
  ) INTO v_result;
  IF v_result->>'status' IS DISTINCT FROM 'instance_mismatch' THEN
    RAISE EXCEPTION 'Uninstalled instance must fail after device lock: %', v_result;
  END IF;
  IF (SELECT last_seen_at FROM public.widget_devices WHERE id = device_id) IS DISTINCT FROM device_seen
    OR (SELECT capabilities FROM public.widget_devices WHERE id = device_id) IS DISTINCT FROM device_capabilities
    OR (SELECT last_seen_at FROM public.widget_instances WHERE id = instance_id) IS DISTINCT FROM instance_seen
  THEN
    RAISE EXCEPTION 'Instance mismatch committed a partial device touch';
  END IF;

  UPDATE public.widget_instances SET uninstalled_at = NULL WHERE id = instance_id;
  UPDATE public.widget_devices SET revoked_at = now(), expires_at = now() WHERE id = device_id;
  SELECT last_seen_at INTO instance_seen
  FROM public.widget_instances WHERE id = instance_id;
  SELECT public.finalize_widget_summary_binding(
    device_id, owner_id, 'android-widget', 'synthetic-summary-finalize',
    secret_hash, token_hash, false, 1, '{"shouldNotWrite":true}'::jsonb,
    instance_id, 'synthetic-summary-host'
  ) INTO v_result;
  IF v_result->>'status' IS DISTINCT FROM 'device_mismatch'
    OR (SELECT last_seen_at FROM public.widget_instances WHERE id = instance_id) IS DISTINCT FROM instance_seen
  THEN
    RAISE EXCEPTION 'Revoked device must fail without touching its instance';
  END IF;

  UPDATE public.widget_devices
  SET revoked_at = NULL, expires_at = now() + INTERVAL '1 hour', token_hash = NULL
  WHERE id = device_id;
  SELECT public.finalize_widget_summary_binding(
    device_id, owner_id, 'android-widget', 'synthetic-summary-finalize',
    secret_hash, NULL, true, 1, '{"legacy":true}'::jsonb,
    instance_id, 'synthetic-summary-host'
  ) INTO v_result;
  IF v_result->>'status' IS DISTINCT FROM 'matched' THEN
    RAISE EXCEPTION 'Active legacy binding should finalize with null token_hash fence: %', v_result;
  END IF;

  UPDATE public.widget_devices SET token_hash = repeat('e', 64) WHERE id = device_id;
  SELECT public.finalize_widget_summary_binding(
    device_id, owner_id, 'android-widget', 'synthetic-summary-finalize',
    secret_hash, NULL, true, 1, '{"legacy":true}'::jsonb,
    instance_id, 'synthetic-summary-host'
  ) INTO v_result;
  IF v_result->>'status' IS DISTINCT FROM 'device_mismatch' THEN
    RAISE EXCEPTION 'Legacy request must not match a replacement token_hash: %', v_result;
  END IF;

  UPDATE public.widget_devices
  SET token_hash = repeat('e', 64), push_token = NULL, push_token_updated_at = NULL,
      revoked_at = NULL, expires_at = now() + INTERVAL '1 hour'
  WHERE id = device_id;

  SELECT public.finalize_widget_summary_binding_v2(
    device_id, owner_id, 'android-widget', 'synthetic-summary-finalize',
    secret_hash, repeat('e', 64), false, 1, '{"push":true}'::jsonb,
    instance_id, 'synthetic-summary-host', 'synthetic-token-1', NULL
  ) INTO v_result;
  IF v_result->>'status' IS DISTINCT FROM 'matched'
    OR v_result->>'push_token_status' IS DISTINCT FROM 'registered'
    OR v_result->>'push_token_accepted_at' IS NULL
    OR (SELECT push_token FROM public.widget_devices WHERE id = device_id) IS DISTINCT FROM 'synthetic-token-1'
  THEN
    RAISE EXCEPTION 'Initial push token CAS should commit with the matched binding: %', v_result;
  END IF;

  SELECT public.finalize_widget_summary_binding_v2(
    device_id, owner_id, 'android-widget', 'synthetic-summary-finalize',
    secret_hash, repeat('e', 64), false, 1, '{"push":true}'::jsonb,
    instance_id, 'synthetic-summary-host', 'synthetic-token-2', 'synthetic-token-1'
  ) INTO v_result;
  IF v_result->>'push_token_status' IS DISTINCT FROM 'registered'
    OR (SELECT push_token FROM public.widget_devices WHERE id = device_id) IS DISTINCT FROM 'synthetic-token-2'
  THEN
    RAISE EXCEPTION 'Matching push token preimage should advance the token: %', v_result;
  END IF;

  SELECT public.finalize_widget_summary_binding_v2(
    device_id, owner_id, 'android-widget', 'synthetic-summary-finalize',
    secret_hash, repeat('e', 64), false, 1, '{"push":true}'::jsonb,
    instance_id, 'synthetic-summary-host', 'synthetic-token-3', 'synthetic-token-1'
  ) INTO v_result;
  IF v_result->>'status' IS DISTINCT FROM 'matched'
    OR v_result->>'push_token_status' IS DISTINCT FROM 'retryable_failure'
    OR (SELECT push_token FROM public.widget_devices WHERE id = device_id) IS DISTINCT FROM 'synthetic-token-2'
  THEN
    RAISE EXCEPTION 'Stale push token preimage must not overwrite a newer token: %', v_result;
  END IF;

  UPDATE public.widget_instances SET uninstalled_at = now() WHERE id = instance_id;
  SELECT public.finalize_widget_summary_binding_v2(
    device_id, owner_id, 'android-widget', 'synthetic-summary-finalize',
    secret_hash, repeat('e', 64), false, 1, '{"push":true}'::jsonb,
    instance_id, 'synthetic-summary-host', 'synthetic-token-4', 'synthetic-token-2'
  ) INTO v_result;
  IF v_result->>'status' IS DISTINCT FROM 'instance_mismatch'
    OR (SELECT push_token FROM public.widget_devices WHERE id = device_id) IS DISTINCT FROM 'synthetic-token-2'
  THEN
    RAISE EXCEPTION 'Instance mismatch must roll back the companion push token write: %', v_result;
  END IF;
END;
$behavior$;
ROLLBACK;
