-- Synthetic PostgreSQL behaviour proof for 20261209020000_widget_rotate_receipts.sql.
-- Run only against a prepared, caller-owned Supabase-profile sandbox.
-- This file never starts/stops a container, contacts production, or changes schema.
-- All fixture DML is synthetic and discarded by the final ROLLBACK.
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout='60s';
SET LOCAL lock_timeout='5s';
SET LOCAL TIME ZONE 'UTC';

DO $r139_prerequisites$
DECLARE
  v_function OID := to_regprocedure('public.apply_widget_rotate_with_receipt(uuid,uuid,text,integer,jsonb,jsonb,jsonb,timestamp with time zone)');
  v_receipts OID := to_regclass('public.widget_rotate_receipts');
  v_rls RECORD;
BEGIN
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'apply_widget_rotate_with_receipt exact signature is missing';
  END IF;
  IF v_receipts IS NULL THEN
    RAISE EXCEPTION 'widget_rotate_receipts is missing';
  END IF;
  SELECT relrowsecurity, relforcerowsecurity INTO v_rls
  FROM pg_catalog.pg_class WHERE oid = v_receipts;
  IF v_rls.relrowsecurity IS NOT TRUE OR v_rls.relforcerowsecurity IS NOT TRUE THEN
    RAISE EXCEPTION 'widget_rotate_receipts RLS must be enabled and forced';
  END IF;
  IF has_table_privilege('anon', v_receipts, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    OR has_table_privilege('authenticated', v_receipts, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    OR has_table_privilege('service_role', v_receipts, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
  THEN
    RAISE EXCEPTION 'widget_rotate_receipts ACL widened beyond definer-only';
  END IF;
  IF has_function_privilege('anon', v_function, 'EXECUTE')
    OR has_function_privilege('authenticated', v_function, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'client role gained EXECUTE on apply_widget_rotate_with_receipt';
  END IF;
  IF NOT has_function_privilege('service_role', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role lacks EXECUTE on apply_widget_rotate_with_receipt';
  END IF;
END;
$r139_prerequisites$;

DO $r139_seed$
BEGIN
  INSERT INTO auth.users(id) VALUES
    ('d1390000-0000-4000-8000-000000000001'),
    ('d1390000-0000-4000-8000-000000000002')
  ON CONFLICT DO NOTHING;
END;
$r139_seed$;

CREATE OR REPLACE FUNCTION pg_temp.r139_token(p_label TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $r139_token$
  SELECT encode(sha256(convert_to('r139:' || p_label, 'UTF8')), 'hex');
$r139_token$;

CREATE OR REPLACE FUNCTION pg_temp.r139_digest(p_label TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $r139_digest$
  SELECT encode(sha256(convert_to('r139-digest:' || p_label, 'UTF8')), 'hex');
$r139_digest$;

CREATE OR REPLACE FUNCTION pg_temp.r139_device_patch(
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
AS $r139_patch$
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
    'expires_at', p_expires_at,
    'last_bound_user_hash', repeat('d', 64)
  );
$r139_patch$;

CREATE OR REPLACE FUNCTION pg_temp.r139_observed_device(p_device JSONB)
RETURNS JSONB
LANGUAGE sql
AS $r139_observed$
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
$r139_observed$;

CREATE OR REPLACE FUNCTION pg_temp.r139_instance(
  p_instance_id UUID,
  p_host_instance_id TEXT,
  p_generation INTEGER
)
RETURNS JSONB
LANGUAGE sql
AS $r139_instance$
  SELECT jsonb_build_object(
    'id', p_instance_id,
    'host_instance_id', p_host_instance_id,
    'size_bucket', 'small',
    'config_scope', 'global-summary',
    'privacy_mode', 'minimal',
    'binding_generation', p_generation
  );
$r139_instance$;

-- Fault injection is scoped to one operation id and one device id so every
-- other assertion still exercises the unmodified production path.
CREATE OR REPLACE FUNCTION pg_temp.r139_fail_receipt_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $r139_fail_receipt$
BEGIN
  IF NEW.operation_id = 'd1390000-0000-4000-8000-000000000341'::uuid THEN
    RAISE EXCEPTION 'R139_FORCED_RECEIPT_INSERT_FAILURE';
  END IF;
  RETURN NEW;
END;
$r139_fail_receipt$;

CREATE TRIGGER r139_force_receipt_failure
BEFORE INSERT ON public.widget_rotate_receipts
FOR EACH ROW EXECUTE FUNCTION pg_temp.r139_fail_receipt_insert();

CREATE OR REPLACE FUNCTION pg_temp.r139_force_generation_drift()
RETURNS trigger
LANGUAGE plpgsql
AS $r139_force_generation$
BEGIN
  IF NEW.id = 'd1390000-0000-4000-8000-000000000106'::uuid THEN
    NEW.binding_generation := NEW.binding_generation + 1;
  END IF;
  RETURN NEW;
END;
$r139_force_generation$;

CREATE TRIGGER r139_force_generation_drift
BEFORE UPDATE ON public.widget_devices
FOR EACH ROW EXECUTE FUNCTION pg_temp.r139_force_generation_drift();

CREATE OR REPLACE FUNCTION pg_temp.r139_force_token_drift()
RETURNS trigger
LANGUAGE plpgsql
AS $r139_force_token$
BEGIN
  IF NEW.id = 'd1390000-0000-4000-8000-000000000107'::uuid THEN
    NEW.token_hash := pg_temp.r139_token('device-107-drifted');
  END IF;
  RETURN NEW;
END;
$r139_force_token$;

CREATE TRIGGER r139_force_token_drift
BEFORE UPDATE ON public.widget_devices
FOR EACH ROW EXECUTE FUNCTION pg_temp.r139_force_token_drift();

-- The production RPC must be exercised with service_role privileges, while
-- receipt readback stays with the postgres test observer (service_role has no
-- direct table grants). The helper only switches role for the RPC call and
-- resets it before any assertion reads fixture state.

DO $r139_service_role_direct_read_denied$
DECLARE
  v_count BIGINT;
BEGIN
  IF has_table_privilege('service_role', 'public.widget_rotate_receipts', 'SELECT') THEN
    RAISE EXCEPTION 'service_role unexpectedly has direct receipt SELECT';
  END IF;
  BEGIN
    SET LOCAL ROLE service_role;
    BEGIN
      SELECT count(*) INTO v_count FROM public.widget_rotate_receipts;
      RAISE EXCEPTION 'service_role direct receipt SELECT was allowed';
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  EXCEPTION WHEN OTHERS THEN
    RESET ROLE;
    RAISE;
  END;
  RESET ROLE;
END;
$r139_service_role_direct_read_denied$;

-- In-transaction role switch keeps receipt rows observable to the postgres
-- test runner while the production RPC itself still executes as service_role.
CREATE OR REPLACE FUNCTION pg_temp.r139_call_as_service(
  p_user_id UUID,
  p_operation_id UUID,
  p_request_digest TEXT,
  p_expected_generation INTEGER,
  p_device_patch JSONB,
  p_observed_device JSONB,
  p_instance JSONB,
  p_binding_expires_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
AS $r139_call_as_service$
DECLARE
  v_result JSONB;
BEGIN
  SET LOCAL ROLE service_role;
  SELECT public.apply_widget_rotate_with_receipt(
    p_user_id, p_operation_id, p_request_digest, p_expected_generation,
    p_device_patch, p_observed_device, p_instance, p_binding_expires_at
  ) INTO v_result;
  RESET ROLE;
  RETURN v_result;
EXCEPTION WHEN OTHERS THEN
  RESET ROLE;
  RAISE;
END;
$r139_call_as_service$;

DO $r139_fresh_and_replay$
DECLARE
  v_owner UUID := 'd1390000-0000-4000-8000-000000000001';
  v_device UUID := 'd1390000-0000-4000-8000-000000000101';
  v_instance UUID := 'd1390000-0000-4000-8000-000000000201';
  v_operation UUID := 'd1390000-0000-4000-8000-000000000301';
  v_secret TEXT := pg_temp.r139_token('device-101-secret');
  v_token_1 TEXT := pg_temp.r139_token('device-101-token-1');
  v_token_2 TEXT := pg_temp.r139_token('device-101-token-2');
  v_expires TIMESTAMPTZ := '2099-01-01T00:00:00Z';
  v_observed JSONB;
  v_result JSONB;
  v_replay JSONB;
  v_count INTEGER;
BEGIN
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES(
    v_device, v_owner, 'android-widget', 'r139-happy-installation',
    v_secret, v_token_1, '{}'::jsonb, 1, v_expires, repeat('a', 64));
  SELECT pg_temp.r139_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;

  SELECT pg_temp.r139_call_as_service(
    v_owner,
    v_operation,
    pg_temp.r139_digest('operation-301'),
    1,
    pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-happy-installation', v_secret, v_token_2, 2, v_expires),
    v_observed,
    pg_temp.r139_instance(v_instance, 'r139-happy-host', 2),
    v_expires
  ) INTO v_result;

  IF v_result->>'ok' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'fresh rotate failed: %', v_result;
  END IF;
  IF (v_result->>'replayed')::BOOLEAN IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'fresh rotate reported replay: %', v_result;
  END IF;
  IF (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'fresh rotate did not advance to generation 2: %', v_result;
  END IF;
  IF v_result->>'token_hash' IS DISTINCT FROM v_token_2 THEN
    RAISE EXCEPTION 'fresh rotate did not return the patch token hash: %', v_result;
  END IF;
  IF v_result->>'instance_id' IS DISTINCT FROM v_instance::TEXT THEN
    RAISE EXCEPTION 'fresh rotate did not return the instance id: %', v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 2
    OR (SELECT token_hash FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM v_token_2
  THEN
    RAISE EXCEPTION 'fresh rotate did not commit device generation and token hash';
  END IF;
  SELECT count(*) INTO v_count FROM public.widget_rotate_receipts r
  WHERE r.user_id = v_owner AND r.device_id = v_device AND r.operation_id = v_operation;
  IF v_count IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'fresh rotate wrote % receipts instead of 1', v_count;
  END IF;
  IF (SELECT instance_id FROM public.widget_rotate_receipts r
      WHERE r.user_id = v_owner AND r.device_id = v_device AND r.operation_id = v_operation)
    IS DISTINCT FROM v_instance
  THEN
    RAISE EXCEPTION 'fresh receipt did not record the instance id';
  END IF;

  -- A retry may carry a freshly derived expiry; the committed receipt keeps
  -- the original expiry and token hash.
  SELECT pg_temp.r139_call_as_service(
    v_owner,
    v_operation,
    pg_temp.r139_digest('operation-301'),
    1,
    pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-happy-installation', v_secret, v_token_2, 2, '2098-01-01T00:00:00Z'),
    v_observed,
    pg_temp.r139_instance(v_instance, 'r139-happy-host', 2),
    '2098-01-01T00:00:00Z'
  ) INTO v_replay;

  IF v_replay->>'ok' IS DISTINCT FROM 'true'
    OR (v_replay->>'replayed')::BOOLEAN IS DISTINCT FROM TRUE
    OR (v_replay->>'binding_generation')::INTEGER IS DISTINCT FROM 2
    OR v_replay->>'token_hash' IS DISTINCT FROM v_token_2
    OR (v_replay->>'binding_expires_at')::TIMESTAMPTZ IS DISTINCT FROM v_expires
  THEN
    RAISE EXCEPTION 'replay did not return the committed receipt: %', v_replay;
  END IF;
  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'replay advanced the device generation';
  END IF;
  SELECT count(*) INTO v_count FROM public.widget_rotate_receipts r
  WHERE r.user_id = v_owner AND r.device_id = v_device AND r.operation_id = v_operation;
  IF v_count IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'replay wrote % receipts instead of keeping 1', v_count;
  END IF;
END;
$r139_fresh_and_replay$;

DO $r139_operation_conflicts$
DECLARE
  v_owner UUID := 'd1390000-0000-4000-8000-000000000001';
  v_device UUID := 'd1390000-0000-4000-8000-000000000101';
  v_instance UUID := 'd1390000-0000-4000-8000-000000000201';
  v_operation UUID := 'd1390000-0000-4000-8000-000000000301';
  v_stale_operation UUID := 'd1390000-0000-4000-8000-000000000302';
  v_secret TEXT := pg_temp.r139_token('device-101-secret');
  v_token_2 TEXT := pg_temp.r139_token('device-101-token-2');
  v_expires TIMESTAMPTZ := '2099-01-01T00:00:00Z';
  v_result JSONB;
  v_count INTEGER;
BEGIN
  SELECT pg_temp.r139_call_as_service(
    v_owner,
    v_operation,
    pg_temp.r139_digest('operation-301-different'),
    1,
    pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-happy-installation', v_secret, v_token_2, 2, v_expires),
    NULL,
    NULL,
    v_expires
  ) INTO v_result;
  IF v_result->>'code' IS DISTINCT FROM 'WIDGET_ROTATE_OPERATION_CONFLICT' THEN
    RAISE EXCEPTION 'digest reuse was not an operation conflict: %', v_result;
  END IF;

  SELECT pg_temp.r139_call_as_service(
    v_owner,
    v_operation,
    pg_temp.r139_digest('operation-301'),
    2,
    pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-happy-installation', v_secret, v_token_2, 2, v_expires),
    NULL,
    NULL,
    v_expires
  ) INTO v_result;
  IF v_result->>'code' IS DISTINCT FROM 'WIDGET_ROTATE_OPERATION_CONFLICT' THEN
    RAISE EXCEPTION 'expected-generation reuse was not an operation conflict: %', v_result;
  END IF;

  SELECT pg_temp.r139_call_as_service(
    v_owner,
    v_stale_operation,
    pg_temp.r139_digest('operation-302'),
    1,
    pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-happy-installation', v_secret, v_token_2, 2, v_expires),
    NULL,
    NULL,
    v_expires
  ) INTO v_result;
  IF v_result->>'code' IS DISTINCT FROM 'STALE_BINDING_GENERATION'
    OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION 'new operation on the old generation was not stale: %', v_result;
  END IF;
  SELECT count(*) INTO v_count FROM public.widget_rotate_receipts r
  WHERE r.user_id = v_owner AND r.device_id = v_device AND r.operation_id = v_stale_operation;
  IF v_count IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'stale operation wrote a receipt';
  END IF;
  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'stale operation changed the device generation';
  END IF;
END;
$r139_operation_conflicts$;

DO $r139_cross_owner_replay$
DECLARE
  v_owner_a UUID := 'd1390000-0000-4000-8000-000000000001';
  v_owner_b UUID := 'd1390000-0000-4000-8000-000000000002';
  v_device UUID := 'd1390000-0000-4000-8000-000000000102';
  v_instance_b UUID := 'd1390000-0000-4000-8000-000000000202';
  v_operation_a UUID := 'd1390000-0000-4000-8000-000000000311';
  v_operation_b UUID := 'd1390000-0000-4000-8000-000000000312';
  v_secret TEXT := pg_temp.r139_token('device-102-secret');
  v_token_1 TEXT := pg_temp.r139_token('device-102-token-1');
  v_token_2 TEXT := pg_temp.r139_token('device-102-token-2');
  v_token_3 TEXT := pg_temp.r139_token('device-102-token-3');
  v_expires TIMESTAMPTZ := '2099-01-01T00:00:00Z';
  v_observed JSONB;
  v_result JSONB;
  v_replay JSONB;
BEGIN
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES(
    v_device, v_owner_a, 'android-widget', 'r139-cross-owner-installation',
    v_secret, v_token_1, '{}'::jsonb, 1, v_expires, repeat('b', 64));
  SELECT pg_temp.r139_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;

  SELECT pg_temp.r139_call_as_service(
    v_owner_a, v_operation_a, pg_temp.r139_digest('operation-311'), 1,
    pg_temp.r139_device_patch('rotate', v_device, v_owner_a, 'r139-cross-owner-installation', v_secret, v_token_2, 2, v_expires),
    v_observed, NULL, v_expires
  ) INTO v_result;
  IF v_result->>'ok' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'owner A rotate failed: %', v_result;
  END IF;

  SELECT pg_temp.r139_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;
  SELECT pg_temp.r139_call_as_service(
    v_owner_b, v_operation_b, pg_temp.r139_digest('operation-312'), 2,
    pg_temp.r139_device_patch('rotate', v_device, v_owner_b, 'r139-cross-owner-installation', v_secret, v_token_3, 3, v_expires),
    v_observed,
    pg_temp.r139_instance(v_instance_b, 'r139-cross-owner-host', 3),
    v_expires
  ) INTO v_result;
  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'replayed')::BOOLEAN IS DISTINCT FROM FALSE
    OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 3
  THEN
    RAISE EXCEPTION 'matching-secret cross-owner rotate was not allowed: %', v_result;
  END IF;
  IF (SELECT user_id FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM v_owner_b THEN
    RAISE EXCEPTION 'cross-owner rotate did not transfer the device owner';
  END IF;

  SELECT pg_temp.r139_call_as_service(
    v_owner_a, v_operation_a, pg_temp.r139_digest('operation-311'), 1,
    pg_temp.r139_device_patch('rotate', v_device, v_owner_a, 'r139-cross-owner-installation', v_secret, v_token_2, 2, v_expires),
    NULL, NULL, v_expires
  ) INTO v_result;
  IF v_result->>'code' IS DISTINCT FROM 'WIDGET_ROTATE_OWNER_CONFLICT' THEN
    RAISE EXCEPTION 'old owner replay was not rejected: %', v_result;
  END IF;

  SELECT pg_temp.r139_call_as_service(
    v_owner_b, v_operation_b, pg_temp.r139_digest('operation-312'), 2,
    pg_temp.r139_device_patch('rotate', v_device, v_owner_b, 'r139-cross-owner-installation', v_secret, v_token_3, 3, v_expires),
    NULL, NULL, v_expires
  ) INTO v_replay;
  IF v_replay->>'ok' IS DISTINCT FROM 'true'
    OR (v_replay->>'replayed')::BOOLEAN IS DISTINCT FROM TRUE
    OR (v_replay->>'binding_generation')::INTEGER IS DISTINCT FROM 3
  THEN
    RAISE EXCEPTION 'new owner receipt replay failed: %', v_replay;
  END IF;
END;
$r139_cross_owner_replay$;

DO $r139_replay_inactive$
DECLARE
  v_owner UUID := 'd1390000-0000-4000-8000-000000000001';
  v_device UUID := 'd1390000-0000-4000-8000-000000000103';
  v_operation_1 UUID := 'd1390000-0000-4000-8000-000000000321';
  v_operation_2 UUID := 'd1390000-0000-4000-8000-000000000322';
  v_secret TEXT := pg_temp.r139_token('device-103-secret');
  v_token_1 TEXT := pg_temp.r139_token('device-103-token-1');
  v_token_2 TEXT := pg_temp.r139_token('device-103-token-2');
  v_token_3 TEXT := pg_temp.r139_token('device-103-token-3');
  v_expires TIMESTAMPTZ := '2099-01-01T00:00:00Z';
  v_observed JSONB;
  v_result JSONB;
  v_count INTEGER;
BEGIN
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES(
    v_device, v_owner, 'android-widget', 'r139-inactive-installation',
    v_secret, v_token_1, '{}'::jsonb, 1, v_expires, repeat('c', 64));
  SELECT pg_temp.r139_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;
  SELECT pg_temp.r139_call_as_service(
    v_owner, v_operation_1, pg_temp.r139_digest('operation-321'), 1,
    pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-inactive-installation', v_secret, v_token_2, 2, v_expires),
    v_observed, NULL, v_expires
  ) INTO v_result;
  IF v_result->>'ok' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'inactive fixture rotate failed: %', v_result;
  END IF;

  UPDATE public.widget_devices
  SET revoked_at = clock_timestamp(), revoke_reason = 'r139-replay-test'
  WHERE id = v_device;

  SELECT pg_temp.r139_call_as_service(
    v_owner, v_operation_1, pg_temp.r139_digest('operation-321'), 1,
    pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-inactive-installation', v_secret, v_token_2, 2, v_expires),
    NULL, NULL, v_expires
  ) INTO v_result;
  IF v_result->>'code' IS DISTINCT FROM 'WIDGET_ROTATE_RECEIPT_INACTIVE' THEN
    RAISE EXCEPTION 'revoked binding replay was not rejected: %', v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'revoked replay changed the generation';
  END IF;
  SELECT count(*) INTO v_count FROM public.widget_rotate_receipts r
  WHERE r.user_id = v_owner AND r.device_id = v_device AND r.operation_id = v_operation_1;
  IF v_count IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'revoked replay changed the receipt row count';
  END IF;

  SELECT pg_temp.r139_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;
  SELECT pg_temp.r139_call_as_service(
    v_owner, v_operation_2, pg_temp.r139_digest('operation-322'), 2,
    pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-inactive-installation', v_secret, v_token_3, 3, v_expires),
    v_observed, NULL, v_expires
  ) INTO v_result;
  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 3
  THEN
    RAISE EXCEPTION 'fresh rotate could not recover a revoked binding: %', v_result;
  END IF;
  IF (SELECT revoked_at FROM public.widget_devices WHERE id = v_device) IS NOT NULL THEN
    RAISE EXCEPTION 'fresh rotate did not clear revoked_at';
  END IF;

  UPDATE public.widget_devices
  SET expires_at = clock_timestamp() - interval '1 minute'
  WHERE id = v_device;

  SELECT pg_temp.r139_call_as_service(
    v_owner, v_operation_2, pg_temp.r139_digest('operation-322'), 2,
    pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-inactive-installation', v_secret, v_token_3, 3, v_expires),
    NULL, NULL, v_expires
  ) INTO v_result;
  IF v_result->>'code' IS DISTINCT FROM 'WIDGET_ROTATE_RECEIPT_INACTIVE' THEN
    RAISE EXCEPTION 'expired binding replay was not rejected: %', v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'expired replay changed the generation';
  END IF;
END;
$r139_replay_inactive$;

DO $r139_core_failure_no_receipt$
DECLARE
  v_owner UUID := 'd1390000-0000-4000-8000-000000000001';
  v_device UUID := 'd1390000-0000-4000-8000-000000000104';
  v_operation UUID := 'd1390000-0000-4000-8000-000000000331';
  v_secret TEXT := pg_temp.r139_token('device-104-secret');
  v_token_1 TEXT := pg_temp.r139_token('device-104-token-1');
  v_token_2 TEXT := pg_temp.r139_token('device-104-token-2');
  v_expires TIMESTAMPTZ := '2099-01-01T00:00:00Z';
  v_observed JSONB;
  v_result JSONB;
  v_count INTEGER;
BEGIN
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES(
    v_device, v_owner, 'android-widget', 'r139-core-failure-installation',
    v_secret, v_token_1, '{}'::jsonb, 1, v_expires, repeat('e', 64));
  SELECT pg_temp.r139_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;
  v_observed := jsonb_set(v_observed, '{secret_hash}', to_jsonb(repeat('9', 64)::text));

  SELECT pg_temp.r139_call_as_service(
    v_owner, v_operation, pg_temp.r139_digest('operation-331'), 1,
    pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-core-failure-installation', v_secret, v_token_2, 2, v_expires),
    v_observed, NULL, v_expires
  ) INTO v_result;
  IF v_result->>'code' IS DISTINCT FROM 'WIDGET_DEVICE_STALE' THEN
    RAISE EXCEPTION 'core CAS failure did not surface: %', v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 1
    OR (SELECT token_hash FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM v_token_1
  THEN
    RAISE EXCEPTION 'core failure changed the device row';
  END IF;
  SELECT count(*) INTO v_count FROM public.widget_rotate_receipts r
  WHERE r.user_id = v_owner AND r.device_id = v_device AND r.operation_id = v_operation;
  IF v_count IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'core failure wrote a receipt';
  END IF;
END;
$r139_core_failure_no_receipt$;

DO $r139_receipt_insert_rollback$
DECLARE
  v_owner UUID := 'd1390000-0000-4000-8000-000000000001';
  v_device UUID := 'd1390000-0000-4000-8000-000000000105';
  v_instance UUID := 'd1390000-0000-4000-8000-000000000205';
  v_operation UUID := 'd1390000-0000-4000-8000-000000000341';
  v_secret TEXT := pg_temp.r139_token('device-105-secret');
  v_token_1 TEXT := pg_temp.r139_token('device-105-token-1');
  v_token_2 TEXT := pg_temp.r139_token('device-105-token-2');
  v_expires TIMESTAMPTZ := '2099-01-01T00:00:00Z';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES(
    v_device, v_owner, 'android-widget', 'r139-receipt-failure-installation',
    v_secret, v_token_1, '{}'::jsonb, 1, v_expires, repeat('f', 64));
  SELECT pg_temp.r139_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;

  BEGIN
    SELECT pg_temp.r139_call_as_service(
      v_owner, v_operation, pg_temp.r139_digest('operation-341'), 1,
      pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-receipt-failure-installation', v_secret, v_token_2, 2, v_expires),
      v_observed,
      pg_temp.r139_instance(v_instance, 'r139-receipt-failure-host', 2),
      v_expires
    ) INTO v_result;
    RAISE EXCEPTION 'forced receipt failure returned %', v_result;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%R139_FORCED_RECEIPT_INSERT_FAILURE%' THEN RAISE; END IF;
  END;

  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 1
    OR (SELECT token_hash FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM v_token_1
  THEN
    RAISE EXCEPTION 'receipt insert failure did not roll back the device write';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_instances WHERE id = v_instance) THEN
    RAISE EXCEPTION 'receipt insert failure left an instance row';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_rotate_receipts r
             WHERE r.user_id = v_owner AND r.device_id = v_device AND r.operation_id = v_operation)
  THEN
    RAISE EXCEPTION 'receipt insert failure left a receipt row';
  END IF;
END;
$r139_receipt_insert_rollback$;

DO $r139_core_generation_invariant_rollback$
DECLARE
  v_owner UUID := 'd1390000-0000-4000-8000-000000000001';
  v_device UUID := 'd1390000-0000-4000-8000-000000000106';
  v_instance UUID := 'd1390000-0000-4000-8000-000000000206';
  v_operation UUID := 'd1390000-0000-4000-8000-000000000351';
  v_secret TEXT := pg_temp.r139_token('device-106-secret');
  v_token_1 TEXT := pg_temp.r139_token('device-106-token-1');
  v_token_2 TEXT := pg_temp.r139_token('device-106-token-2');
  v_expires TIMESTAMPTZ := '2099-01-01T00:00:00Z';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES(
    v_device, v_owner, 'android-widget', 'r139-generation-invariant-installation',
    v_secret, v_token_1, '{}'::jsonb, 1, v_expires, repeat('7', 64));
  SELECT pg_temp.r139_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;

  BEGIN
    SELECT pg_temp.r139_call_as_service(
      v_owner, v_operation, pg_temp.r139_digest('operation-351'), 1,
      pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-generation-invariant-installation', v_secret, v_token_2, 2, v_expires),
      v_observed,
      pg_temp.r139_instance(v_instance, 'r139-generation-invariant-host', 2),
      v_expires
    ) INTO v_result;
    RAISE EXCEPTION 'generation invariant violation returned %', v_result;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%ROTATE_GENERATION_INVARIANT_VIOLATED%' THEN RAISE; END IF;
  END;

  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 1
    OR (SELECT token_hash FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM v_token_1
  THEN
    RAISE EXCEPTION 'generation invariant failure did not roll back the device write';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_instances WHERE id = v_instance) THEN
    RAISE EXCEPTION 'generation invariant failure left an instance row';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_rotate_receipts r
             WHERE r.user_id = v_owner AND r.device_id = v_device AND r.operation_id = v_operation)
  THEN
    RAISE EXCEPTION 'generation invariant failure wrote a receipt row';
  END IF;
END;
$r139_core_generation_invariant_rollback$;

DO $r139_readback_mismatch_rollback$
DECLARE
  v_owner UUID := 'd1390000-0000-4000-8000-000000000001';
  v_device UUID := 'd1390000-0000-4000-8000-000000000107';
  v_instance UUID := 'd1390000-0000-4000-8000-000000000207';
  v_operation UUID := 'd1390000-0000-4000-8000-000000000361';
  v_secret TEXT := pg_temp.r139_token('device-107-secret');
  v_token_1 TEXT := pg_temp.r139_token('device-107-token-1');
  v_token_2 TEXT := pg_temp.r139_token('device-107-token-2');
  v_expires TIMESTAMPTZ := '2099-01-01T00:00:00Z';
  v_observed JSONB;
  v_result JSONB;
BEGIN
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash)
  VALUES(
    v_device, v_owner, 'android-widget', 'r139-readback-installation',
    v_secret, v_token_1, '{}'::jsonb, 1, v_expires, repeat('8', 64));
  SELECT pg_temp.r139_observed_device(to_jsonb(d)) INTO v_observed
  FROM public.widget_devices d WHERE d.id = v_device;

  BEGIN
    SELECT pg_temp.r139_call_as_service(
      v_owner, v_operation, pg_temp.r139_digest('operation-361'), 1,
      pg_temp.r139_device_patch('rotate', v_device, v_owner, 'r139-readback-installation', v_secret, v_token_2, 2, v_expires),
      v_observed,
      pg_temp.r139_instance(v_instance, 'r139-readback-host', 2),
      v_expires
    ) INTO v_result;
    RAISE EXCEPTION 'readback drift returned %', v_result;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%ROTATE_DEVICE_READBACK_MISMATCH%' THEN RAISE; END IF;
  END;

  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 1
    OR (SELECT token_hash FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM v_token_1
  THEN
    RAISE EXCEPTION 'readback mismatch did not roll back the device write';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_instances WHERE id = v_instance) THEN
    RAISE EXCEPTION 'readback mismatch left an instance row';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_rotate_receipts r
             WHERE r.user_id = v_owner AND r.device_id = v_device AND r.operation_id = v_operation)
  THEN
    RAISE EXCEPTION 'readback mismatch wrote a receipt row';
  END IF;
END;
$r139_readback_mismatch_rollback$;

ROLLBACK;
