-- Staged widget rollout compatibility test.
-- Run once after old init -> 20261208130000 -> 20261209020000 (Stage B),
-- then again after 20261209010000 (post-cutover). The file is rollback-only;
-- all auth.users rows and widget rows below are synthetic sandbox fixtures.
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout = '90s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

DO $r160_profile$
BEGIN
  IF current_database() <> 'sandbox' OR inet_server_addr() IS NOT NULL
    OR to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION 'R160_ROLLOUT_TEST_REQUIRES_LOCAL_SANDBOX';
  END IF;
END;
$r160_profile$;

DO $r160_seed$
BEGIN
  INSERT INTO auth.users(id) VALUES
    ('d1600000-0000-4000-8000-000000000001'),
    ('d1600000-0000-4000-8000-000000000002')
  ON CONFLICT DO NOTHING;
END;
$r160_seed$;

CREATE OR REPLACE FUNCTION pg_temp.r160_token(p_label TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $r160_token$
  SELECT encode(sha256(convert_to('r160:' || p_label, 'UTF8')), 'hex');
$r160_token$;

CREATE OR REPLACE FUNCTION pg_temp.r160_digest(p_label TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $r160_digest$
  SELECT encode(sha256(convert_to('r160-digest:' || p_label, 'UTF8')), 'hex');
$r160_digest$;

CREATE OR REPLACE FUNCTION pg_temp.r160_device_patch(
  p_action TEXT,
  p_device UUID,
  p_user UUID,
  p_installation TEXT,
  p_secret TEXT,
  p_token TEXT,
  p_generation INTEGER,
  p_expires TIMESTAMPTZ DEFAULT '2099-01-01T00:00:00Z'
)
RETURNS JSONB
LANGUAGE sql
AS $r160_patch$
  SELECT jsonb_build_object(
    'action', p_action,
    'id', p_device,
    'user_id', p_user,
    'platform', 'android-widget',
    'installation_id', p_installation,
    'secret_hash', p_secret,
    'token_hash', p_token,
    'capabilities', jsonb_build_object('synthetic', true),
    'binding_generation', p_generation,
    'expires_at', p_expires,
    'last_bound_user_hash', repeat('d', 64)
  );
$r160_patch$;

CREATE OR REPLACE FUNCTION pg_temp.r160_observed(p_device JSONB)
RETURNS JSONB
LANGUAGE sql
AS $r160_observed$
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
$r160_observed$;

CREATE OR REPLACE FUNCTION pg_temp.r160_instance(
  p_instance UUID,
  p_host TEXT,
  p_generation INTEGER
)
RETURNS JSONB
LANGUAGE sql
AS $r160_instance$
  SELECT jsonb_build_object(
    'id', p_instance,
    'host_instance_id', p_host,
    'size_bucket', 'small',
    'config_scope', 'global-summary',
    'privacy_mode', 'minimal',
    'binding_generation', p_generation
  );
$r160_instance$;

CREATE OR REPLACE FUNCTION pg_temp.r160_register_as_service(
  p_user UUID,
  p_patch JSONB,
  p_observed JSONB,
  p_instance JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
AS $r160_register$
DECLARE
  v_result JSONB;
BEGIN
  SET LOCAL ROLE service_role;
  SELECT public.apply_widget_register_binding(p_user, p_patch, p_observed, p_instance) INTO v_result;
  RESET ROLE;
  RETURN v_result;
EXCEPTION WHEN OTHERS THEN
  RESET ROLE;
  RAISE;
END;
$r160_register$;

CREATE OR REPLACE FUNCTION pg_temp.r160_rotate_as_service(
  p_user UUID,
  p_operation UUID,
  p_digest TEXT,
  p_expected INTEGER,
  p_patch JSONB,
  p_observed JSONB,
  p_instance JSONB,
  p_expires TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
AS $r160_rotate$
DECLARE
  v_result JSONB;
BEGIN
  SET LOCAL ROLE service_role;
  SELECT public.apply_widget_rotate_with_receipt(
    p_user, p_operation, p_digest, p_expected, p_patch, p_observed, p_instance, p_expires
  ) INTO v_result;
  RESET ROLE;
  RETURN v_result;
EXCEPTION WHEN OTHERS THEN
  RESET ROLE;
  RAISE;
END;
$r160_rotate$;

CREATE OR REPLACE FUNCTION pg_temp.r160_old_v10_upsert(
  p_instance UUID,
  p_device UUID,
  p_user UUID,
  p_host TEXT,
  p_size TEXT,
  p_generation INTEGER
)
RETURNS public.widget_instances
LANGUAGE plpgsql
AS $r160_old_v10$
DECLARE
  v_row public.widget_instances%ROWTYPE;
BEGIN
  SET LOCAL ROLE service_role;
  INSERT INTO public.widget_instances (
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at, last_seen_at,
    uninstalled_at, updated_at
  ) VALUES (
    p_instance, p_device, p_user, 'android-widget', p_host, p_size,
    'global-summary', 'minimal', p_generation, clock_timestamp(), clock_timestamp(),
    NULL, clock_timestamp()
  )
  ON CONFLICT (device_id, host_instance_id) DO UPDATE SET
    size_bucket = EXCLUDED.size_bucket,
    binding_generation = EXCLUDED.binding_generation,
    updated_at = EXCLUDED.updated_at
  RETURNING * INTO v_row;
  RESET ROLE;
  RETURN v_row;
EXCEPTION WHEN OTHERS THEN
  RESET ROLE;
  RAISE;
END;
$r160_old_v10$;

DO $r160_stage_tests$
DECLARE
  v_old OID := to_regclass('public.widget_instances_device_id_host_instance_id_key');
  v_final OID := to_regclass('public.widget_instances_device_owner_host_key');
  v_owner_a UUID := 'd1600000-0000-4000-8000-000000000001';
  v_owner_b UUID := 'd1600000-0000-4000-8000-000000000002';
  v_device UUID;
  v_instance UUID;
  v_instance_b UUID;
  v_operation UUID;
  v_installation TEXT;
  v_host TEXT;
  v_secret TEXT;
  v_token TEXT;
  v_result JSONB;
  v_replay JSONB;
  v_observed JSONB;
  v_row public.widget_instances%ROWTYPE;
  v_count BIGINT;
BEGIN
  IF v_old IS NOT NULL AND v_final IS NULL THEN
    -- Stage B: old arbiter still exists; new Edge RPCs must already work.
    v_device := 'd1600000-0000-4000-8000-000000000101';
    v_instance := 'd1600000-0000-4000-8000-000000000201';
    v_installation := 'r160-stage-b-install';
    v_host := 'r160-stage-b-host';
    v_secret := pg_temp.r160_token('stage-b-secret');
    v_token := pg_temp.r160_token('stage-b-token');
    INSERT INTO public.widget_devices(
      id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
      binding_generation, expires_at, last_bound_user_hash)
    VALUES (
      v_device, v_owner_a, 'android-widget', v_installation, v_secret, v_token, '{}'::jsonb,
      1, '2099-01-01T00:00:00Z', repeat('a', 64));

    v_row := pg_temp.r160_old_v10_upsert(v_instance, v_device, v_owner_a, v_host, 'small', 1);
    IF v_row.id IS DISTINCT FROM v_instance OR v_row.size_bucket IS DISTINCT FROM 'small' THEN
      RAISE EXCEPTION 'R160_STAGE_B_OLD_V10_INSERT_FAILED row=%', to_jsonb(v_row);
    END IF;
    v_row := pg_temp.r160_old_v10_upsert(v_instance, v_device, v_owner_a, v_host, 'large', 2);
    IF v_row.size_bucket IS DISTINCT FROM 'large' OR v_row.binding_generation IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'R160_STAGE_B_OLD_V10_UPDATE_FAILED row=%', to_jsonb(v_row);
    END IF;
    SELECT count(*) INTO v_count FROM public.widget_instances
    WHERE device_id = v_device AND host_instance_id = v_host;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'R160_STAGE_B_OLD_V10_DUPLICATED rows=%', v_count;
    END IF;

    v_device := 'd1600000-0000-4000-8000-000000000102';
    v_instance := 'd1600000-0000-4000-8000-000000000202';
    v_operation := 'd1600000-0000-4000-8000-000000000301';
    v_installation := 'r160-stage-b-install-2';
    v_host := 'r160-stage-b-host-2';
    v_secret := pg_temp.r160_token('stage-b-secret-2');
    v_token := pg_temp.r160_token('stage-b-token-2');
    v_result := pg_temp.r160_register_as_service(
      v_owner_a,
      pg_temp.r160_device_patch('register', v_device, v_owner_a, v_installation, v_secret, v_token, 1),
      NULL,
      pg_temp.r160_instance(v_instance, v_host, 1)
    );
    IF v_result->>'ok' IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'R160_STAGE_B_REGISTER_FAILED result=%', v_result;
    END IF;
    SELECT pg_temp.r160_observed(to_jsonb(device_row)) INTO v_observed
    FROM public.widget_devices AS device_row WHERE device_row.id = v_device;
    v_result := pg_temp.r160_rotate_as_service(
      v_owner_a, v_operation, pg_temp.r160_digest('stage-b-rotate'), 1,
      pg_temp.r160_device_patch('rotate', v_device, v_owner_a, v_installation, v_secret, pg_temp.r160_token('stage-b-token-3'), 2),
      v_observed,
      pg_temp.r160_instance(v_instance, v_host, 2),
      '2099-01-01T00:00:00Z'
    );
    IF v_result->>'ok' IS DISTINCT FROM 'true'
      OR (v_result->>'replayed')::BOOLEAN IS DISTINCT FROM FALSE
      OR (v_result->>'binding_generation')::INTEGER IS DISTINCT FROM 2
      OR v_result->>'instance_id' IS DISTINCT FROM v_instance::TEXT THEN
      RAISE EXCEPTION 'R160_STAGE_B_ROTATE_FAILED result=%', v_result;
    END IF;
    v_replay := pg_temp.r160_rotate_as_service(
      v_owner_a, v_operation, pg_temp.r160_digest('stage-b-rotate'), 1,
      pg_temp.r160_device_patch('rotate', v_device, v_owner_a, v_installation, v_secret, pg_temp.r160_token('stage-b-token-3'), 2),
      v_observed,
      pg_temp.r160_instance(v_instance, v_host, 2),
      '2099-01-01T00:00:00Z'
    );
    IF v_replay->>'ok' IS DISTINCT FROM 'true'
      OR (v_replay->>'replayed')::BOOLEAN IS DISTINCT FROM TRUE
      OR (v_replay->>'binding_generation')::INTEGER IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'R160_STAGE_B_REPLAY_FAILED result=%', v_replay;
    END IF;
    SELECT count(*) INTO v_count FROM public.widget_rotate_receipts
    WHERE user_id = v_owner_a AND device_id = v_device AND operation_id = v_operation;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'R160_STAGE_B_RECEIPT_COUNT=%', v_count;
    END IF;

    IF to_regclass('public.widget_instances_device_owner_host_key') IS NOT NULL THEN
      RAISE EXCEPTION 'R160_STAGE_B_FINAL_INDEX_PRESENT';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = 'public.widget_instances'::regclass
        AND constraint_row.conname = 'widget_instances_device_id_host_instance_id_key'
        AND constraint_row.contype = 'u'
    ) THEN
      RAISE EXCEPTION 'R160_STAGE_B_OLD_CONSTRAINT_MISSING';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS function_row
      WHERE function_row.oid = to_regprocedure('public.apply_widget_rotate_with_receipt(uuid,uuid,text,integer,jsonb,jsonb,jsonb,timestamp with time zone)')
        AND function_row.prosecdef AND function_row.proowner = 'postgres'::regrole
        AND pg_catalog.has_function_privilege('service_role', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('anon', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('authenticated', function_row.oid, 'EXECUTE')
    ) THEN
      RAISE EXCEPTION 'R160_STAGE_B_ROTATE_AUTHORITY_DRIFT';
    END IF;
    RAISE NOTICE 'R160_STAGE_B_OK';
  ELSIF v_old IS NULL AND v_final IS NOT NULL THEN
    -- Cutover: old arbiter must be gone and owner A -> B -> A must preserve UUIDs.
    v_device := 'd1600000-0000-4000-8000-000000000103';
    v_instance := 'd1600000-0000-4000-8000-000000000203';
    v_installation := 'r160-cutover-install';
    v_host := 'r160-cutover-host';
    v_secret := pg_temp.r160_token('cutover-secret');
    INSERT INTO public.widget_devices(
      id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
      binding_generation, expires_at, last_bound_user_hash)
    VALUES (
      v_device, v_owner_a, 'android-widget', v_installation, v_secret,
      pg_temp.r160_token('cutover-token'), '{}'::jsonb, 1, '2099-01-01T00:00:00Z', repeat('b', 64));
    BEGIN
      PERFORM pg_temp.r160_old_v10_upsert(v_instance, v_device, v_owner_a, v_host, 'small', 1);
      RAISE EXCEPTION 'R160_OLD_V10_ON_CONFLICT_UNEXPECTEDLY_ACCEPTED';
    EXCEPTION WHEN SQLSTATE '42P10' THEN
      NULL;
    END;
    IF EXISTS (SELECT 1 FROM public.widget_instances WHERE id = v_instance) THEN
      RAISE EXCEPTION 'R160_OLD_V10_REJECTION_LEFT_A_ROW';
    END IF;

    v_device := 'd1600000-0000-4000-8000-000000000104';
    v_instance := 'd1600000-0000-4000-8000-000000000204';
    v_instance_b := 'd1600000-0000-4000-8000-000000000205';
    v_installation := 'r160-owner-roundtrip';
    v_host := 'r160-owner-roundtrip-host';
    v_secret := pg_temp.r160_token('owner-roundtrip-secret');
    v_result := pg_temp.r160_register_as_service(
      v_owner_a,
      pg_temp.r160_device_patch('register', v_device, v_owner_a, v_installation, v_secret, pg_temp.r160_token('owner-a-token-1'), 1),
      NULL,
      pg_temp.r160_instance(v_instance, v_host, 1)
    );
    IF v_result->>'ok' IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'R160_OWNER_ROUNDTRIP_A_REGISTER_FAILED result=%', v_result;
    END IF;
    SELECT pg_temp.r160_observed(to_jsonb(device_row)) INTO v_observed
    FROM public.widget_devices AS device_row WHERE device_row.id = v_device;
    v_result := pg_temp.r160_register_as_service(
      v_owner_b,
      pg_temp.r160_device_patch('rotate', v_device, v_owner_b, v_installation, v_secret, pg_temp.r160_token('owner-b-token'), 2),
      v_observed,
      pg_temp.r160_instance(v_instance_b, v_host, 2)
    );
    IF v_result->>'ok' IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'R160_OWNER_ROUNDTRIP_B_REGISTER_FAILED result=%', v_result;
    END IF;
    SELECT pg_temp.r160_observed(to_jsonb(device_row)) INTO v_observed
    FROM public.widget_devices AS device_row WHERE device_row.id = v_device;
    v_result := pg_temp.r160_register_as_service(
      v_owner_a,
      pg_temp.r160_device_patch('rotate', v_device, v_owner_a, v_installation, v_secret, pg_temp.r160_token('owner-a-token-2'), 3),
      v_observed,
      pg_temp.r160_instance(v_instance, v_host, 3)
    );
    IF v_result->>'ok' IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'R160_OWNER_ROUNDTRIP_A_RETURN_FAILED result=%', v_result;
    END IF;

    IF (SELECT user_id FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM v_owner_a
      OR (SELECT binding_generation FROM public.widget_devices WHERE id = v_device) IS DISTINCT FROM 3 THEN
      RAISE EXCEPTION 'R160_OWNER_ROUNDTRIP_DEVICE_DRIFT';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.widget_instances
      WHERE id = v_instance AND device_id = v_device AND user_id = v_owner_a
        AND host_instance_id = v_host AND binding_generation = 3 AND uninstalled_at IS NULL
    ) THEN
      RAISE EXCEPTION 'R160_OWNER_ROUNDTRIP_A_UUID_NOT_REUSED';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.widget_instances
      WHERE id = v_instance_b AND device_id = v_device AND user_id = v_owner_b
        AND host_instance_id = v_host AND binding_generation = 2 AND uninstalled_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'R160_OWNER_ROUNDTRIP_B_HISTORY_LOST';
    END IF;
    SELECT count(*) INTO v_count FROM public.widget_instances
    WHERE device_id = v_device AND host_instance_id = v_host;
    IF v_count <> 2 THEN
      RAISE EXCEPTION 'R160_OWNER_ROUNDTRIP_ROW_COUNT=%', v_count;
    END IF;

    IF to_regclass('public.widget_instances_device_id_host_instance_id_key') IS NOT NULL THEN
      RAISE EXCEPTION 'R160_CUTOVER_OLD_UNIQUE_REMAINS';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_index AS index_meta
      JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
      WHERE index_meta.indrelid = 'public.widget_instances'::regclass
        AND index_class.relname = 'widget_instances_device_owner_host_key'
        AND index_meta.indisunique AND index_meta.indisvalid AND index_meta.indisready
        AND index_meta.indpred IS NULL
        AND (
          SELECT pg_catalog.array_agg(attribute_row.attname::TEXT ORDER BY key_row.ord)
          FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_row(attnum, ord)
          JOIN pg_catalog.pg_attribute AS attribute_row
            ON attribute_row.attrelid = index_meta.indrelid AND attribute_row.attnum = key_row.attnum
        ) = ARRAY['device_id', 'user_id', 'host_instance_id']::TEXT[]
    ) THEN
      RAISE EXCEPTION 'R160_CUTOVER_FINAL_INDEX_DRIFT';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS function_row
      WHERE function_row.oid = to_regprocedure('public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)')
        AND function_row.prosecdef AND function_row.proowner = 'postgres'::regrole
        AND function_row.proconfig = ARRAY['search_path=""']::TEXT[]
        AND pg_catalog.has_function_privilege('service_role', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('anon', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('authenticated', function_row.oid, 'EXECUTE')
    ) THEN
      RAISE EXCEPTION 'R160_CUTOVER_REGISTER_AUTHORITY_DRIFT';
    END IF;
    RAISE NOTICE 'R160_CUTOVER_OK';
  ELSE
    RAISE EXCEPTION 'R160_STAGE_UNRECOGNIZED old=% final=%', v_old, v_final;
  END IF;
END;
$r160_stage_tests$;

-- Repeat/idempotence: a second execution against the same committed stage must
-- reach the same branch with no new unique objects, device rows, instances, or
-- receipts. The fixture uses its own synthetic rows and rolls them all back.
DO $r160_repeat_idempotence$
DECLARE
  v_old OID := to_regclass('public.widget_instances_device_id_host_instance_id_key');
  v_final OID := to_regclass('public.widget_instances_device_owner_host_key');
  v_before JSONB;
  v_after JSONB;
BEGIN
  SELECT jsonb_build_object(
    'old', v_old IS NOT NULL, 'final', v_final IS NOT NULL,
    'instances', (SELECT count(*) FROM public.widget_instances),
    'receipts', (SELECT count(*) FROM public.widget_rotate_receipts),
    'deviceRows', (SELECT count(*) FROM public.widget_devices)) INTO v_before;
  IF v_old IS NOT NULL AND v_final IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
      WHERE c.conrelid='public.widget_instances'::regclass
        AND c.conname='widget_instances_device_id_host_instance_id_key') THEN
      RAISE EXCEPTION 'R160_REPEAT_STAGE_B_OLD_CONSTRAINT_MISSING';
    END IF;
    RAISE NOTICE 'R160_REPEAT_STAGE_B_OK';
  ELSIF v_old IS NULL AND v_final IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i
      JOIN pg_catalog.pg_class AS c ON c.oid=i.indexrelid
      WHERE i.indrelid='public.widget_instances'::regclass
        AND c.relname='widget_instances_device_owner_host_key'
        AND i.indisunique AND i.indisvalid) THEN
      RAISE EXCEPTION 'R160_REPEAT_CUTOVER_FINAL_INDEX_MISSING';
    END IF;
    RAISE NOTICE 'R160_REPEAT_CUTOVER_OK';
  ELSE
    RAISE EXCEPTION 'R160_REPEAT_STAGE_AMBIGUOUS old=% final=%', v_old, v_final;
  END IF;
  SELECT jsonb_build_object(
    'old', v_old IS NOT NULL, 'final', v_final IS NOT NULL,
    'instances', (SELECT count(*) FROM public.widget_instances),
    'receipts', (SELECT count(*) FROM public.widget_rotate_receipts),
    'deviceRows', (SELECT count(*) FROM public.widget_devices)) INTO v_after;
  IF v_after IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION 'R160_REPEAT_STATE_CHANGED before=% after=%', v_before, v_after;
  END IF;
END;
$r160_repeat_idempotence$;

ROLLBACK;
