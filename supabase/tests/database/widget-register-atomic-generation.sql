-- Synthetic SQL behavior test for 20261212210000_widget_register_atomic_generation.sql.
-- Requires the migration applied on a prepared Supabase-profile sandbox.
-- Owns only synthetic fixtures and rolls everything back.

BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

DO $t_prereq$
DECLARE
  v_register OID := pg_catalog.to_regprocedure('public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)');
BEGIN
  IF v_register IS NULL THEN
    RAISE EXCEPTION 'apply_widget_register_binding(uuid,jsonb,jsonb,jsonb) is missing';
  END IF;
  IF pg_catalog.to_regprocedure('public.repair_widget_instance_binding_generations()') IS NOT NULL THEN
    RAISE EXCEPTION 'repair function must not exist';
  END IF;
  IF NOT pg_catalog.has_function_privilege('service_role', v_register, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role lacks EXECUTE';
  END IF;
  IF pg_catalog.has_function_privilege('anon', v_register, 'EXECUTE')
    OR pg_catalog.has_function_privilege('authenticated', v_register, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'client role gained EXECUTE';
  END IF;
END;
$t_prereq$;

CREATE TEMP TABLE t_state (name TEXT PRIMARY KEY, payload JSONB) ON COMMIT DROP;
GRANT SELECT ON t_state TO service_role;

CREATE OR REPLACE FUNCTION pg_temp.t_gen(p_label TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $t_gen$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('t:' || p_label, 'UTF8')), 'hex');
$t_gen$;

CREATE OR REPLACE FUNCTION pg_temp.t_patch(
  p_action TEXT,
  p_device_id UUID,
  p_user_id UUID,
  p_installation_id TEXT,
  p_secret_hash TEXT,
  p_token_hash TEXT,
  p_generation INTEGER,
  p_expires_at TIMESTAMPTZ DEFAULT '2099-01-01T00:00:00Z'
)
RETURNS JSONB
LANGUAGE sql
AS $t_patch$
  SELECT pg_catalog.jsonb_build_object(
    'action', p_action,
    'id', p_device_id,
    'user_id', p_user_id,
    'platform', 'android-widget',
    'installation_id', p_installation_id,
    'secret_hash', p_secret_hash,
    'token_hash', p_token_hash,
    'capabilities', pg_catalog.jsonb_build_object('synthetic', TRUE),
    'binding_generation', p_generation,
    'expires_at', p_expires_at,
    'last_bound_user_hash', pg_catalog.repeat('d', 64)
  );
$t_patch$;

CREATE OR REPLACE FUNCTION pg_temp.t_observed(p_device JSONB)
RETURNS JSONB
LANGUAGE sql
AS $t_observed$
  SELECT pg_catalog.jsonb_build_object(
    'id', p_device->>'id',
    'user_id', p_device->>'user_id',
    'platform', p_device->>'platform',
    'installation_id', p_device->>'installation_id',
    'binding_generation', (p_device->>'binding_generation')::INTEGER,
    'token_hash', p_device->'token_hash',
    'secret_hash', p_device->>'secret_hash',
    'revoked_at', p_device->'revoked_at',
    'expires_at', p_device->>'expires_at'
  );
$t_observed$;

CREATE OR REPLACE FUNCTION pg_temp.t_instance(
  p_instance_id UUID,
  p_host_instance_id TEXT,
  p_generation INTEGER
)
RETURNS JSONB
LANGUAGE sql
AS $t_instance$
  SELECT pg_catalog.jsonb_build_object(
    'id', p_instance_id,
    'host_instance_id', p_host_instance_id,
    'size_bucket', 'small',
    'config_scope', 'global-summary',
    'privacy_mode', 'minimal',
    'binding_generation', p_generation
  );
$t_instance$;

DO $t_fixtures$
DECLARE
  v_owner_a UUID := 'd2130000-0000-4000-8000-000000000001';
  v_owner_b UUID := 'd2130000-0000-4000-8000-000000000002';
  v_stale_device UUID := 'd2130000-0000-4000-8000-000000000102';
  v_owner_fence_device UUID := 'd2130000-0000-4000-8000-000000000103';
  v_sibling_device UUID := 'd2130000-0000-4000-8000-000000000104';
  v_register_device UUID := 'd2130000-0000-4000-8000-000000000105';
  v_transfer_device UUID := 'd2130000-0000-4000-8000-000000000106';
  v_transfer_rebind_device UUID := 'd2130000-0000-4000-8000-000000000107';
  v_revoked_device UUID := 'd2130000-0000-4000-8000-000000000108';
  v_expired_device UUID := 'd2130000-0000-4000-8000-000000000109';
  v_rebind_device UUID := 'd2130000-0000-4000-8000-000000000110';
  v_mismatch_device UUID := 'd2130000-0000-4000-8000-000000000111';
  v_observed JSONB;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner_a), (v_owner_b);

  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES (
    v_stale_device, v_owner_a, 'android-widget', 't-stale',
    pg_temp.t_gen('stale-secret'), pg_temp.t_gen('stale-token-2'), '{}'::JSONB,
    2, '2099-01-01T00:00:00Z', pg_temp.t_gen('stale-user'));
  SELECT pg_temp.t_observed(pg_catalog.to_jsonb(d)) INTO v_observed
  FROM public.widget_devices AS d WHERE d.id = v_stale_device;
  INSERT INTO pg_temp.t_state(name, payload) VALUES ('stale_observed', v_observed);
  UPDATE public.widget_devices
  SET binding_generation = 3,
      token_hash = pg_temp.t_gen('stale-token-3'),
      updated_at = pg_catalog.now()
  WHERE id = v_stale_device;

  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES (
    v_owner_fence_device, v_owner_a, 'android-widget', 't-owner-fence',
    pg_temp.t_gen('owner-fence-secret'), pg_temp.t_gen('owner-fence-token'), '{}'::JSONB,
    2, '2099-01-01T00:00:00Z', pg_temp.t_gen('owner-fence-user'));
  SELECT pg_temp.t_observed(pg_catalog.to_jsonb(d)) INTO v_observed
  FROM public.widget_devices AS d WHERE d.id = v_owner_fence_device;
  INSERT INTO pg_temp.t_state(name, payload) VALUES ('owner_observed', v_observed);

  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES (
    v_sibling_device, v_owner_a, 'android-widget', 't-sibling',
    pg_temp.t_gen('sibling-secret'), pg_temp.t_gen('sibling-token'), '{}'::JSONB,
    2, '2099-01-01T00:00:00Z', pg_temp.t_gen('sibling-user'));
  INSERT INTO public.widget_instances(
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at, uninstalled_at)
  VALUES
    ('d2130000-0000-4000-8000-000000000401', v_sibling_device, v_owner_a,
     'android-widget', 't-sibling-active', 'small', 'global-summary', 'minimal', 2,
     '2000-01-01T00:00:00Z', NULL),
    ('d2130000-0000-4000-8000-000000000402', v_sibling_device, v_owner_a,
     'android-widget', 't-sibling-uninstalled', 'small', 'global-summary', 'minimal', 2,
     '2000-01-01T00:00:00Z', pg_catalog.now()),
    ('d2130000-0000-4000-8000-000000000403', v_sibling_device, v_owner_b,
     'android-widget', 't-sibling-other-owner', 'small', 'global-summary', 'minimal', 2,
     '2000-01-01T00:00:00Z', NULL),
    ('d2130000-0000-4000-8000-000000000404', v_sibling_device, v_owner_a,
     'android-widget', 't-sibling-older', 'small', 'global-summary', 'minimal', 1,
     '2000-01-01T00:00:00Z', NULL);
  SELECT pg_temp.t_observed(pg_catalog.to_jsonb(d)) INTO v_observed
  FROM public.widget_devices AS d WHERE d.id = v_sibling_device;
  INSERT INTO pg_temp.t_state(name, payload) VALUES ('sibling_observed', v_observed);

  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES (
    v_register_device, v_owner_a, 'android-widget', 't-register',
    pg_temp.t_gen('register-secret'), pg_temp.t_gen('register-token'), '{}'::JSONB,
    2, '2099-01-01T00:00:00Z', pg_temp.t_gen('register-user'));
  INSERT INTO public.widget_instances(
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at, uninstalled_at)
  VALUES (
    'd2130000-0000-4000-8000-000000000411', v_register_device, v_owner_a,
    'android-widget', 't-register-sibling', 'small', 'global-summary', 'minimal', 2,
    '2000-01-01T00:00:00Z', NULL);
  SELECT pg_temp.t_observed(pg_catalog.to_jsonb(d)) INTO v_observed
  FROM public.widget_devices AS d WHERE d.id = v_register_device;
  INSERT INTO pg_temp.t_state(name, payload) VALUES ('register_observed', v_observed);

  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES (
    v_transfer_device, v_owner_a, 'android-widget', 't-transfer',
    pg_temp.t_gen('transfer-secret'), pg_temp.t_gen('transfer-token'), '{}'::JSONB,
    2, '2099-01-01T00:00:00Z', pg_temp.t_gen('transfer-user'));
  INSERT INTO public.widget_instances(
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at, uninstalled_at)
  VALUES (
    'd2130000-0000-4000-8000-000000000421', v_transfer_device, v_owner_a,
    'android-widget', 't-transfer-sibling', 'small', 'global-summary', 'minimal', 2,
    '2000-01-01T00:00:00Z', NULL);
  SELECT pg_temp.t_observed(pg_catalog.to_jsonb(d)) INTO v_observed
  FROM public.widget_devices AS d WHERE d.id = v_transfer_device;
  INSERT INTO pg_temp.t_state(name, payload) VALUES ('transfer_observed', v_observed);

  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES (
    v_transfer_rebind_device, v_owner_a, 'android-widget', 't-transfer-rebind',
    pg_temp.t_gen('transfer-rebind-secret'), pg_temp.t_gen('transfer-rebind-token'), '{}'::JSONB,
    2, '2099-01-01T00:00:00Z', pg_temp.t_gen('transfer-rebind-user'));
  INSERT INTO public.widget_instances(
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at, uninstalled_at)
  VALUES (
    'd2130000-0000-4000-8000-000000000431', v_transfer_rebind_device, v_owner_a,
    'android-widget', 't-transfer-rebind', 'small', 'global-summary', 'minimal', 2,
    '2000-01-01T00:00:00Z', NULL);
  SELECT pg_temp.t_observed(pg_catalog.to_jsonb(d)) INTO v_observed
  FROM public.widget_devices AS d WHERE d.id = v_transfer_rebind_device;
  INSERT INTO pg_temp.t_state(name, payload) VALUES ('transfer_rebind_observed', v_observed);

  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash, revoked_at)
  VALUES (
    v_revoked_device, v_owner_a, 'android-widget', 't-revoked',
    pg_temp.t_gen('revoked-secret'), pg_temp.t_gen('revoked-token'), '{}'::JSONB,
    2, '2099-01-01T00:00:00Z', pg_temp.t_gen('revoked-user'), pg_catalog.now());
  INSERT INTO public.widget_instances(
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at, uninstalled_at)
  VALUES (
    'd2130000-0000-4000-8000-000000000441', v_revoked_device, v_owner_a,
    'android-widget', 't-revoked-sibling', 'small', 'global-summary', 'minimal', 2,
    '2000-01-01T00:00:00Z', NULL);
  SELECT pg_temp.t_observed(pg_catalog.to_jsonb(d)) INTO v_observed
  FROM public.widget_devices AS d WHERE d.id = v_revoked_device;
  INSERT INTO pg_temp.t_state(name, payload) VALUES ('revoked_observed', v_observed);

  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES (
    v_expired_device, v_owner_a, 'android-widget', 't-expired',
    pg_temp.t_gen('expired-secret'), pg_temp.t_gen('expired-token'), '{}'::JSONB,
    2, '2000-01-01T00:00:00Z', pg_temp.t_gen('expired-user'));
  INSERT INTO public.widget_instances(
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at, uninstalled_at)
  VALUES (
    'd2130000-0000-4000-8000-000000000451', v_expired_device, v_owner_a,
    'android-widget', 't-expired-sibling', 'small', 'global-summary', 'minimal', 2,
    '2000-01-01T00:00:00Z', NULL);
  SELECT pg_temp.t_observed(pg_catalog.to_jsonb(d)) INTO v_observed
  FROM public.widget_devices AS d WHERE d.id = v_expired_device;
  INSERT INTO pg_temp.t_state(name, payload) VALUES ('expired_observed', v_observed);

  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES (
    v_rebind_device, v_owner_a, 'android-widget', 't-rebind',
    pg_temp.t_gen('rebind-secret'), pg_temp.t_gen('rebind-token'), '{}'::JSONB,
    2, '2099-01-01T00:00:00Z', pg_temp.t_gen('rebind-user'));
  INSERT INTO public.widget_instances(
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at, uninstalled_at)
  VALUES (
    'd2130000-0000-4000-8000-000000000461', v_rebind_device, v_owner_a,
    'android-widget', 't-rebind', 'small', 'global-summary', 'minimal', 2,
    '2000-01-01T00:00:00Z', pg_catalog.now());
  SELECT pg_temp.t_observed(pg_catalog.to_jsonb(d)) INTO v_observed
  FROM public.widget_devices AS d WHERE d.id = v_rebind_device;
  INSERT INTO pg_temp.t_state(name, payload) VALUES ('rebind_observed', v_observed);

  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES (
    v_mismatch_device, v_owner_a, 'android-widget', 't-mismatch',
    pg_temp.t_gen('mismatch-secret'), pg_temp.t_gen('mismatch-token'), '{}'::JSONB,
    2, '2099-01-01T00:00:00Z', pg_temp.t_gen('mismatch-user'));
  INSERT INTO public.widget_instances(
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at, uninstalled_at)
  VALUES (
    'd2130000-0000-4000-8000-000000000471', v_mismatch_device, v_owner_a,
    'android-widget', 't-mismatch', 'small', 'global-summary', 'minimal', 2,
    '2000-01-01T00:00:00Z', NULL);
  SELECT pg_temp.t_observed(pg_catalog.to_jsonb(d)) INTO v_observed
  FROM public.widget_devices AS d WHERE d.id = v_mismatch_device;
  INSERT INTO pg_temp.t_state(name, payload) VALUES ('mismatch_observed', v_observed);
