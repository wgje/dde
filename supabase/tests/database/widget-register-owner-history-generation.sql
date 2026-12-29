-- Synthetic forward regression for 20261213020000_widget_register_owner_history_generation.sql.
-- The merged function must retain production explicit-rotate sibling promotion
-- and owner-scoped instance history. Single transaction, rollback-only.
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

DO $r200_prereq$
DECLARE
  v_function OID := to_regprocedure('public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)');
BEGIN
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'apply_widget_register_binding(uuid,jsonb,jsonb,jsonb) is missing';
  END IF;
  IF NOT has_function_privilege('service_role', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role lacks EXECUTE on apply_widget_register_binding';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid = v_function
      AND md5(prosrc) IN (
        'e0d1375ac51960053cb2b62c66899c7f', -- owner history and sibling rotation
        '296260a9f79796ba7becffb3fd8a2c53'  -- adds the instance activation fence
      )
      AND prosrc LIKE '%v_sibling_promotion_eligible%'
      AND prosrc LIKE '%v_owner_changed%'
  ) THEN
    RAISE EXCEPTION 'merged register body is missing sibling promotion or owner history';
  END IF;
END;
$r200_prereq$;

DO $r200_seed$
BEGIN
  INSERT INTO auth.users(id) VALUES
    ('e2000000-0000-4000-8000-000000000001'),
    ('e2000000-0000-4000-8000-000000000002')
  ON CONFLICT DO NOTHING;
END;
$r200_seed$;

