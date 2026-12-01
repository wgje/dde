-- Single-device sync RPC canary authorization.
-- Default deny: no rows means every client remains on the deferred/local path.
CREATE TABLE IF NOT EXISTS public.sync_rpc_canary_devices (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  installation_id text NOT NULL CHECK (char_length(installation_id) BETWEEN 1 AND 200),
  enabled boolean NOT NULL DEFAULT true,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, installation_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS sync_rpc_canary_single_enabled_device_idx
  ON public.sync_rpc_canary_devices ((enabled))
  WHERE enabled;

ALTER TABLE public.sync_rpc_canary_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_rpc_canary_devices FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.sync_rpc_canary_devices FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.sync_rpc_canary_devices TO authenticated;

DROP POLICY IF EXISTS sync_rpc_canary_devices_owner_read ON public.sync_rpc_canary_devices;
CREATE POLICY sync_rpc_canary_devices_owner_read
  ON public.sync_rpc_canary_devices
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.sync_assert_rpc_canary_authorized(p_payload jsonb)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_installation_id text := NULLIF(p_payload ->> 'client_installation_id', '');
BEGIN
  IF auth.uid() IS NULL OR v_installation_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.sync_rpc_canary_devices
     WHERE user_id = auth.uid()
       AND installation_id = v_installation_id
       AND enabled
       AND (expires_at IS NULL OR expires_at > now())
  ) THEN
    RAISE EXCEPTION 'sync_rpc_canary_not_authorized' USING ERRCODE = '42501';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_assert_rpc_canary_authorized(jsonb) FROM PUBLIC, anon;

DO $migration$
DECLARE
  v_name text;
  v_oid regprocedure;
  v_definition text;
  v_guard text := E'BEGIN\n  PERFORM public.sync_assert_rpc_canary_authorized(payload);';
  v_targets text[] := ARRAY[
    'sync_upsert_task', 'sync_upsert_connection', 'sync_upsert_blackbox_entry', 'sync_upsert_project',
    'sync_delete_project', 'sync_delete_tasks', 'sync_upsert_focus_session',
    'sync_upsert_routine_task', 'sync_increment_routine_completion',
    'sync_upsert_user_preferences', 'sync_apply_offline_command'
  ];
BEGIN
  FOREACH v_name IN ARRAY v_targets LOOP
    v_oid := to_regprocedure(format('public.%I(jsonb)', v_name));
    IF v_oid IS NULL THEN
      RAISE EXCEPTION 'required canary mutation RPC missing: %', v_name;
    END IF;
    v_definition := pg_get_functiondef(v_oid);
    IF position('sync_assert_rpc_canary_authorized(payload)' IN v_definition) > 0 THEN
      CONTINUE;
    END IF;
    IF position('BEGIN' IN upper(v_definition)) = 0 THEN
      RAISE EXCEPTION 'could not locate PL/pgSQL body for canary mutation RPC: %', v_name;
    END IF;
    v_definition := regexp_replace(v_definition, '\mBEGIN\M', v_guard, 1, 1, 'i');
    EXECUTE v_definition;
  END LOOP;
END;
$migration$;

CREATE OR REPLACE FUNCTION public.sync_check_protocol_for_installation(p_installation_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_min integer;
  v_epoch bigint;
  v_capabilities jsonb;
  v_canary boolean := false;
BEGIN
  SELECT min_protocol_version, deployment_epoch, capabilities
    INTO v_min, v_epoch, v_capabilities
    FROM public.sync_protocol_state
    WHERE scope = 'global';

  IF p_installation_id IS NOT NULL AND auth.uid() IS NOT NULL THEN
    SELECT true INTO v_canary
      FROM public.sync_rpc_canary_devices
     WHERE user_id = auth.uid()
       AND installation_id = p_installation_id
       AND enabled
       AND (expires_at IS NULL OR expires_at > now())
     LIMIT 1;
  END IF;

  RETURN jsonb_build_object(
    'minProtocolVersion', COALESCE(v_min, 1),
    'deploymentEpoch', COALESCE(v_epoch, 0),
    'capabilities', CASE
      WHEN jsonb_typeof(COALESCE(v_capabilities, '[]'::jsonb)) = 'array'
        THEN COALESCE(v_capabilities, '[]'::jsonb)
      ELSE '[]'::jsonb
    END,
    'rpcCanaryEnabled', COALESCE(v_canary, false)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_check_protocol() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_check_protocol_for_installation(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_check_protocol() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_check_protocol_for_installation(text) TO authenticated;

COMMENT ON TABLE public.sync_rpc_canary_devices IS
  'Owner-scoped, default-deny single-device allowlist for staged sync RPC rollout.';
COMMENT ON FUNCTION public.sync_check_protocol_for_installation(text) IS
  'Returns protocol capabilities and owner-scoped canary authorization for one installation.';