END;
$t_fixtures$;

CREATE OR REPLACE FUNCTION pg_temp.t_fail_instance()
RETURNS trigger
LANGUAGE plpgsql
AS $t_fail_instance$
BEGIN
  IF NEW.host_instance_id = 't-force-fail' THEN
    RAISE EXCEPTION 'T_FORCED_INSTANCE_FAILURE';
  END IF;
  RETURN NEW;
END;
$t_fail_instance$;

CREATE TRIGGER t_force_instance_failure
BEFORE INSERT OR UPDATE ON public.widget_instances
FOR EACH ROW EXECUTE FUNCTION pg_temp.t_fail_instance();

SET LOCAL ROLE service_role;

DO $t_rollback$
DECLARE
  v_owner UUID := 'd2130000-0000-4000-8000-000000000001';
  v_device UUID := 'd2130000-0000-4000-8000-000000000101';
  v_instance UUID := 'd2130000-0000-4000-8000-000000000201';
  v_result JSONB;
BEGIN
  BEGIN
    SELECT public.apply_widget_register_binding(
      v_owner,
      pg_temp.t_patch('register', v_device, v_owner, 't-rollback',
        pg_temp.t_gen('rollback-secret'), pg_temp.t_gen('rollback-token'), 1),
      NULL,
      pg_temp.t_instance(v_instance, 't-force-fail', 1)
    ) INTO v_result;
    RAISE EXCEPTION 'forced instance failure returned %', v_result;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%T_FORCED_INSTANCE_FAILURE%' THEN RAISE; END IF;
  END;

  IF EXISTS (SELECT 1 FROM public.widget_devices WHERE id = v_device) THEN
    RAISE EXCEPTION 'failed instance write left a committed device row';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_instances WHERE id = v_instance) THEN
    RAISE EXCEPTION 'failed instance write left an instance row';
  END IF;