CREATE OR REPLACE FUNCTION pg_temp.r200_token(p_label TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $r200_token$
  SELECT encode(sha256(convert_to('r200:' || p_label, 'UTF8')), 'hex');
$r200_token$;

CREATE OR REPLACE FUNCTION pg_temp.r200_device_patch(
  p_action TEXT,
  p_device_id UUID,
  p_user_id UUID,
  p_installation_id TEXT,
  p_secret_hash TEXT,
  p_token_hash TEXT,
  p_generation INTEGER
)
RETURNS JSONB
LANGUAGE sql
AS $r200_patch$
  SELECT jsonb_build_object(
    'action', p_action,
    'id', p_device_id,
    'user_id', p_user_id,
    'platform', 'android-widget',
    'installation_id', p_installation_id,
    'secret_hash', p_secret_hash,
    'token_hash', p_token_hash,
    'capabilities', jsonb_build_object('synthetic', true),
    'binding_generation', p_generation,
    'expires_at', '2099-01-01T00:00:00Z',
    'last_bound_user_hash', repeat('d', 64)
  );
$r200_patch$;

CREATE OR REPLACE FUNCTION pg_temp.r200_observed_device(p_device JSONB)
RETURNS JSONB
LANGUAGE sql
AS $r200_observed$
  SELECT jsonb_build_object(
    'id', p_device->>'id',
    'user_id', p_device->>'user_id',
    'platform', p_device->>'platform',
    'installation_id', p_device->>'installation_id',
    'binding_generation', (p_device->>'binding_generation')::INTEGER,
    'token_hash', p_device->>'token_hash',
    'secret_hash', p_device->>'secret_hash',
    'revoked_at', p_device->'revoked_at',
    'expires_at', p_device->>'expires_at'
  );
$r200_observed$;

CREATE OR REPLACE FUNCTION pg_temp.r200_instance(
  p_instance_id UUID,
  p_host_instance_id TEXT,
  p_generation INTEGER
)
RETURNS JSONB
LANGUAGE sql
AS $r200_instance$
  SELECT jsonb_build_object(
    'id', p_instance_id,
    'host_instance_id', p_host_instance_id,
    'size_bucket', 'small',
    'config_scope', 'global-summary',
    'privacy_mode', 'minimal',
    'binding_generation', p_generation
  );
$r200_instance$;

SET LOCAL ROLE postgres;

DO $r200_sibling_promotion_and_owner_history$
DECLARE
  v_owner_a UUID := 'e2000000-0000-4000-8000-000000000001';
  v_owner_b UUID := 'e2000000-0000-4000-8000-000000000002';
  v_device UUID := 'e2000000-0000-4000-8000-000000000101';
  v_primary UUID := 'e2000000-0000-4000-8000-000000000201';
  v_sibling UUID := 'e2000000-0000-4000-8000-000000000202';
  v_new_owner_instance UUID := 'e2000000-0000-4000-8000-000000000203';
  v_secret_hash TEXT := pg_temp.r200_token('device-101-secret');
  v_token_hash TEXT := pg_temp.r200_token('device-101-token');
  v_observed JSONB;
  v_result JSONB;
  v_old_installed TIMESTAMPTZ;
BEGIN
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES(
    v_device, v_owner_a, 'android-widget', 'r200-owner-history-installation',
    v_secret_hash, v_token_hash, '{}'::jsonb, 2, '2099-01-01T00:00:00Z', repeat('a', 64));

  INSERT INTO public.widget_instances(
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at)
  VALUES
    (v_primary, v_device, v_owner_a, 'android-widget', 'r200-primary-host',
     'small', 'global-summary', 'minimal', 2, '2000-01-01T00:00:00Z'),
    (v_sibling, v_device, v_owner_a, 'android-widget', 'r200-sibling-host',
     'small', 'global-summary', 'minimal', 2, '2000-01-01T00:00:00Z');

  SELECT installed_at INTO v_old_installed
  FROM public.widget_instances WHERE id = v_primary;
  SELECT pg_temp.r200_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;

  -- Same-owner explicit rotate with no instance patch: every active sibling at
  -- the exact previous generation must advance to the new generation.
  SELECT public.apply_widget_register_binding(
    v_owner_a,
    pg_temp.r200_device_patch(
      'rotate', v_device, v_owner_a, 'r200-owner-history-installation',
      v_secret_hash, pg_temp.r200_token('device-101-token-next'), 3),
    v_observed,
    NULL
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'same-owner rotate failed: %', v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_instances WHERE id = v_sibling) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'sibling instance was not promoted';
  END IF;
  IF (SELECT uninstalled_at FROM public.widget_instances WHERE id = v_sibling) IS NOT NULL THEN
    RAISE EXCEPTION 'sibling promotion retired the sibling';
  END IF;

  SELECT pg_temp.r200_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;

  -- Cross-owner rotate must retire only the previous owner's rows and insert a
  -- new owner-scoped row even when the host instance id is reused.
  SELECT public.apply_widget_register_binding(
    v_owner_b,
    pg_temp.r200_device_patch(
      'rotate', v_device, v_owner_b, 'r200-owner-history-installation',
      v_secret_hash, pg_temp.r200_token('device-101-token-owner-b'), 4),
    v_observed,
    pg_temp.r200_instance(v_new_owner_instance, 'r200-primary-host', 4)
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 4 THEN
    RAISE EXCEPTION 'cross-owner rotate failed: %', v_result;
  END IF;
  IF (SELECT user_id FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM v_owner_b THEN
    RAISE EXCEPTION 'device was not rebound to owner B';
  END IF;
  IF (SELECT user_id FROM public.widget_instances WHERE id = v_primary) IS DISTINCT FROM v_owner_a
    OR (SELECT installed_at FROM public.widget_instances WHERE id = v_primary) IS DISTINCT FROM v_old_installed
    OR (SELECT binding_generation FROM public.widget_instances WHERE id = v_primary) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'prior-owner primary history changed';
  END IF;
  IF (SELECT uninstalled_at FROM public.widget_instances WHERE id = v_primary) IS NULL
    OR (SELECT uninstalled_at FROM public.widget_instances WHERE id = v_sibling) IS NULL THEN
    RAISE EXCEPTION 'prior-owner instances were not retired';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.widget_instances
    WHERE id = v_new_owner_instance
      AND device_id = v_device
      AND user_id = v_owner_b
      AND host_instance_id = 'r200-primary-host'
      AND binding_generation = 4
      AND uninstalled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'new-owner instance was not created';
  END IF;
  IF (SELECT count(*) FROM public.widget_instances
      WHERE device_id = v_device AND host_instance_id = 'r200-primary-host') <> 2 THEN
    RAISE EXCEPTION 'owner-scoped host history was not retained';
  END IF;
END;
$r200_sibling_promotion_and_owner_history$;

DO $r200_acl$
BEGIN
  IF has_function_privilege('anon','public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)','EXECUTE')
    OR has_function_privilege('authenticated','public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)','EXECUTE')
    OR NOT has_function_privilege('service_role','public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)','EXECUTE')
  THEN
    RAISE EXCEPTION 'merged register ACL drifted';
  END IF;
END;
$r200_acl$;

RESET ROLE;
ROLLBACK;
