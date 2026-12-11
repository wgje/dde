-- Atomic Widget device + instance registration with explicit-rotate sibling
-- generation promotion.
-- Edge validates JWT owner, capabilities, limits and payload shape. This RPC
-- owns the durable device CAS + instance upsert + eligible sibling promotion
-- in one transaction. Legacy validated owner transfer and same-ID
-- rebind/reactivation behavior are preserved.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

CREATE OR REPLACE FUNCTION public.apply_widget_register_binding(
  p_user_id UUID,
  p_device_patch JSONB,
  p_observed_device JSONB,
  p_instance JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $apply_widget_register_binding$
DECLARE
  v_now TIMESTAMPTZ;
  v_action TEXT;
  v_device_id UUID;
  v_platform TEXT;
  v_installation_id TEXT;
  v_secret_hash TEXT;
  v_token_hash TEXT;
  v_patch_generation INTEGER;
  v_expires_at TIMESTAMPTZ;
  v_push_token TEXT;
  v_push_token_present BOOLEAN;
  v_capabilities JSONB;
  v_last_bound_user_hash TEXT;
  v_observed_id UUID;
  v_observed_user_id UUID;
  v_observed_platform TEXT;
  v_observed_installation_id TEXT;
  v_observed_generation INTEGER;
  v_observed_token_hash TEXT;
  v_observed_secret_hash TEXT;
  v_observed_revoked_at TIMESTAMPTZ;
  v_observed_expires_at TIMESTAMPTZ;
  v_instance_id UUID;
  v_instance_host_instance_id TEXT;
  v_instance_size_bucket TEXT;
  v_instance_config_scope TEXT;
  v_instance_privacy_mode TEXT;
  v_instance_generation INTEGER;
  v_device public.widget_devices%ROWTYPE;
  v_installation_owner public.widget_devices%ROWTYPE;
  v_instance public.widget_instances%ROWTYPE;
  v_instance_found BOOLEAN;
  v_device_found BOOLEAN;
  v_generation INTEGER;
  v_previous_generation INTEGER;
  v_sibling_promotion_eligible BOOLEAN := FALSE;
  v_instance_id_result UUID;
  v_keys TEXT[];
  v_allowed TEXT[];
BEGIN
  v_now := pg_catalog.clock_timestamp();
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_OWNER' USING ERRCODE = '22023';
  END IF;
  IF p_device_patch IS NULL OR pg_catalog.jsonb_typeof(p_device_patch) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_DEVICE_PATCH' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.array_agg(key) INTO v_keys FROM pg_catalog.jsonb_object_keys(p_device_patch) AS key;
  v_allowed := ARRAY[
    'action','id','user_id','platform','installation_id','secret_hash','token_hash',
    'capabilities','binding_generation','expires_at','last_bound_user_hash','push_token'
  ];
  IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_keys) AS key WHERE key <> ALL(v_allowed)) THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_UNKNOWN_DEVICE_FIELD' USING ERRCODE = '22023';
  END IF;

  v_action := p_device_patch->>'action';
  IF v_action IS NULL OR v_action NOT IN ('register', 'rotate') THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_ACTION' USING ERRCODE = '22023';
  END IF;
  IF NULLIF(p_device_patch->>'user_id', '')::UUID IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_OWNER_PATCH_MISMATCH' USING ERRCODE = '22023';
  END IF;
  IF NOT (p_device_patch ? 'binding_generation') THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_PATCH_GENERATION_REQUIRED' USING ERRCODE = '22023';
  END IF;

  v_device_id := NULLIF(p_device_patch->>'id', '')::UUID;
  v_platform := NULLIF(p_device_patch->>'platform', '');
  v_installation_id := NULLIF(p_device_patch->>'installation_id', '');
  v_secret_hash := NULLIF(p_device_patch->>'secret_hash', '');
  v_token_hash := NULLIF(p_device_patch->>'token_hash', '');
  v_patch_generation := NULLIF(p_device_patch->>'binding_generation', '')::INTEGER;
  v_expires_at := NULLIF(p_device_patch->>'expires_at', '')::TIMESTAMPTZ;
  v_capabilities := p_device_patch->'capabilities';
  v_last_bound_user_hash := NULLIF(p_device_patch->>'last_bound_user_hash', '');
  v_push_token_present := p_device_patch ? 'push_token';
  v_push_token := p_device_patch->>'push_token';

  IF v_device_id IS NULL OR v_platform IS DISTINCT FROM 'android-widget'
    OR v_installation_id IS NULL OR pg_catalog.length(v_installation_id) > 128
    OR v_secret_hash IS NULL OR v_secret_hash !~ '^[0-9a-f]{64}$'
    OR v_token_hash IS NULL OR v_token_hash !~ '^[0-9a-f]{64}$'
    OR v_patch_generation IS NULL OR v_patch_generation < 1
    OR v_expires_at IS NULL OR v_expires_at <= v_now
    OR v_capabilities IS NULL OR pg_catalog.jsonb_typeof(v_capabilities) IS DISTINCT FROM 'object'
    OR v_last_bound_user_hash IS NULL OR v_last_bound_user_hash !~ '^[0-9a-f]{64}$'
  THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_DEVICE_FIELDS' USING ERRCODE = '22023';
  END IF;
  IF v_push_token_present AND v_push_token IS NOT NULL
    AND (pg_catalog.length(v_push_token) = 0 OR pg_catalog.length(v_push_token) > 4096)
  THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_PUSH_TOKEN' USING ERRCODE = '22023';
  END IF;

  IF p_instance IS NOT NULL THEN
    IF pg_catalog.jsonb_typeof(p_instance) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_INSTANCE' USING ERRCODE = '22023';
    END IF;
    SELECT pg_catalog.array_agg(key) INTO v_keys FROM pg_catalog.jsonb_object_keys(p_instance) AS key;
    v_allowed := ARRAY['id','host_instance_id','size_bucket','config_scope','privacy_mode','binding_generation'];
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_keys) AS key WHERE key <> ALL(v_allowed)) THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_UNKNOWN_INSTANCE_FIELD' USING ERRCODE = '22023';
    END IF;
    IF NOT (p_instance ? 'id')
      OR NOT (p_instance ? 'host_instance_id')
      OR NOT (p_instance ? 'size_bucket')
      OR NOT (p_instance ? 'config_scope')
      OR NOT (p_instance ? 'privacy_mode')
      OR NOT (p_instance ? 'binding_generation')
    THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INCOMPLETE_INSTANCE' USING ERRCODE = '22023';
    END IF;
    v_instance_id := NULLIF(p_instance->>'id', '')::UUID;
    v_instance_host_instance_id := NULLIF(p_instance->>'host_instance_id', '');
    v_instance_size_bucket := NULLIF(p_instance->>'size_bucket', '');
    v_instance_config_scope := NULLIF(p_instance->>'config_scope', '');
    v_instance_privacy_mode := NULLIF(p_instance->>'privacy_mode', '');
    v_instance_generation := NULLIF(p_instance->>'binding_generation', '')::INTEGER;
    IF v_instance_id IS NULL
      OR v_instance_host_instance_id IS NULL OR pg_catalog.length(v_instance_host_instance_id) > 128
      OR v_instance_size_bucket IS NULL OR pg_catalog.length(v_instance_size_bucket) > 32
      OR v_instance_config_scope IS DISTINCT FROM 'global-summary'
      OR v_instance_privacy_mode IS DISTINCT FROM 'minimal'
      OR v_instance_generation IS NULL OR v_instance_generation < 1
    THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_INSTANCE_FIELDS' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF p_observed_device IS NOT NULL THEN
    IF pg_catalog.jsonb_typeof(p_observed_device) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_OBSERVED_DEVICE' USING ERRCODE = '22023';
    END IF;
    SELECT pg_catalog.array_agg(key) INTO v_keys FROM pg_catalog.jsonb_object_keys(p_observed_device) AS key;
    v_allowed := ARRAY[
      'id','user_id','platform','installation_id','binding_generation','token_hash',
      'secret_hash','revoked_at','expires_at'
    ];
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_keys) AS key WHERE key <> ALL(v_allowed)) THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_UNKNOWN_OBSERVED_FIELD' USING ERRCODE = '22023';
    END IF;
    IF NOT (p_observed_device ? 'id')
      OR NOT (p_observed_device ? 'user_id')
      OR NOT (p_observed_device ? 'platform')
      OR NOT (p_observed_device ? 'installation_id')
      OR NOT (p_observed_device ? 'binding_generation')
      OR NOT (p_observed_device ? 'token_hash')
      OR NOT (p_observed_device ? 'secret_hash')
      OR NOT (p_observed_device ? 'revoked_at')
      OR NOT (p_observed_device ? 'expires_at')
    THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INCOMPLETE_OBSERVED_DEVICE' USING ERRCODE = '22023';
    END IF;
    v_observed_id := NULLIF(p_observed_device->>'id', '')::UUID;
    v_observed_user_id := NULLIF(p_observed_device->>'user_id', '')::UUID;
    v_observed_platform := NULLIF(p_observed_device->>'platform', '');
    v_observed_installation_id := NULLIF(p_observed_device->>'installation_id', '');
    v_observed_generation := NULLIF(p_observed_device->>'binding_generation', '')::INTEGER;
    v_observed_token_hash := NULLIF(p_observed_device->>'token_hash', '');
    v_observed_secret_hash := NULLIF(p_observed_device->>'secret_hash', '');
    v_observed_revoked_at := NULLIF(p_observed_device->>'revoked_at', '')::TIMESTAMPTZ;
    v_observed_expires_at := NULLIF(p_observed_device->>'expires_at', '')::TIMESTAMPTZ;
    IF v_observed_id IS NULL OR v_observed_user_id IS NULL
      OR v_observed_generation IS NULL OR v_observed_generation < 1
      OR v_observed_installation_id IS NULL OR v_observed_platform IS NULL
      OR v_observed_secret_hash IS NULL OR v_observed_expires_at IS NULL
    THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INCOMPLETE_OBSERVED_DEVICE' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Global lock order: installation namespace -> device namespace -> rows.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-installation:' || v_platform || ':' || v_installation_id, 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-device:' || v_device_id::TEXT, 0)
  );

  SELECT devices.* INTO v_installation_owner
  FROM public.widget_devices AS devices
  WHERE devices.platform = v_platform AND devices.installation_id = v_installation_id
  FOR UPDATE;
  IF v_installation_owner.id IS NOT NULL AND v_installation_owner.id IS DISTINCT FROM v_device_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTALLATION_IDENTITY_CONFLICT',
      'error', 'installationId is already bound to a different device'
    );
  END IF;

  SELECT devices.* INTO v_device
  FROM public.widget_devices AS devices
  WHERE devices.id = v_device_id
  FOR UPDATE;
  v_device_found := FOUND;

  -- Row-lock waits can consume the patch TTL after the advisory locks. The
  -- clock is refreshed only now, and FOUND above is preserved separately.
  v_now := pg_catalog.clock_timestamp();
  IF v_expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_PATCH_EXPIRED',
      'error', 'Widget registration patch expired while waiting for its identity row lock'
    );
  END IF;

  IF v_device_found THEN
    IF p_observed_device IS NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_STALE',
        'error', 'Existing device requires an observed generation and identity'
      );
    END IF;
    IF v_device.id IS DISTINCT FROM v_observed_id
      OR v_device.user_id IS DISTINCT FROM v_observed_user_id
      OR v_device.platform IS DISTINCT FROM v_observed_platform
      OR v_device.installation_id IS DISTINCT FROM v_observed_installation_id
      OR v_device.binding_generation IS DISTINCT FROM v_observed_generation
      OR v_device.token_hash IS DISTINCT FROM v_observed_token_hash
      OR v_device.secret_hash IS DISTINCT FROM v_observed_secret_hash
      OR v_device.revoked_at IS DISTINCT FROM v_observed_revoked_at
      OR v_device.expires_at IS DISTINCT FROM v_observed_expires_at
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_STALE',
        'error', 'Observed widget device identity is stale'
      );
    END IF;
    IF v_device.platform IS DISTINCT FROM v_platform
      OR v_device.installation_id IS DISTINCT FROM v_installation_id
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTALLATION_IDENTITY_CONFLICT',
        'error', 'Patch installation identity does not match the locked device'
      );
    END IF;
    IF v_device.user_id IS DISTINCT FROM p_user_id
      AND v_device.secret_hash IS DISTINCT FROM v_secret_hash
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_OWNER_CONFLICT',
        'error', 'Observed device belongs to another owner without matching secret proof'
      );
    END IF;

    v_previous_generation := v_device.binding_generation;
    v_sibling_promotion_eligible :=
      v_device.user_id = p_user_id
      AND v_device.revoked_at IS NULL
      AND v_device.expires_at > v_now
      AND v_secret_hash = v_device.secret_hash;

    IF v_action = 'rotate' THEN
      v_generation := v_device.binding_generation + 1;
    ELSE
      IF v_device.user_id IS DISTINCT FROM p_user_id
        OR v_device.secret_hash IS DISTINCT FROM v_secret_hash
        OR v_device.revoked_at IS NOT NULL
        OR v_device.expires_at <= v_now
      THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_ROTATION_REQUIRED',
          'error', 'Register requires rotation for owner, secret, revocation or expiry evidence'
        );
      END IF;
      v_generation := v_device.binding_generation;
    END IF;
  ELSE
    IF p_observed_device IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_STALE',
        'error', 'Observed device no longer exists'
      );
    END IF;
    v_generation := 1;
  END IF;

  IF v_generation < 1 OR v_generation > 2147483647 THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_GENERATION_OVERFLOW' USING ERRCODE = '22023';
  END IF;
  IF v_patch_generation IS DISTINCT FROM v_generation THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_GENERATION_CONFLICT',
      'error', 'Patch generation does not match the action-derived generation'
    );
  END IF;
  IF v_instance_generation IS NOT NULL AND v_instance_generation IS DISTINCT FROM v_generation THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTANCE_GENERATION_MISMATCH',
      'error', 'Instance generation does not match device generation'
    );
  END IF;

  IF v_device.id IS NOT NULL AND p_instance IS NOT NULL THEN
    SELECT instances.* INTO v_instance
    FROM public.widget_instances AS instances
    WHERE instances.device_id = v_device_id AND instances.host_instance_id = v_instance_host_instance_id
    FOR UPDATE;
    v_instance_found := FOUND;
    IF v_instance_found AND v_instance.id IS DISTINCT FROM v_instance_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTANCE_IDENTITY_CONFLICT',
        'error', 'hostInstanceId is already bound to a different instance id'
      );
    END IF;
  END IF;

  IF v_device.id IS NULL THEN
    INSERT INTO public.widget_devices (
      id, user_id, platform, installation_id, push_token, push_token_updated_at,
      secret_hash, token_hash, capabilities, binding_generation, expires_at,
      last_seen_at, last_bound_user_hash, revoked_at, revoke_reason, updated_at
    ) VALUES (
      v_device_id, p_user_id, v_platform, v_installation_id, v_push_token,
      CASE WHEN v_push_token_present THEN v_now ELSE NULL END, v_secret_hash,
      v_token_hash, v_capabilities, v_generation, v_expires_at, v_now,
      v_last_bound_user_hash, NULL, NULL, v_now
    ) RETURNING * INTO v_device;
  ELSE
    UPDATE public.widget_devices AS devices
    SET user_id = p_user_id,
        secret_hash = v_secret_hash,
        token_hash = v_token_hash,
        capabilities = v_capabilities,
        binding_generation = v_generation,
        expires_at = v_expires_at,
        last_seen_at = v_now,
        last_bound_user_hash = v_last_bound_user_hash,
        revoked_at = NULL,
        revoke_reason = NULL,
        push_token = CASE WHEN v_push_token_present THEN v_push_token ELSE devices.push_token END,
        push_token_updated_at = CASE WHEN v_push_token_present THEN v_now ELSE devices.push_token_updated_at END,
        updated_at = v_now
    WHERE devices.id = v_device_id
    RETURNING * INTO v_device;
  END IF;

  -- Explicit rotate only: promote active same-owner siblings from the exact
  -- previous generation. The prior device binding must have been active
  -- (unrevoked and unexpired). Require the caller's submitted secret to
  -- match the locked device and the owner to remain the same. Reviving or
  -- replacing a device binding never promotes sibling instances.
  IF v_action = 'rotate' AND v_device_found AND v_sibling_promotion_eligible THEN
    UPDATE public.widget_instances AS instances
    SET binding_generation = v_generation,
        updated_at = v_now
    WHERE instances.device_id = v_device_id
      AND instances.user_id = p_user_id
      AND instances.platform = v_platform
      AND instances.uninstalled_at IS NULL
      AND instances.binding_generation = v_previous_generation
      AND (v_instance_id IS NULL OR instances.id <> v_instance_id);
  END IF;

  IF p_instance IS NOT NULL THEN
    SELECT instances.* INTO v_instance
    FROM public.widget_instances AS instances
    WHERE instances.device_id = v_device_id AND instances.host_instance_id = v_instance_host_instance_id
    FOR UPDATE;
    v_instance_found := FOUND;
    IF v_instance_found THEN
      IF v_instance.id IS DISTINCT FROM v_instance_id THEN
        RAISE EXCEPTION 'WIDGET_INSTANCE_IDENTITY_CONFLICT' USING ERRCODE = '23505';
      END IF;
      UPDATE public.widget_instances AS instances
      SET user_id = p_user_id,
          platform = v_platform,
          size_bucket = v_instance_size_bucket,
          config_scope = v_instance_config_scope,
          privacy_mode = v_instance_privacy_mode,
          binding_generation = v_generation,
          installed_at = v_now,
          last_seen_at = v_now,
          uninstalled_at = NULL,
          updated_at = v_now
      WHERE instances.device_id = v_device_id AND instances.host_instance_id = v_instance_host_instance_id
      RETURNING * INTO v_instance;
    ELSE
      INSERT INTO public.widget_instances (
        id, device_id, user_id, platform, host_instance_id, size_bucket,
        config_scope, privacy_mode, binding_generation, installed_at, last_seen_at,
        uninstalled_at, updated_at
      ) VALUES (
        v_instance_id, v_device_id, p_user_id, v_platform, v_instance_host_instance_id,
        v_instance_size_bucket, v_instance_config_scope, v_instance_privacy_mode,
        v_generation, v_now, v_now, NULL, v_now
      ) RETURNING * INTO v_instance;
    END IF;
    v_instance_id_result := v_instance.id;
  ELSE
    v_instance_id_result := NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'device_id', v_device.id,
    'binding_generation', v_device.binding_generation,
    'instance_id', v_instance_id_result
  );
END;
$apply_widget_register_binding$;

ALTER FUNCTION public.apply_widget_register_binding(UUID, JSONB, JSONB, JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.apply_widget_register_binding(UUID, JSONB, JSONB, JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_register_binding(UUID, JSONB, JSONB, JSONB) TO service_role;
COMMENT ON FUNCTION public.apply_widget_register_binding(UUID, JSONB, JSONB, JSONB) IS
  'Atomically CASes widget device identity, upserts its instance, and promotes only active same-owner siblings at the previous generation on explicit rotate; identity conflicts roll back the whole call.';

COMMIT;
