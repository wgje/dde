-- Fence delayed uninstall work to the registration that created it.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';

-- Reject catalog drift before replacing the registration and receipt functions.
DO $widget_activation_preimage$
DECLARE
  expected RECORD;
BEGIN
  FOR expected IN SELECT * FROM (VALUES
    ('public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)', 'e0d1375ac51960053cb2b62c66899c7f', TRUE),
    ('public.apply_widget_uninstall_instance(uuid,uuid,text,text,text,text,integer,uuid,text)', 'd28964f3a432ead7923cbc4cfdcb7e43', FALSE),
    ('public.inspect_widget_bootstrap_ticket(jsonb,uuid)', '302f77ce542d23f5622520b72f9a76fe', TRUE),
    ('public.apply_widget_bootstrap_ticket_binding(jsonb,uuid,jsonb,jsonb,jsonb)', '531fc63ba63c6e8853fde2bd1c50d3b6', TRUE)
  ) AS reviewed(signature, body_md5, security_definer)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
      WHERE p.oid = pg_catalog.to_regprocedure(expected.signature)
        AND pg_catalog.md5(p.prosrc) = expected.body_md5
        AND p.proowner = 'postgres'::pg_catalog.regrole
        AND p.prosecdef = expected.security_definer
        AND p.proconfig = ARRAY['search_path=""']::TEXT[]
        AND p.proacl::TEXT = '{postgres=X/postgres,service_role=X/postgres}'
    ) THEN
      RAISE EXCEPTION 'Unexpected widget activation predecessor: %', expected.signature;
    END IF;
  END LOOP;
END;
$widget_activation_preimage$;

ALTER TABLE public.widget_instances ADD COLUMN activation_id UUID;