END;
$t_rollback$;

DO $t_stale$
DECLARE
  v_owner UUID := 'd2130000-0000-4000-8000-000000000001';
  v_device UUID := 'd2130000-0000-4000-8000-000000000102';
  v_instance UUID := 'd2130000-0000-4000-8000-000000000202';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'stale_observed';
  SELECT public.apply_widget_register_binding(
    v_owner,
    pg_temp.t_patch('register', v_device, v_owner, 't-stale',
      pg_temp.t_gen('stale-secret'), pg_temp.t_gen('stale-token-4'), 2),
    v_observed,
    pg_temp.t_instance(v_instance, 't-stale-host', 2)
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'false'
    OR v_result->>'code' IS DISTINCT FROM 'WIDGET_DEVICE_STALE'
  THEN
    RAISE EXCEPTION 'stale generation was not fenced: %', v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'stale call changed device generation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_instances WHERE id = v_instance) THEN
    RAISE EXCEPTION 'stale call wrote an instance';
  END IF;
END;
$t_stale$;

DO $t_owner_fence$
DECLARE
  v_owner_a UUID := 'd2130000-0000-4000-8000-000000000001';
  v_owner_b UUID := 'd2130000-0000-4000-8000-000000000002';
  v_device UUID := 'd2130000-0000-4000-8000-000000000103';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'owner_observed';
  SELECT public.apply_widget_register_binding(
    v_owner_b,
    pg_temp.t_patch('rotate', v_device, v_owner_b, 't-owner-fence',
      pg_temp.t_gen('owner-fence-secret-b'), pg_temp.t_gen('owner-fence-token-b'), 3),
    v_observed,
    NULL
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'false'
    OR v_result->>'code' IS DISTINCT FROM 'WIDGET_DEVICE_OWNER_CONFLICT'
  THEN
    RAISE EXCEPTION 'owner change without secret proof was not fenced: %', v_result;
  END IF;
  IF (SELECT user_id FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM v_owner_a THEN
    RAISE EXCEPTION 'owner fence changed the device owner';
  END IF;
  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'owner fence changed the device generation';
  END IF;
END;
$t_owner_fence$;

DO $t_sibling_promotion$
DECLARE
  v_owner UUID := 'd2130000-0000-4000-8000-000000000001';
  v_device UUID := 'd2130000-0000-4000-8000-000000000104';
  v_requested UUID := 'd2130000-0000-4000-8000-000000000405';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'sibling_observed';
  SELECT public.apply_widget_register_binding(
    v_owner,
    pg_temp.t_patch('rotate', v_device, v_owner, 't-sibling',
      pg_temp.t_gen('sibling-secret'), pg_temp.t_gen('sibling-token-3'), 3),
    v_observed,
    pg_temp.t_instance(v_requested, 't-sibling-new', 3)
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 3
  THEN
    RAISE EXCEPTION 'sibling rotate failed: %', v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_instances
      WHERE id = 'd2130000-0000-4000-8000-000000000401') IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'active same-owner sibling was not promoted';
  END IF;
  IF (SELECT binding_generation FROM public.widget_instances
      WHERE id = 'd2130000-0000-4000-8000-000000000402') IS DISTINCT FROM 2
    OR (SELECT binding_generation FROM public.widget_instances
      WHERE id = 'd2130000-0000-4000-8000-000000000403') IS DISTINCT FROM 2
    OR (SELECT binding_generation FROM public.widget_instances
      WHERE id = 'd2130000-0000-4000-8000-000000000404') IS DISTINCT FROM 1
  THEN
    RAISE EXCEPTION 'ineligible sibling was promoted';
  END IF;
  IF (SELECT binding_generation FROM public.widget_instances WHERE id = v_requested) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'requested instance was not written at the new generation';
  END IF;
END;
$t_sibling_promotion$;

DO $t_changed_secret_no_promotion$
DECLARE
  v_owner UUID := 'd2130000-0000-4000-8000-000000000001';
  v_device UUID := 'd2130000-0000-4000-8000-000000000104';
  v_requested UUID := 'd2130000-0000-4000-8000-000000000405';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'sibling_observed';
  v_observed := v_observed || jsonb_build_object(
    'binding_generation', 3, 'token_hash', pg_temp.t_gen('sibling-token-3'),
    'expires_at', pg_temp.t_patch('rotate', v_device, v_owner, 't-sibling',
      pg_temp.t_gen('sibling-secret'), pg_temp.t_gen('sibling-token-3'), 3)->'expires_at'
  );
  SELECT public.apply_widget_register_binding(
    v_owner,
    pg_temp.t_patch('rotate', v_device, v_owner, 't-sibling',
      pg_temp.t_gen('changed-secret'), pg_temp.t_gen('sibling-token-4'), 4),
    v_observed,
    pg_temp.t_instance(v_requested, 't-sibling-new', 4)
  ) INTO v_result;
  IF v_result->>'ok' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'same-owner changed-secret rotation failed: %', v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_instances
      WHERE id = 'd2130000-0000-4000-8000-000000000401') IS DISTINCT FROM 3
    OR (SELECT binding_generation FROM public.widget_instances
      WHERE id = v_requested) IS DISTINCT FROM 4
  THEN
    RAISE EXCEPTION 'changed secret promoted an unproven sibling';
  END IF;
END;
$t_changed_secret_no_promotion$;

DO $t_register_no_promotion$
DECLARE
  v_owner UUID := 'd2130000-0000-4000-8000-000000000001';
  v_device UUID := 'd2130000-0000-4000-8000-000000000105';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'register_observed';
  SELECT public.apply_widget_register_binding(
    v_owner,
    pg_temp.t_patch('register', v_device, v_owner, 't-register',
      pg_temp.t_gen('register-secret'), pg_temp.t_gen('register-token-2'), 2),
    v_observed,
    NULL
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION 'same-generation register failed: %', v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_instances
      WHERE id = 'd2130000-0000-4000-8000-000000000411') IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'register promoted a sibling';
  END IF;
END;
$t_register_no_promotion$;

DO $t_owner_transfer$
DECLARE
  v_owner_a UUID := 'd2130000-0000-4000-8000-000000000001';
  v_owner_b UUID := 'd2130000-0000-4000-8000-000000000002';
  v_device UUID := 'd2130000-0000-4000-8000-000000000106';
  v_requested UUID := 'd2130000-0000-4000-8000-000000000425';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'transfer_observed';
  SELECT public.apply_widget_register_binding(
    v_owner_b,
    pg_temp.t_patch('rotate', v_device, v_owner_b, 't-transfer',
      pg_temp.t_gen('transfer-secret'), pg_temp.t_gen('transfer-token-3'), 3),
    v_observed,
    pg_temp.t_instance(v_requested, 't-transfer-new', 3)
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 3
  THEN
    RAISE EXCEPTION 'validated owner transfer failed: %', v_result;
  END IF;
  IF (SELECT user_id FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM v_owner_b THEN
    RAISE EXCEPTION 'validated owner transfer did not rebind the device';
  END IF;
  IF (SELECT binding_generation FROM public.widget_instances
      WHERE id = 'd2130000-0000-4000-8000-000000000421') IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'owner transfer promoted a previous-owner sibling';
  END IF;
  IF (SELECT user_id FROM public.widget_instances WHERE id = v_requested) IS DISTINCT FROM v_owner_b THEN
    RAISE EXCEPTION 'requested instance was not created for the new owner';
  END IF;
END;
$t_owner_transfer$;

DO $t_transfer_same_id_rebind$
DECLARE
  v_owner_a UUID := 'd2130000-0000-4000-8000-000000000001';
  v_new_instance UUID := 'd2130000-0000-4000-8000-000000000432';
  v_owner_b UUID := 'd2130000-0000-4000-8000-000000000002';
  v_device UUID := 'd2130000-0000-4000-8000-000000000107';
  v_instance UUID := 'd2130000-0000-4000-8000-000000000431';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'transfer_rebind_observed';
  SELECT public.apply_widget_register_binding(
    v_owner_b,
    pg_temp.t_patch('rotate', v_device, v_owner_b, 't-transfer-rebind',
      pg_temp.t_gen('transfer-rebind-secret'), pg_temp.t_gen('transfer-rebind-token-3'), 3),
    v_observed,
    pg_temp.t_instance(v_instance, 't-transfer-rebind', 3)
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'false'
    OR (v_result->>'status')::INTEGER IS DISTINCT FROM 409
    OR v_result->>'code' IS DISTINCT FROM 'WIDGET_INSTANCE_IDENTITY_CONFLICT'
  THEN
    RAISE EXCEPTION 'same-id cross-owner transfer was not refused: %', v_result;
  END IF;
  IF (SELECT user_id FROM public.widget_instances WHERE id = v_instance) IS DISTINCT FROM v_owner_a
    OR (SELECT installed_at FROM public.widget_instances WHERE id = v_instance) IS DISTINCT FROM '2000-01-01T00:00:00Z'::TIMESTAMPTZ
  THEN
    RAISE EXCEPTION 'refused transfer changed the original owner history';
  END IF;

  SELECT public.apply_widget_register_binding(
    v_owner_b,
    pg_temp.t_patch('rotate', v_device, v_owner_b, 't-transfer-rebind',
      pg_temp.t_gen('transfer-rebind-secret'), pg_temp.t_gen('transfer-rebind-token-3'), 3),
    v_observed,
    pg_temp.t_instance(v_new_instance, 't-transfer-rebind', 3)
  ) INTO v_result;
  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'instance_id')::UUID IS DISTINCT FROM v_new_instance
    OR (SELECT user_id FROM public.widget_instances WHERE id = v_new_instance) IS DISTINCT FROM v_owner_b
    OR (SELECT user_id FROM public.widget_instances WHERE id = v_instance) IS DISTINCT FROM v_owner_a
    OR (SELECT uninstalled_at FROM public.widget_instances WHERE id = v_instance) IS NULL
  THEN
    RAISE EXCEPTION 'new UUID transfer did not preserve old history and activate new owner: %', v_result;
  END IF;
END;
$t_transfer_same_id_rebind$;

DO $t_revoked_prior_binding$
DECLARE
  v_owner UUID := 'd2130000-0000-4000-8000-000000000001';
  v_device UUID := 'd2130000-0000-4000-8000-000000000108';
  v_requested UUID := 'd2130000-0000-4000-8000-000000000445';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'revoked_observed';
  SELECT public.apply_widget_register_binding(
    v_owner,
    pg_temp.t_patch('rotate', v_device, v_owner, 't-revoked',
      pg_temp.t_gen('revoked-secret'), pg_temp.t_gen('revoked-token-3'), 3),
    v_observed,
    pg_temp.t_instance(v_requested, 't-revoked-new', 3)
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 3
  THEN
    RAISE EXCEPTION 'revoked-device rotate failed: %', v_result;
  END IF;
  IF (SELECT revoked_at FROM public.widget_devices WHERE id = v_device) IS NOT NULL THEN
    RAISE EXCEPTION 'revoked device was not revived';
  END IF;
  IF (SELECT binding_generation FROM public.widget_instances
      WHERE id = 'd2130000-0000-4000-8000-000000000441') IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'revoked prior binding promoted a sibling';
  END IF;
END;
$t_revoked_prior_binding$;

DO $t_expired_prior_binding$
DECLARE
  v_owner UUID := 'd2130000-0000-4000-8000-000000000001';
  v_device UUID := 'd2130000-0000-4000-8000-000000000109';
  v_requested UUID := 'd2130000-0000-4000-8000-000000000455';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'expired_observed';
  SELECT public.apply_widget_register_binding(
    v_owner,
    pg_temp.t_patch('rotate', v_device, v_owner, 't-expired',
      pg_temp.t_gen('expired-secret'), pg_temp.t_gen('expired-token-3'), 3),
    v_observed,
    pg_temp.t_instance(v_requested, 't-expired-new', 3)
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 3
  THEN
    RAISE EXCEPTION 'expired-device rotate failed: %', v_result;
  END IF;
  IF (SELECT expires_at FROM public.widget_devices WHERE id = v_device) <= pg_catalog.now() THEN
    RAISE EXCEPTION 'expired device expiry was not refreshed';
  END IF;
  IF (SELECT binding_generation FROM public.widget_instances
      WHERE id = 'd2130000-0000-4000-8000-000000000451') IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'expired prior binding promoted a sibling';
  END IF;
END;
$t_expired_prior_binding$;

DO $t_rebind_reactivation$
DECLARE
  v_owner UUID := 'd2130000-0000-4000-8000-000000000001';
  v_device UUID := 'd2130000-0000-4000-8000-000000000110';
  v_instance UUID := 'd2130000-0000-4000-8000-000000000461';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'rebind_observed';
  SELECT public.apply_widget_register_binding(
    v_owner,
    pg_temp.t_patch('rotate', v_device, v_owner, 't-rebind',
      pg_temp.t_gen('rebind-secret'), pg_temp.t_gen('rebind-token-3'), 3),
    v_observed,
    pg_temp.t_instance(v_instance, 't-rebind', 3)
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'instance_id')::UUID IS DISTINCT FROM v_instance
  THEN
    RAISE EXCEPTION 'same-id rebind failed: %', v_result;
  END IF;
  IF (SELECT uninstalled_at FROM public.widget_instances WHERE id = v_instance) IS NOT NULL THEN
    RAISE EXCEPTION 'same-id rebind did not reactivate the instance';
  END IF;
  IF (SELECT installed_at FROM public.widget_instances WHERE id = v_instance) <= '2000-01-01T00:00:00Z'::TIMESTAMPTZ THEN
    RAISE EXCEPTION 'same-id rebind did not refresh installed_at';
  END IF;
END;
$t_rebind_reactivation$;

DO $t_mismatched_instance_fence$
DECLARE
  v_owner UUID := 'd2130000-0000-4000-8000-000000000001';
  v_device UUID := 'd2130000-0000-4000-8000-000000000111';
  v_existing UUID := 'd2130000-0000-4000-8000-000000000471';
  v_requested UUID := 'd2130000-0000-4000-8000-000000000472';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  SELECT payload INTO v_observed FROM pg_temp.t_state WHERE name = 'mismatch_observed';
  SELECT public.apply_widget_register_binding(
    v_owner,
    pg_temp.t_patch('rotate', v_device, v_owner, 't-mismatch',
      pg_temp.t_gen('mismatch-secret'), pg_temp.t_gen('mismatch-token-3'), 3),
    v_observed,
    pg_temp.t_instance(v_requested, 't-mismatch', 3)
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'false'
    OR v_result->>'code' IS DISTINCT FROM 'WIDGET_INSTANCE_IDENTITY_CONFLICT'
  THEN
    RAISE EXCEPTION 'mismatched instance id was not fenced: %', v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'mismatched instance id wrote the device';
  END IF;
  IF (SELECT binding_generation FROM public.widget_instances WHERE id = v_existing) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'mismatched instance id rewrote the canonical instance';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_instances WHERE id = v_requested) THEN
    RAISE EXCEPTION 'mismatched instance id created a duplicate instance';
  END IF;
END;
$t_mismatched_instance_fence$;

RESET ROLE;
DROP TRIGGER t_force_instance_failure ON public.widget_instances;
ROLLBACK;