-- Keep accepted activation IDs until their instance row is purged. A replay
-- of an earlier registration must not reactivate that earlier installation.
CREATE TABLE public.widget_instance_activation_receipts (
  instance_id UUID NOT NULL REFERENCES public.widget_instances (id) ON DELETE CASCADE,
  activation_id UUID NOT NULL,
  PRIMARY KEY (instance_id, activation_id)
);
ALTER TABLE public.widget_instance_activation_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_instance_activation_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.widget_instance_activation_receipts FROM PUBLIC, anon, authenticated, service_role;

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
  v_activation_id UUID;
  v_activation_changed BOOLEAN := FALSE;
  v_device public.widget_devices%ROWTYPE;
  v_installation_owner public.widget_devices%ROWTYPE;
  v_instance public.widget_instances%ROWTYPE;
  v_instance_found BOOLEAN;
  v_device_found BOOLEAN;
  v_generation INTEGER;
  v_previous_generation INTEGER;
  v_sibling_promotion_eligible BOOLEAN := FALSE;
  v_previous_owner_id UUID;
  v_owner_changed BOOLEAN := FALSE;
  v_instance_by_id public.widget_instances%ROWTYPE;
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
    v_allowed := ARRAY['id','host_instance_id','size_bucket','config_scope','privacy_mode','binding_generation','activation_id'];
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
    IF p_instance ? 'activation_id' THEN
      IF v_platform IS DISTINCT FROM 'android-widget'
        OR COALESCE(p_instance->>'activation_id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN
        RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_ACTIVATION_ID' USING ERRCODE = '22023';
      END IF;
      v_activation_id := (p_instance->>'activation_id')::UUID;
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
    v_previous_owner_id := v_device.user_id;
    v_owner_changed := v_device.user_id IS DISTINCT FROM p_user_id;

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
    WHERE instances.device_id = v_device_id
      AND instances.host_instance_id = v_instance_host_instance_id
      AND instances.user_id = p_user_id
    FOR UPDATE;
    v_instance_found := FOUND;
    IF v_instance_found AND v_instance.id IS DISTINCT FROM v_instance_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTANCE_IDENTITY_CONFLICT',
        'error', 'hostInstanceId is already bound to a different instance id'
      );
    END IF;

    -- Registration and uninstall lock the device, then the instance. Validate
    -- the activation before either path can replace the current installation.
    IF v_instance_found AND v_instance.activation_id IS NOT NULL AND v_activation_id IS NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_ACTIVATION_REQUIRED',
        'error', 'This widget instance requires a versioned registration'
      );
    END IF;
    IF v_activation_id IS NOT NULL AND v_instance_found AND (
      (v_instance.activation_id = v_activation_id AND v_instance.uninstalled_at IS NOT NULL)
      OR (v_instance.activation_id IS DISTINCT FROM v_activation_id AND EXISTS (
        SELECT 1 FROM public.widget_instance_activation_receipts AS receipts
        WHERE receipts.instance_id = v_instance_id AND receipts.activation_id = v_activation_id
      ))
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_ACTIVATION_MISMATCH',
        'error', 'This widget registration has already been retired'
      );
    END IF;

    SELECT instances.* INTO v_instance_by_id
    FROM public.widget_instances AS instances
    WHERE instances.id = v_instance_id
    FOR UPDATE;
    IF v_instance_by_id.id IS NOT NULL AND NOT (
      v_instance_by_id.device_id = v_device_id
      AND v_instance_by_id.user_id = p_user_id
      AND v_instance_by_id.host_instance_id = v_instance_host_instance_id
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTANCE_IDENTITY_CONFLICT',
        'error', 'instance id is already bound to a different owner, device, or host instance'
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

  -- Owner transfer retires only the previous owner's active instances. The
  -- owner-scoped host identity remains independent, so the new owner can bind
  -- the same hostInstanceId without overwriting prior-owner history.
  IF v_owner_changed THEN
    UPDATE public.widget_instances AS instances
    SET uninstalled_at = COALESCE(instances.uninstalled_at, v_now),
        updated_at = v_now
    WHERE instances.device_id = v_device_id
      AND instances.user_id = v_previous_owner_id
      AND instances.uninstalled_at IS NULL;
  END IF;

  IF p_instance IS NOT NULL THEN
    SELECT instances.* INTO v_instance
    FROM public.widget_instances AS instances
    WHERE instances.device_id = v_device_id
      AND instances.host_instance_id = v_instance_host_instance_id
      AND instances.user_id = p_user_id
    FOR UPDATE;
    v_instance_found := FOUND;
    v_activation_changed := v_activation_id IS NOT NULL AND v_instance.activation_id IS DISTINCT FROM v_activation_id;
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
          activation_id = v_activation_id,
          installed_at = v_now,
          last_seen_at = v_now,
          uninstalled_at = NULL,
          updated_at = v_now
      WHERE instances.device_id = v_device_id
        AND instances.host_instance_id = v_instance_host_instance_id
        AND instances.user_id = p_user_id
      RETURNING * INTO v_instance;
    ELSE
      INSERT INTO public.widget_instances (
        id, device_id, user_id, platform, host_instance_id, size_bucket,
        config_scope, privacy_mode, binding_generation, installed_at, last_seen_at,
        uninstalled_at, updated_at, activation_id
      ) VALUES (
        v_instance_id, v_device_id, p_user_id, v_platform, v_instance_host_instance_id,
        v_instance_size_bucket, v_instance_config_scope, v_instance_privacy_mode,
        v_generation, v_now, v_now, NULL, v_now, v_activation_id
      ) RETURNING * INTO v_instance;
    END IF;
    IF v_activation_changed THEN
      INSERT INTO public.widget_instance_activation_receipts (instance_id, activation_id)
      VALUES (v_instance.id, v_activation_id);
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
  ) || CASE WHEN v_activation_id IS NULL THEN '{}'::JSONB
    ELSE pg_catalog.jsonb_build_object('activation_id', v_activation_id) END;
END;
$apply_widget_register_binding$;

CREATE OR REPLACE FUNCTION public.apply_widget_uninstall_instance_v2(
  p_device_id UUID,
  p_user_id UUID,
  p_platform TEXT,
  p_installation_id TEXT,
  p_token_hash TEXT,
  p_secret_hash TEXT,
  p_binding_generation INTEGER,
  p_instance_id UUID,
  p_host_instance_id TEXT,
  p_activation_id UUID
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
  IF v_instance.activation_id IS DISTINCT FROM p_activation_id THEN
    RETURN pg_catalog.jsonb_build_object('status', 'activation_mismatch');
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

-- Legacy request bodies remain valid for instances that have never opted in.
-- After activation, omission receives the same terminal result as a stale ID.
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
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $legacy_widget_uninstall$
  SELECT public.apply_widget_uninstall_instance_v2(
    p_device_id, p_user_id, p_platform, p_installation_id, p_token_hash,
    p_secret_hash, p_binding_generation, p_instance_id, p_host_instance_id, NULL::UUID
  );
$legacy_widget_uninstall$;

REVOKE ALL ON FUNCTION public.apply_widget_uninstall_instance_v2(UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, TEXT, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_uninstall_instance_v2(UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, TEXT, UUID)
  TO service_role;
COMMENT ON FUNCTION public.apply_widget_uninstall_instance_v2(UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, TEXT, UUID) IS
  'Retires only a matching instance activation after locking and checking the current device binding.';
COMMENT ON FUNCTION public.apply_widget_uninstall_instance(UUID, UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, UUID, TEXT) IS
  'Legacy uninstall for widget instances with no activation fence.';

CREATE OR REPLACE FUNCTION public.inspect_widget_bootstrap_ticket(
  p_ticket JSONB,
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $inspect_widget_bootstrap_ticket$
DECLARE
  v_ticket JSONB;
  v_receipt public.widget_bootstrap_receipts%ROWTYPE;
  v_device JSONB;
  v_origin_owner UUID;
  v_ticket_id UUID;
  v_digest TEXT;
  v_snapshot JSONB;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_INVALID_OWNER',
      'error', 'Authenticated widget bootstrap owner is required'
    );
  END IF;

  v_ticket := public.widget_bootstrap_ticket_normalize(p_ticket, p_user_id);
  v_ticket_id := (v_ticket->>'ticketId')::UUID;
  v_digest := v_ticket->>'digest';
  v_origin_owner := NULLIF(v_ticket->>'originOwnerUserId', '')::UUID;

  IF v_origin_owner IS NOT NULL AND v_origin_owner IS DISTINCT FROM p_user_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_OWNER_CONFLICT',
      'error', 'Widget bootstrap ticket is pinned to another owner'
    );
  END IF;

  v_device := public.widget_bootstrap_ticket_resolve_device(
    (v_ticket->>'deviceId')::UUID,
    v_ticket->>'installationId',
    v_ticket->>'secretHash',
    FALSE
  );
  IF COALESCE((v_device->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_device;
  END IF;

  SELECT receipts.* INTO v_receipt
  FROM public.widget_bootstrap_receipts AS receipts
  WHERE receipts.ticket_id = v_ticket_id;

  IF FOUND THEN
    IF v_receipt.ticket_digest IS DISTINCT FROM v_digest
      OR v_receipt.user_id IS DISTINCT FROM p_user_id
      OR v_receipt.phase IS DISTINCT FROM v_ticket->>'phase'
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_TICKET_CONFLICT',
        'error', 'Widget bootstrap ticket conflicts with an existing receipt'
      );
    END IF;
    -- A historical receipt is evidence, not authority to resurrect a retired token.
    -- New, unconsumed tickets still reach the core so they can rotate/rebind.
    IF v_receipt.phase = 'register' AND NOT EXISTS (
      SELECT 1
      FROM public.widget_devices AS current_device
      JOIN public.widget_instances AS current_instance
        ON current_instance.id = v_receipt.instance_id
        AND current_instance.device_id = current_device.id
      WHERE current_device.id = v_receipt.device_id
        AND current_device.user_id = p_user_id
        AND current_device.platform = 'android-widget'
        AND current_device.installation_id = v_ticket->>'installationId'
        AND current_device.secret_hash = v_ticket->>'secretHash'
        AND current_device.revoked_at IS NULL
        AND current_device.expires_at > pg_catalog.clock_timestamp()
        AND current_device.expires_at = (v_receipt.result->>'expiresAt')::TIMESTAMPTZ
        AND current_device.token_hash = v_receipt.result->>'tokenHash'
        AND current_device.binding_generation = (v_receipt.result->>'bindingGeneration')::INTEGER
        AND current_instance.user_id = p_user_id
        AND current_instance.platform = 'android-widget'
        AND current_instance.host_instance_id = v_ticket->>'hostInstanceId'
        AND current_instance.size_bucket = v_ticket->>'sizeBucket'
        AND current_instance.binding_generation = current_device.binding_generation
        AND current_instance.activation_id IS NOT DISTINCT FROM (v_receipt.result->>'activationId')::UUID
        AND current_instance.uninstalled_at IS NULL
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_RECEIPT_STALE',
        'error', 'Widget binding changed; start a fresh bootstrap attempt'
      );
    END IF;
    IF v_receipt.phase = 'owner-context' THEN
      v_snapshot := public.widget_bootstrap_ticket_assert_device_snapshot(v_ticket, v_device);
      IF COALESCE((v_snapshot->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
        RETURN v_snapshot;
      END IF;
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'ok', TRUE, 'consumed', TRUE, 'result', v_receipt.result
    );
  END IF;

  v_snapshot := public.widget_bootstrap_ticket_assert_device_snapshot(v_ticket, v_device);
  IF COALESCE((v_snapshot->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_snapshot;
  END IF;

  RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'consumed', FALSE);
END;
$inspect_widget_bootstrap_ticket$;

CREATE OR REPLACE FUNCTION public.apply_widget_bootstrap_ticket_binding(
  p_ticket JSONB,
  p_user_id UUID,
  p_device_patch JSONB,
  p_observed_device JSONB,
  p_instance JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $apply_widget_bootstrap_ticket_binding$
DECLARE
  v_ticket JSONB;
  v_ticket_id UUID;
  v_device_id UUID;
  v_installation_id TEXT;
  v_secret_hash TEXT;
  v_digest TEXT;
  v_origin_owner UUID;
  v_receipt public.widget_bootstrap_receipts%ROWTYPE;
  v_device_state JSONB;
  v_core JSONB;
  v_result JSONB;
  v_device public.widget_devices%ROWTYPE;
  v_instance public.widget_instances%ROWTYPE;
  v_observed JSONB;
  v_generation INTEGER;
  v_instance_id UUID;
  v_snapshot JSONB;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_INVALID_OWNER',
      'error', 'Authenticated widget bootstrap owner is required'
    );
  END IF;

  v_ticket := public.widget_bootstrap_ticket_normalize(p_ticket, p_user_id);
  IF v_ticket->>'phase' IS DISTINCT FROM 'register' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_INVALID_PHASE',
      'error', 'Binding redemption requires the register ticket phase'
    );
  END IF;

  v_origin_owner := NULLIF(v_ticket->>'originOwnerUserId', '')::UUID;
  IF v_origin_owner IS NULL OR v_origin_owner IS DISTINCT FROM p_user_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_OWNER_CONFLICT',
      'error', 'Widget bootstrap ticket is pinned to another owner'
    );
  END IF;

  IF p_device_patch IS NULL
    OR pg_catalog.jsonb_typeof(p_device_patch) IS DISTINCT FROM 'object'
    OR p_instance IS NULL
    OR pg_catalog.jsonb_typeof(p_instance) IS DISTINCT FROM 'object'
    OR (p_observed_device IS NOT NULL
        AND pg_catalog.jsonb_typeof(p_observed_device) NOT IN ('object', 'null'))
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_INVALID_PATCH',
      'error', 'Widget bootstrap binding requires an object device patch and instance'
    );
  END IF;

  v_ticket_id := (v_ticket->>'ticketId')::UUID;
  v_device_id := (v_ticket->>'deviceId')::UUID;
  v_installation_id := v_ticket->>'installationId';
  v_secret_hash := v_ticket->>'secretHash';
  v_digest := v_ticket->>'digest';

  IF p_device_patch->>'id' IS DISTINCT FROM v_ticket->>'deviceId'
    OR p_device_patch->>'user_id' IS DISTINCT FROM p_user_id::TEXT
    OR p_device_patch->>'platform' IS DISTINCT FROM 'android-widget'
    OR p_device_patch->>'installation_id' IS DISTINCT FROM v_installation_id
    OR p_device_patch->>'secret_hash' IS DISTINCT FROM v_secret_hash
    OR p_device_patch->>'action' IS NULL
    OR p_device_patch->>'action' NOT IN ('register', 'rotate')
    OR p_device_patch->>'token_hash' IS NULL
    OR p_device_patch->>'token_hash' !~ '^[0-9a-f]{64}$'
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_PATCH_MISMATCH',
      'error', 'Widget bootstrap device patch does not match the ticket identity'
    );
  END IF;

  IF p_instance->>'id' IS DISTINCT FROM v_ticket->>'instanceId'
    OR p_instance->>'host_instance_id' IS DISTINCT FROM v_ticket->>'hostInstanceId'
    OR p_instance->>'size_bucket' IS DISTINCT FROM v_ticket->>'sizeBucket'
    OR (p_instance ? 'activation_id' AND p_instance->>'activation_id' IS DISTINCT FROM v_ticket->>'bootstrapNonce')
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_PATCH_MISMATCH',
      'error', 'Widget bootstrap instance does not match the ticket scope'
    );
  END IF;

  IF v_ticket->'pendingPushToken' = 'null'::JSONB THEN
    IF p_device_patch ? 'push_token' THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_PATCH_MISMATCH',
        'error', 'Widget bootstrap device patch contains an unexpected push token'
      );
    END IF;
  ELSIF p_device_patch->>'push_token' IS DISTINCT FROM v_ticket->>'pendingPushToken' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_PATCH_MISMATCH',
      'error', 'Widget bootstrap device patch does not match the ticket push token'
    );
  END IF;
  IF p_observed_device IS NOT NULL
    AND pg_catalog.jsonb_typeof(p_observed_device) = 'object'
  THEN
    IF p_observed_device->>'id' IS DISTINCT FROM v_ticket->>'deviceId'
      OR p_observed_device->>'platform' IS DISTINCT FROM 'android-widget'
      OR p_observed_device->>'installation_id' IS DISTINCT FROM v_installation_id
      OR p_observed_device->>'secret_hash' IS DISTINCT FROM v_secret_hash
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_PATCH_MISMATCH',
        'error', 'Widget bootstrap observed device does not match the ticket identity'
      );
    END IF;
    v_observed := p_observed_device;
  ELSE
    v_observed := NULL;
  END IF;

  -- Global lock order: installation namespace -> device namespace ->
  -- ticket namespace -> device row -> receipt row -> core rows.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'widget-installation:android-widget:' || v_installation_id, 0
    )
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-device:' || v_device_id::TEXT, 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-bootstrap-ticket:' || v_ticket_id::TEXT, 0)
  );

  PERFORM 1
  FROM public.widget_devices AS devices
  WHERE devices.id = v_device_id
  FOR UPDATE;

  SELECT receipts.* INTO v_receipt
  FROM public.widget_bootstrap_receipts AS receipts
  WHERE receipts.ticket_id = v_ticket_id
  FOR UPDATE;

  v_device_state := public.widget_bootstrap_ticket_resolve_device(
    v_device_id,
    v_installation_id,
    v_secret_hash,
    TRUE
  );
  IF COALESCE((v_device_state->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_device_state;
  END IF;
  -- Lock waits must not extend the encrypted ticket's authorization window.
  -- Use the original payload; the normalized object also contains a digest.
  v_ticket := public.widget_bootstrap_ticket_normalize(p_ticket, p_user_id);

  IF v_receipt.ticket_id IS NOT NULL THEN
    IF v_receipt.ticket_digest IS DISTINCT FROM v_digest
      OR v_receipt.user_id IS DISTINCT FROM p_user_id
      OR v_receipt.phase IS DISTINCT FROM 'register'
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_TICKET_CONFLICT',
        'error', 'Widget bootstrap ticket conflicts with an existing receipt'
      );
    END IF;
    -- A historical receipt is evidence, not authority to resurrect a retired token.
    -- New, unconsumed tickets still reach the core so they can rotate/rebind.
    IF v_receipt.phase = 'register' AND NOT EXISTS (
      SELECT 1
      FROM public.widget_devices AS current_device
      JOIN public.widget_instances AS current_instance
        ON current_instance.id = v_receipt.instance_id
        AND current_instance.device_id = current_device.id
      WHERE current_device.id = v_receipt.device_id
        AND current_device.user_id = p_user_id
        AND current_device.platform = 'android-widget'
        AND current_device.installation_id = v_ticket->>'installationId'
        AND current_device.secret_hash = v_ticket->>'secretHash'
        AND current_device.revoked_at IS NULL
        AND current_device.expires_at > pg_catalog.clock_timestamp()
        AND current_device.expires_at = (v_receipt.result->>'expiresAt')::TIMESTAMPTZ
        AND current_device.token_hash = v_receipt.result->>'tokenHash'
        AND current_device.binding_generation = (v_receipt.result->>'bindingGeneration')::INTEGER
        AND current_instance.user_id = p_user_id
        AND current_instance.platform = 'android-widget'
        AND current_instance.host_instance_id = v_ticket->>'hostInstanceId'
        AND current_instance.size_bucket = v_ticket->>'sizeBucket'
        AND current_instance.binding_generation = current_device.binding_generation
        AND current_instance.activation_id IS NOT DISTINCT FROM (v_receipt.result->>'activationId')::UUID
        AND current_instance.uninstalled_at IS NULL
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_RECEIPT_STALE',
        'error', 'Widget binding changed; start a fresh bootstrap attempt'
      );
    END IF;
    RETURN v_receipt.result;
  END IF;

  v_snapshot := public.widget_bootstrap_ticket_assert_device_snapshot(v_ticket, v_device_state);
  IF COALESCE((v_snapshot->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_snapshot;
  END IF;

  v_core := public.apply_widget_register_binding(
    p_user_id,
    p_device_patch,
    v_observed,
    p_instance
  );
  IF COALESCE((v_core->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_core;
  END IF;

  IF v_core->>'device_id' IS DISTINCT FROM v_device_id::TEXT THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_CORE_DEVICE_MISMATCH' USING ERRCODE = 'XX000';
  END IF;
  v_generation := (v_core->>'binding_generation')::INTEGER;
  v_instance_id := NULLIF(v_core->>'instance_id', '')::UUID;
  IF v_instance_id IS NULL
    OR v_instance_id IS DISTINCT FROM (v_ticket->>'instanceId')::UUID
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_CORE_INSTANCE_MISMATCH' USING ERRCODE = 'XX000';
  END IF;
  SELECT devices.* INTO v_device
  FROM public.widget_devices AS devices
  WHERE devices.id = v_device_id;
  IF NOT FOUND
    OR v_device.user_id IS DISTINCT FROM p_user_id
    OR v_device.platform IS DISTINCT FROM 'android-widget'
    OR v_device.installation_id IS DISTINCT FROM v_installation_id
    OR v_device.secret_hash IS DISTINCT FROM v_secret_hash
    OR v_device.binding_generation IS DISTINCT FROM v_generation
    OR v_device.token_hash IS DISTINCT FROM p_device_patch->>'token_hash'
    OR v_device.expires_at IS DISTINCT FROM NULLIF(p_device_patch->>'expires_at', '')::TIMESTAMPTZ
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_DEVICE_READBACK_MISMATCH' USING ERRCODE = 'XX000';
  END IF;

  SELECT instances.* INTO v_instance
  FROM public.widget_instances AS instances
  WHERE instances.id = v_instance_id;
  IF NOT FOUND
    OR v_instance.device_id IS DISTINCT FROM v_device_id
    OR v_instance.user_id IS DISTINCT FROM p_user_id
    OR v_instance.platform IS DISTINCT FROM 'android-widget'
    OR v_instance.host_instance_id IS DISTINCT FROM v_ticket->>'hostInstanceId'
    OR v_instance.size_bucket IS DISTINCT FROM v_ticket->>'sizeBucket'
    OR v_instance.binding_generation IS DISTINCT FROM v_generation
    OR v_instance.activation_id IS DISTINCT FROM (p_instance->>'activation_id')::UUID
    OR v_instance.uninstalled_at IS NOT NULL
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INSTANCE_READBACK_MISMATCH' USING ERRCODE = 'XX000';
  END IF;

  v_result := pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'protocolVersion', 3,
    'phase', 'register',
    'ticketId', v_ticket_id,
    'ownerUserId', p_user_id,
    'deviceId', v_device_id,
    'installationId', v_installation_id,
    'hostInstanceId', v_ticket->>'hostInstanceId',
    'bootstrapNonce', (v_ticket->>'bootstrapNonce')::UUID,
    'instanceId', v_instance_id,
    'bindingGeneration', v_generation,
    'expiresAt', v_device.expires_at,
    'tokenHash', v_device.token_hash
  ) || CASE WHEN v_instance.activation_id IS NULL THEN '{}'::JSONB
    ELSE pg_catalog.jsonb_build_object('activationId', v_instance.activation_id) END;

  INSERT INTO public.widget_bootstrap_receipts (
    ticket_id, ticket_digest, user_id, device_id, installation_id, phase,
    host_instance_id, bootstrap_nonce, instance_id, issued_at, expires_at, result
  ) VALUES (
    v_ticket_id,
    v_digest,
    p_user_id,
    v_device_id,
    v_installation_id,
    'register',
    v_ticket->>'hostInstanceId',
    (v_ticket->>'bootstrapNonce')::UUID,
    (v_ticket->>'instanceId')::UUID,
    TIMESTAMPTZ 'epoch' + ((v_ticket->>'issuedAtMs')::DOUBLE PRECISION * INTERVAL '1 millisecond'),
    TIMESTAMPTZ 'epoch' + ((v_ticket->>'expiresAtMs')::DOUBLE PRECISION * INTERVAL '1 millisecond'),
    v_result
  );

  RETURN v_result;
END;
$apply_widget_bootstrap_ticket_binding$;

COMMIT;
