-- Synthetic SQL behavior test for 20261213050000_widget_bootstrap_tickets.sql.
-- Requires the candidate migration applied to a prepared Supabase-profile sandbox.
-- This file owns only synthetic fixtures and rolls everything back.
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

DO $r160_prereq$
DECLARE
  v_inspect OID := to_regprocedure('public.inspect_widget_bootstrap_ticket(jsonb,uuid)');
  v_context OID := to_regprocedure('public.redeem_widget_bootstrap_context(jsonb,uuid)');
  v_apply OID := to_regprocedure('public.apply_widget_bootstrap_ticket_binding(jsonb,uuid,jsonb,jsonb,jsonb)');
  v_cleanup OID := to_regprocedure('public.cleanup_widget_bootstrap_ticket_receipts(integer)');
  v_core OID := to_regprocedure('public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)');
  v_table OID := to_regclass('public.widget_bootstrap_receipts');
BEGIN
  IF v_inspect IS NULL OR v_context IS NULL OR v_apply IS NULL
    OR v_cleanup IS NULL OR v_core IS NULL OR v_table IS NULL
  THEN
    RAISE EXCEPTION 'bootstrap ticket RPCs, core RPC, or receipt table are missing';
  END IF;
  IF NOT has_function_privilege('service_role', v_inspect, 'EXECUTE')
    OR NOT has_function_privilege('service_role', v_context, 'EXECUTE')
    OR NOT has_function_privilege('service_role', v_apply, 'EXECUTE')
    OR NOT has_function_privilege('service_role', v_cleanup, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'service_role lacks bootstrap RPC EXECUTE';
  END IF;
  IF has_function_privilege('service_role', 'public.widget_bootstrap_ticket_normalize(jsonb,uuid)', 'EXECUTE')
    OR has_function_privilege('service_role', 'public.widget_bootstrap_ticket_resolve_device(uuid,text,text,boolean)', 'EXECUTE')
    OR has_function_privilege('anon', 'public.widget_bootstrap_ticket_normalize(jsonb,uuid)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.widget_bootstrap_ticket_normalize(jsonb,uuid)', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'bootstrap private helper EXECUTE ACL widened';
  END IF;
  IF has_function_privilege('anon', v_inspect, 'EXECUTE')
    OR has_function_privilege('authenticated', v_inspect, 'EXECUTE')
    OR has_function_privilege('anon', v_context, 'EXECUTE')
    OR has_function_privilege('authenticated', v_context, 'EXECUTE')
    OR has_function_privilege('anon', v_apply, 'EXECUTE')
    OR has_function_privilege('authenticated', v_apply, 'EXECUTE')
    OR has_function_privilege('anon', v_cleanup, 'EXECUTE')
    OR has_function_privilege('authenticated', v_cleanup, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'client role gained bootstrap RPC EXECUTE';
  END IF;
  IF has_table_privilege('service_role', v_table, 'SELECT')
    OR has_table_privilege('anon', v_table, 'SELECT')
    OR has_table_privilege('authenticated', v_table, 'SELECT')
  THEN
    RAISE EXCEPTION 'bootstrap receipt table ACL widened beyond owner-only';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = v_table AND relrowsecurity AND relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'bootstrap receipt RLS is not ENABLE/FORCE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'widget_bootstrap_receipts'
  ) THEN
    RAISE EXCEPTION 'bootstrap receipt table unexpectedly has public policies';
  END IF;
END;
$r160_prereq$;

DO $r160_seed$
BEGIN
  INSERT INTO auth.users(id) VALUES
    ('d1600000-0000-4000-8000-000000000001'),
    ('d1600000-0000-4000-8000-000000000002'),
    ('d1610000-0000-4000-8000-000000000001'),
    ('d1610000-0000-4000-8000-000000000002')
  ON CONFLICT DO NOTHING;
END;
$r160_seed$;

CREATE OR REPLACE FUNCTION pg_temp.r160_now_ms()
RETURNS BIGINT
LANGUAGE sql
VOLATILE
SET search_path = pg_catalog, extensions, public, pg_temp
AS $r160_now_ms$
  SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::BIGINT;
$r160_now_ms$;

CREATE OR REPLACE FUNCTION pg_temp.r160_token(p_label TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, extensions, public, pg_temp
AS $r160_token$
  SELECT encode(
    extensions.digest(convert_to('r160:' || p_label, 'UTF8'), 'sha256'),
    'hex'
  );
$r160_token$;

CREATE OR REPLACE FUNCTION pg_temp.r160_ticket(
  p_ticket_id UUID,
  p_phase TEXT,
  p_device_id UUID,
  p_installation_id TEXT,
  p_host_instance_id TEXT,
  p_bootstrap_nonce UUID,
  p_instance_id UUID,
  p_size_bucket TEXT,
  p_client_version TEXT,
  p_pending_push_token TEXT,
  p_origin_owner_user_id UUID,
  p_secret_hash TEXT,
  p_issued_at_ms BIGINT,
  p_expires_at_ms BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, extensions, public, pg_temp
AS $r160_ticket$
DECLARE
  v_owner UUID;
  v_generation INTEGER;
  v_token_hash TEXT;
BEGIN
  SELECT devices.user_id, devices.binding_generation, devices.token_hash
  INTO v_owner, v_generation, v_token_hash
  FROM public.widget_devices AS devices
  WHERE devices.id = p_device_id;

  RETURN jsonb_build_object(
    'v', 1,
    'ticketId', p_ticket_id::TEXT,
    'phase', p_phase,
    'deviceId', p_device_id::TEXT,
    'installationId', p_installation_id,
    'hostInstanceId', p_host_instance_id,
    'bootstrapNonce', p_bootstrap_nonce::TEXT,
    'instanceId', p_instance_id::TEXT,
    'sizeBucket', p_size_bucket,
    'clientVersion', p_client_version,
    'pendingPushToken', p_pending_push_token,
    'originOwnerUserId',
      CASE WHEN p_origin_owner_user_id IS NULL
        THEN NULL ELSE p_origin_owner_user_id::TEXT END,
    'secretHash', p_secret_hash,
    'deviceOwnerUserId',
      CASE WHEN v_owner IS NULL THEN NULL ELSE v_owner::TEXT END,
    'deviceBindingGeneration', v_generation,
    'deviceTokenHash', v_token_hash,
    'issuedAtMs', p_issued_at_ms,
    'expiresAtMs', p_expires_at_ms
  );
END;
$r160_ticket$;
CREATE OR REPLACE FUNCTION pg_temp.r160_device_patch(
  p_action TEXT,
  p_device_id UUID,
  p_user_id UUID,
  p_installation_id TEXT,
  p_secret_hash TEXT,
  p_token_hash TEXT,
  p_generation INTEGER,
  p_expires_at TIMESTAMPTZ DEFAULT '2099-01-01T00:00:00Z',
  p_push_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = pg_catalog, extensions, public, pg_temp
AS $r160_patch$
  SELECT jsonb_build_object(
    'action', p_action,
    'id', p_device_id::TEXT,
    'user_id', p_user_id::TEXT,
    'platform', 'android-widget',
    'installation_id', p_installation_id,
    'secret_hash', p_secret_hash,
    'token_hash', p_token_hash,
    'capabilities', jsonb_build_object('synthetic', TRUE),
    'binding_generation', p_generation,
    'expires_at', p_expires_at,
    'last_bound_user_hash', repeat('a', 64)
  ) || CASE
    WHEN p_push_token IS NULL THEN '{}'::JSONB
    ELSE jsonb_build_object('push_token', p_push_token)
  END;
$r160_patch$;

CREATE OR REPLACE FUNCTION pg_temp.r160_instance(
  p_instance_id UUID,
  p_host_instance_id TEXT,
  p_size_bucket TEXT,
  p_generation INTEGER
)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, extensions, public, pg_temp
AS $r160_instance$
  SELECT jsonb_build_object(
    'id', p_instance_id::TEXT,
    'host_instance_id', p_host_instance_id,
    'size_bucket', p_size_bucket,
    'config_scope', 'global-summary',
    'privacy_mode', 'minimal',
    'binding_generation', p_generation
  );
$r160_instance$;

CREATE OR REPLACE FUNCTION pg_temp.r160_observed(p_device_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = pg_catalog, extensions, public, pg_temp
AS $r160_observed$
  SELECT jsonb_build_object(
    'id', devices.id::TEXT,
    'user_id', devices.user_id::TEXT,
    'platform', devices.platform,
    'installation_id', devices.installation_id,
    'binding_generation', devices.binding_generation,
    'token_hash', devices.token_hash,
    'secret_hash', devices.secret_hash,
    'revoked_at', devices.revoked_at,
    'expires_at', devices.expires_at
  )
  FROM public.widget_devices AS devices
  WHERE devices.id = p_device_id;
$r160_observed$;

CREATE OR REPLACE FUNCTION pg_temp.r160_inspect(p_ticket JSONB, p_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = pg_catalog, extensions, public, pg_temp
AS $r160_inspect$
DECLARE
  v_result JSONB;
BEGIN
  SET LOCAL ROLE service_role;
  SELECT public.inspect_widget_bootstrap_ticket(p_ticket, p_user_id) INTO v_result;
  RESET ROLE;
  RETURN v_result;
EXCEPTION WHEN OTHERS THEN
  RESET ROLE;
  RAISE;
END;
$r160_inspect$;

CREATE OR REPLACE FUNCTION pg_temp.r160_context(p_ticket JSONB, p_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = pg_catalog, extensions, public, pg_temp
AS $r160_context$
DECLARE
  v_result JSONB;
BEGIN
  SET LOCAL ROLE service_role;
  SELECT public.redeem_widget_bootstrap_context(p_ticket, p_user_id) INTO v_result;
  RESET ROLE;
  RETURN v_result;
EXCEPTION WHEN OTHERS THEN
  RESET ROLE;
  RAISE;
END;
$r160_context$;

CREATE OR REPLACE FUNCTION pg_temp.r160_apply(
  p_ticket JSONB,
  p_user_id UUID,
  p_device_patch JSONB,
  p_observed_device JSONB,
  p_instance JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = pg_catalog, extensions, public, pg_temp
AS $r160_apply$
DECLARE
  v_result JSONB;
BEGIN
  SET LOCAL ROLE service_role;
  SELECT public.apply_widget_bootstrap_ticket_binding(
    p_ticket, p_user_id, p_device_patch, p_observed_device, p_instance
  ) INTO v_result;
  RESET ROLE;
  RETURN v_result;
EXCEPTION WHEN OTHERS THEN
  RESET ROLE;
  RAISE;
END;
$r160_apply$;

CREATE OR REPLACE FUNCTION pg_temp.r160_cleanup(p_limit INTEGER)
RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = pg_catalog, extensions, public, pg_temp
AS $r160_cleanup$
DECLARE
  v_result INTEGER;
BEGIN
  SET LOCAL ROLE service_role;
  SELECT public.cleanup_widget_bootstrap_ticket_receipts(p_limit) INTO v_result;
  RESET ROLE;
  RETURN v_result;
EXCEPTION WHEN OTHERS THEN
  RESET ROLE;
  RAISE;
END;
$r160_cleanup$;
SET LOCAL ROLE postgres;

DO $r160_context_new_device$
DECLARE
  v_owner UUID := 'd1600000-0000-4000-8000-000000000001';
  v_other UUID := 'd1600000-0000-4000-8000-000000000002';
  v_ticket_id UUID := 'd1600000-0000-4000-8000-000000002002';
  v_device_id UUID := 'd1600000-0000-4000-8000-000000000102';
  v_installation_id TEXT := 'd1600000-0000-4000-8000-000000001102';
  v_nonce UUID := 'd1600000-0000-4000-8000-000000004002';
  v_instance_id UUID := 'd1600000-0000-4000-8000-000000003002';
  v_now BIGINT := pg_temp.r160_now_ms();
  v_secret_hash TEXT := pg_temp.r160_token('context-new-secret');
  v_ticket JSONB;
  v_inspect JSONB;
  v_result JSONB;
  v_retry JSONB;
  v_conflict JSONB;
  v_receipt public.widget_bootstrap_receipts%ROWTYPE;
BEGIN
  v_ticket := pg_temp.r160_ticket(
    v_ticket_id, 'owner-context', v_device_id, v_installation_id, '77',
    v_nonce, v_instance_id, 'small', '1.0.0', NULL, NULL, v_secret_hash,
    v_now, v_now + 300000
  );

  v_inspect := pg_temp.r160_inspect(v_ticket, v_owner);
  IF v_inspect->>'ok' IS DISTINCT FROM 'true'
    OR v_inspect->>'consumed' IS DISTINCT FROM 'false'
  THEN
    RAISE EXCEPTION 'new context inspect failed: %', v_inspect;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.widget_bootstrap_receipts AS receipts
    WHERE receipts.ticket_id = v_ticket_id
  ) THEN
    RAISE EXCEPTION 'read-only context inspect wrote a receipt';
  END IF;

  v_result := pg_temp.r160_context(v_ticket, v_owner);
  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR v_result->>'protocolVersion' IS DISTINCT FROM '3'
    OR v_result->>'phase' IS DISTINCT FROM 'owner-context'
    OR v_result->>'ticketId' IS DISTINCT FROM v_ticket_id::TEXT
    OR v_result->>'ownerUserId' IS DISTINCT FROM v_owner::TEXT
    OR v_result->>'deviceId' IS DISTINCT FROM v_device_id::TEXT
    OR v_result->>'installationId' IS DISTINCT FROM v_installation_id
    OR v_result->>'hostInstanceId' IS DISTINCT FROM '77'
    OR v_result->>'bootstrapNonce' IS DISTINCT FROM v_nonce::TEXT
    OR v_result->'instanceId' IS DISTINCT FROM 'null'::JSONB
    OR v_result ? 'widgetToken'
    OR v_result ? 'secretHash'
  THEN
    RAISE EXCEPTION 'new context result mismatch: %', v_result;
  END IF;

  IF EXISTS (SELECT 1 FROM public.widget_devices WHERE id = v_device_id)
    OR EXISTS (SELECT 1 FROM public.widget_instances WHERE id = v_instance_id)
  THEN
    RAISE EXCEPTION 'owner-context created device or instance state';
  END IF;

  SELECT receipts.* INTO v_receipt
  FROM public.widget_bootstrap_receipts AS receipts
  WHERE receipts.ticket_id = v_ticket_id;
  IF NOT FOUND
    OR v_receipt.user_id IS DISTINCT FROM v_owner
    OR v_receipt.phase IS DISTINCT FROM 'owner-context'
    OR v_receipt.instance_id IS DISTINCT FROM v_instance_id
    OR v_receipt.result IS DISTINCT FROM v_result
    OR v_receipt.ticket_digest !~ '^[0-9a-f]{64}$'
    OR to_jsonb(v_receipt) ? 'secretHash'
    OR to_jsonb(v_receipt) ? 'secret_hash'
    OR v_receipt.result ? 'secretHash'
  THEN
    RAISE EXCEPTION 'context receipt mismatch or secret leakage: %', to_jsonb(v_receipt);
  END IF;

  v_retry := pg_temp.r160_context(v_ticket, v_owner);
  IF v_retry IS DISTINCT FROM v_result THEN
    RAISE EXCEPTION 'same-owner context retry changed result: % vs %', v_retry, v_result;
  END IF;

  v_inspect := pg_temp.r160_inspect(v_ticket, v_owner);
  IF v_inspect->>'consumed' IS DISTINCT FROM 'true'
    OR v_inspect->'result' IS DISTINCT FROM v_result
  THEN
    RAISE EXCEPTION 'consumed context inspect mismatch: %', v_inspect;
  END IF;

  v_conflict := pg_temp.r160_context(v_ticket, v_other);
  IF v_conflict->>'ok' IS DISTINCT FROM 'false'
    OR v_conflict->>'status' IS DISTINCT FROM '409'
  THEN
    RAISE EXCEPTION 'cross-owner context redemption was not rejected: %', v_conflict;
  END IF;
END;
$r160_context_new_device$;
DO $r160_context_retired_history$
DECLARE
  v_owner UUID := 'd1600000-0000-4000-8000-000000000001';
  v_other UUID := 'd1600000-0000-4000-8000-000000000002';
  v_ticket_id UUID := 'd1600000-0000-4000-8000-000000002003';
  v_device_id UUID := 'd1600000-0000-4000-8000-000000000103';
  v_installation_id TEXT := 'd1600000-0000-4000-8000-000000001103';
  v_nonce UUID := 'd1600000-0000-4000-8000-000000004003';
  v_instance_id UUID := 'd1600000-0000-4000-8000-000000003103';
  v_now BIGINT := pg_temp.r160_now_ms();
  v_secret_hash TEXT := pg_temp.r160_token('context-history-secret');
  v_token_hash TEXT := pg_temp.r160_token('context-history-token');
  v_ticket JSONB;
  v_result JSONB;
  v_conflict JSONB;
  v_device_before JSONB;
  v_instance_before JSONB;
BEGIN
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash
  ) VALUES (
    v_device_id, v_owner, 'android-widget', v_installation_id, v_secret_hash,
    v_token_hash, '{}'::JSONB, 2, '2099-01-01T00:00:00Z', repeat('b', 64)
  );
  INSERT INTO public.widget_instances(
    id, device_id, user_id, platform, host_instance_id, size_bucket,
    config_scope, privacy_mode, binding_generation, installed_at, uninstalled_at
  ) VALUES (
    v_instance_id, v_device_id, v_owner, 'android-widget', '88', 'small',
    'global-summary', 'minimal', 2, '2000-01-01T00:00:00Z', '2001-01-01T00:00:00Z'
  );

  SELECT to_jsonb(devices) INTO v_device_before
  FROM public.widget_devices AS devices WHERE devices.id = v_device_id;
  SELECT to_jsonb(instances) INTO v_instance_before
  FROM public.widget_instances AS instances WHERE instances.id = v_instance_id;

  v_ticket := pg_temp.r160_ticket(
    v_ticket_id, 'owner-context', v_device_id, v_installation_id, '88',
    v_nonce, v_instance_id, 'small', '1.0.0', NULL, v_owner, v_secret_hash,
    v_now, v_now + 300000
  );
  v_result := pg_temp.r160_context(v_ticket, v_owner);

  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR v_result->>'instanceId' IS DISTINCT FROM v_instance_id::TEXT
    OR v_result->>'ownerUserId' IS DISTINCT FROM v_owner::TEXT
  THEN
    RAISE EXCEPTION 'retired history context did not recover old instance: %', v_result;
  END IF;

  IF (SELECT to_jsonb(devices) FROM public.widget_devices AS devices WHERE devices.id = v_device_id)
      IS DISTINCT FROM v_device_before
    OR (SELECT to_jsonb(instances) FROM public.widget_instances AS instances WHERE instances.id = v_instance_id)
      IS DISTINCT FROM v_instance_before
  THEN
    RAISE EXCEPTION 'owner-context mutated device or retired instance';
  END IF;

  v_conflict := pg_temp.r160_context(v_ticket, v_other);
  IF v_conflict->>'ok' IS DISTINCT FROM 'false'
    OR v_conflict->>'status' IS DISTINCT FROM '409'
  THEN
    RAISE EXCEPTION 'pinned owner history context accepted another owner: %', v_conflict;
  END IF;
END;
$r160_context_retired_history$;
DO $r160_register_new_device$
DECLARE
  v_owner UUID := 'd1600000-0000-4000-8000-000000000001';
  v_other UUID := 'd1600000-0000-4000-8000-000000000002';
  v_ticket_id UUID := 'd1600000-0000-4000-8000-000000002001';
  v_context_id UUID := 'd1640000-0000-4000-8000-000000000901';
  v_context_nonce UUID := 'd1600000-0000-4000-8000-000000004009';
  v_device_id UUID := 'd1600000-0000-4000-8000-000000000101';
  v_installation_id TEXT := 'd1600000-0000-4000-8000-000000001101';
  v_nonce UUID := 'd1600000-0000-4000-8000-000000004001';
  v_instance_id UUID := 'd1600000-0000-4000-8000-000000003001';
  v_now BIGINT := pg_temp.r160_now_ms();
  v_secret_hash TEXT := pg_temp.r160_token('register-new-secret');
  v_token_hash TEXT := pg_temp.r160_token('register-new-token');
  v_ticket JSONB;
  v_context_ticket JSONB;
  v_context_result JSONB;
  v_changed_ticket JSONB;
  v_patch JSONB;
  v_instance JSONB;
  v_inspect JSONB;
  v_result JSONB;
  v_retry JSONB;
  v_conflict JSONB;
  v_receipt public.widget_bootstrap_receipts%ROWTYPE;
BEGIN
  v_context_ticket := pg_temp.r160_ticket(
    v_context_id, 'owner-context', v_device_id, v_installation_id, '66',
    v_context_nonce, v_instance_id, 'small', '1.0.0', NULL, NULL, v_secret_hash,
    v_now, v_now + 300000
  );
  v_context_result := pg_temp.r160_context(v_context_ticket, v_owner);
  IF v_context_result->>'ok' IS DISTINCT FROM 'true'
    OR v_context_result->>'ownerUserId' IS DISTINCT FROM v_owner::TEXT
    OR v_context_result->>'phase' IS DISTINCT FROM 'owner-context'
    OR EXISTS (SELECT 1 FROM public.widget_instances WHERE device_id = v_device_id)
    OR EXISTS (SELECT 1 FROM public.widget_devices WHERE id = v_device_id)
  THEN
    RAISE EXCEPTION 'first callback did not confirm the owner without a binding';
  END IF;

  v_ticket := pg_temp.r160_ticket(
    v_ticket_id, 'register', v_device_id, v_installation_id, '66',
    v_nonce, v_instance_id, 'small', '1.0.0', NULL, (v_context_result->>'ownerUserId')::UUID, v_secret_hash,
    v_now, v_now + 300000
  );
  v_patch := pg_temp.r160_device_patch(
    'register', v_device_id, v_owner, v_installation_id,
    v_secret_hash, v_token_hash, 1
  );
  v_instance := pg_temp.r160_instance(v_instance_id, '66', 'small', 1)
    || jsonb_build_object('activation_id', v_nonce);

  v_inspect := pg_temp.r160_inspect(v_ticket, v_owner);
  IF v_inspect->>'consumed' IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'new register ticket unexpectedly consumed: %', v_inspect;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.widget_bootstrap_receipts AS receipts
    WHERE receipts.ticket_id = v_ticket_id
  ) THEN
    RAISE EXCEPTION 'read-only register inspect wrote a receipt';
  END IF;

  v_conflict := pg_temp.r160_apply(v_ticket, v_owner, v_patch, NULL,
    v_instance || jsonb_build_object('activation_id', v_context_nonce));
  IF v_conflict->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_PATCH_MISMATCH' THEN
    RAISE EXCEPTION 'Register ticket accepted an unrelated installation identifier: %', v_conflict;
  END IF;

  v_result := pg_temp.r160_apply(v_ticket, v_owner, v_patch, NULL, v_instance);
  IF v_result->>'activationId' IS DISTINCT FROM v_nonce::TEXT
    OR v_result->>'ok' IS DISTINCT FROM 'true'
    OR v_result->>'protocolVersion' IS DISTINCT FROM '3'
    OR v_result->>'phase' IS DISTINCT FROM 'register'
    OR v_result->>'ticketId' IS DISTINCT FROM v_ticket_id::TEXT
    OR v_result->>'ownerUserId' IS DISTINCT FROM v_owner::TEXT
    OR v_result->>'deviceId' IS DISTINCT FROM v_device_id::TEXT
    OR v_result->>'installationId' IS DISTINCT FROM v_installation_id
    OR v_result->>'hostInstanceId' IS DISTINCT FROM '66'
    OR v_result->>'bootstrapNonce' IS DISTINCT FROM v_nonce::TEXT
    OR v_result->>'instanceId' IS DISTINCT FROM v_instance_id::TEXT
    OR v_result->>'bindingGeneration' IS DISTINCT FROM '1'
    OR v_result->>'tokenHash' IS DISTINCT FROM v_token_hash
    OR v_result ? 'secretHash'
    OR v_result ? 'widgetToken'
  THEN
    RAISE EXCEPTION 'register result mismatch: %', v_result;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.widget_devices AS devices
    WHERE devices.id = v_device_id
      AND devices.user_id = v_owner
      AND devices.platform = 'android-widget'
      AND devices.installation_id = v_installation_id
      AND devices.secret_hash = v_secret_hash
      AND devices.token_hash = v_token_hash
      AND devices.binding_generation = 1
  ) THEN
    RAISE EXCEPTION 'register device row mismatch';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.widget_instances AS instances
    WHERE instances.id = v_instance_id
      AND instances.device_id = v_device_id
      AND instances.user_id = v_owner
      AND instances.host_instance_id = '66'
      AND instances.size_bucket = 'small'
      AND instances.binding_generation = 1
      AND instances.uninstalled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'register instance row mismatch';
  END IF;

  SELECT receipts.* INTO v_receipt
  FROM public.widget_bootstrap_receipts AS receipts
  WHERE receipts.ticket_id = v_ticket_id;
  IF NOT FOUND
    OR v_receipt.user_id IS DISTINCT FROM v_owner
    OR v_receipt.phase IS DISTINCT FROM 'register'
    OR v_receipt.result IS DISTINCT FROM v_result
    OR v_receipt.result->>'tokenHash' IS DISTINCT FROM v_token_hash
    OR v_receipt.result ? 'secretHash'
    OR v_receipt.result ? 'widgetToken'
    OR to_jsonb(v_receipt) ? 'secretHash'
    OR to_jsonb(v_receipt) ? 'secret_hash'
  THEN
    RAISE EXCEPTION 'register receipt mismatch or credential leakage: %', to_jsonb(v_receipt);
  END IF;

  v_retry := pg_temp.r160_apply(
    v_ticket, v_owner, v_patch,
    pg_temp.r160_observed(v_device_id) || jsonb_build_object('binding_generation', 999),
    v_instance
  );
  IF v_retry IS DISTINCT FROM v_result THEN
    RAISE EXCEPTION 'same-owner register retry changed result: % vs %', v_retry, v_result;
  END IF;
  IF (SELECT binding_generation FROM public.widget_devices WHERE id = v_device_id) <> 1
    OR (SELECT count(*) FROM public.widget_instances WHERE device_id = v_device_id) <> 1
  THEN
    RAISE EXCEPTION 'register retry repeated the core binding';
  END IF;

  IF (SELECT count(*) FROM public.widget_bootstrap_receipts
      WHERE user_id = v_owner AND device_id = v_device_id AND instance_id = v_instance_id
        AND host_instance_id = '66' AND installation_id = v_installation_id) <> 2
    OR NOT EXISTS (SELECT 1 FROM public.widget_bootstrap_receipts
      WHERE ticket_id = v_context_id AND phase = 'owner-context' AND result = v_context_result)
  THEN
    RAISE EXCEPTION 'two-phase binding changed the first receipt or created duplicate receipts';
  END IF;

  v_inspect := pg_temp.r160_inspect(v_ticket, v_owner);
  IF v_inspect->>'consumed' IS DISTINCT FROM 'true'
    OR v_inspect->'result' IS DISTINCT FROM v_result
  THEN
    RAISE EXCEPTION 'consumed register inspect mismatch: %', v_inspect;
  END IF;

  v_changed_ticket := v_ticket || jsonb_build_object('clientVersion', '9.9.9');
  v_conflict := pg_temp.r160_inspect(v_changed_ticket, v_owner);
  IF v_conflict->>'ok' IS DISTINCT FROM 'false'
    OR v_conflict->>'status' IS DISTINCT FROM '409'
  THEN
    RAISE EXCEPTION 'changed ticket digest was not rejected by inspect: %', v_conflict;
  END IF;
  v_conflict := pg_temp.r160_apply(
    v_changed_ticket, v_owner, v_patch, pg_temp.r160_observed(v_device_id), v_instance
  );
  IF v_conflict->>'ok' IS DISTINCT FROM 'false'
    OR v_conflict->>'status' IS DISTINCT FROM '409'
  THEN
    RAISE EXCEPTION 'changed ticket digest was not rejected by apply: %', v_conflict;
  END IF;

  v_conflict := pg_temp.r160_apply(
    v_ticket, v_other, v_patch, pg_temp.r160_observed(v_device_id), v_instance
  );
  IF v_conflict->>'ok' IS DISTINCT FROM 'false'
    OR v_conflict->>'status' IS DISTINCT FROM '409'
  THEN
    RAISE EXCEPTION 'cross-owner register ticket was not rejected: %', v_conflict;
  END IF;

  -- Change only the installation identity. The old receipt still has matching
  -- device generation, token and expiry, so the instance fence must reject it.
  v_retry := public.apply_widget_register_binding(v_owner, v_patch,
    pg_temp.r160_observed(v_device_id), v_instance || jsonb_build_object('activation_id', v_context_nonce));
  IF v_retry->>'activation_id' IS DISTINCT FROM v_context_nonce::TEXT THEN
    RAISE EXCEPTION 'Fixture failed to supersede the installation: %', v_retry;
  END IF;
  v_inspect := pg_temp.r160_inspect(v_ticket, v_owner);
  v_conflict := pg_temp.r160_apply(v_ticket, v_owner, v_patch, pg_temp.r160_observed(v_device_id), v_instance);
  IF v_inspect->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_RECEIPT_STALE'
    OR v_conflict->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_RECEIPT_STALE' THEN
    RAISE EXCEPTION 'Superseded register receipt was accepted: % %', v_inspect, v_conflict;
  END IF;
END;
$r160_register_new_device$;

DO $r161_stale_existing_namespace$
DECLARE
  v_owner_a UUID := 'd1610000-0000-4000-8000-000000000001';
  v_owner_b UUID := 'd1610000-0000-4000-8000-000000000002';
  v_device UUID := 'd1610000-0000-4000-8000-000000000101';
  v_install TEXT := 'd1610000-0000-4000-8000-000000001101';
  v_secret TEXT := pg_temp.r160_token('stale-existing-secret');
  v_token_a TEXT := pg_temp.r160_token('stale-existing-token-a');
  v_token_b TEXT := pg_temp.r160_token('stale-existing-token-b');
  v_nonce_context UUID := 'd1610000-0000-4000-8000-000000000201';
  v_nonce_register UUID := 'd1610000-0000-4000-8000-000000000202';
  v_instance UUID := 'd1610000-0000-4000-8000-000000000301';
  v_context_id UUID := 'd1610000-0000-4000-8000-000000000401';
  v_register_id UUID := 'd1610000-0000-4000-8000-000000000402';
  v_now BIGINT := pg_temp.r160_now_ms();
  v_context_ticket JSONB;
  v_register_ticket JSONB;
  v_patch JSONB;
  v_instance_patch JSONB;
  v_result JSONB;
BEGIN
  INSERT INTO public.widget_devices(
    id,user_id,platform,installation_id,secret_hash,token_hash,capabilities,
    binding_generation,expires_at,last_bound_user_hash
  ) VALUES (
    v_device,v_owner_a,'android-widget',v_install,v_secret,v_token_a,'{}'::jsonb,
    1,'2099-01-01T00:00:00Z',repeat('a',64)
  );
  v_context_ticket := pg_temp.r160_ticket(
    v_context_id,'owner-context',v_device,v_install,'161',v_nonce_context,
    v_instance,'small','r161',NULL,NULL,v_secret,v_now,v_now+300000
  );
  v_register_ticket := pg_temp.r160_ticket(
    v_register_id,'register',v_device,v_install,'161',v_nonce_register,
    v_instance,'small','r161',NULL,v_owner_a,v_secret,v_now,v_now+300000
  );
  v_patch := pg_temp.r160_device_patch(
    'rotate',v_device,v_owner_a,v_install,v_secret,pg_temp.r160_token('stale-existing-new'),2
  );
  v_instance_patch := pg_temp.r160_instance(v_instance,'161','small',2);
  UPDATE public.widget_devices
  SET user_id=v_owner_b,binding_generation=2,token_hash=v_token_b
  WHERE id=v_device;

  v_result := pg_temp.r160_inspect(v_register_ticket,v_owner_a);
  IF v_result->>'ok' IS DISTINCT FROM 'false' OR v_result->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_DEVICE_CHANGED' THEN
    RAISE EXCEPTION 'stale existing inspect accepted: %',v_result;
  END IF;
  v_result := pg_temp.r160_context(v_context_ticket,v_owner_a);
  IF v_result->>'ok' IS DISTINCT FROM 'false' OR v_result->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_DEVICE_CHANGED' THEN
    RAISE EXCEPTION 'stale existing context accepted: %',v_result;
  END IF;
  v_result := pg_temp.r160_apply(v_register_ticket,v_owner_a,v_patch,NULL,v_instance_patch);
  IF v_result->>'ok' IS DISTINCT FROM 'false' OR v_result->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_DEVICE_CHANGED' THEN
    RAISE EXCEPTION 'stale existing apply accepted: %',v_result;
  END IF;
  IF (SELECT user_id FROM public.widget_devices WHERE id=v_device) IS DISTINCT FROM v_owner_b
    OR (SELECT binding_generation FROM public.widget_devices WHERE id=v_device) IS DISTINCT FROM 2
    OR (SELECT token_hash FROM public.widget_devices WHERE id=v_device) IS DISTINCT FROM v_token_b
    OR EXISTS (SELECT 1 FROM public.widget_bootstrap_receipts WHERE ticket_id IN (v_context_id,v_register_id))
  THEN
    RAISE EXCEPTION 'stale existing rejection mutated current owner or wrote a receipt';
  END IF;
  RAISE EXCEPTION 'rollback stale existing case' USING ERRCODE='Z0161';
EXCEPTION WHEN SQLSTATE 'Z0161' THEN NULL;
END;
$r161_stale_existing_namespace$;

DO $r161_stale_absent_namespace$
DECLARE
  v_owner UUID := 'd1610000-0000-4000-8000-000000000001';
  v_device UUID := 'd1610000-0000-4000-8000-000000000102';
  v_install TEXT := 'd1610000-0000-4000-8000-000000001102';
  v_secret TEXT := pg_temp.r160_token('stale-absent-secret');
  v_token TEXT := pg_temp.r160_token('stale-absent-token');
  v_nonce_context UUID := 'd1610000-0000-4000-8000-000000000211';
  v_nonce_register UUID := 'd1610000-0000-4000-8000-000000000212';
  v_instance UUID := 'd1610000-0000-4000-8000-000000000311';
  v_context_id UUID := 'd1610000-0000-4000-8000-000000000411';
  v_register_id UUID := 'd1610000-0000-4000-8000-000000000412';
  v_now BIGINT := pg_temp.r160_now_ms();
  v_context_ticket JSONB;
  v_register_ticket JSONB;
  v_patch JSONB;
  v_instance_patch JSONB;
  v_result JSONB;
BEGIN
  v_context_ticket := pg_temp.r160_ticket(
    v_context_id,'owner-context',v_device,v_install,'162',v_nonce_context,
    v_instance,'small','r161',NULL,NULL,v_secret,v_now,v_now+300000
  );
  v_register_ticket := pg_temp.r160_ticket(
    v_register_id,'register',v_device,v_install,'162',v_nonce_register,
    v_instance,'small','r161',NULL,v_owner,v_secret,v_now,v_now+300000
  );
  IF v_context_ticket->>'deviceOwnerUserId' IS NOT NULL
    OR v_register_ticket->>'deviceOwnerUserId' IS NOT NULL
  THEN
    RAISE EXCEPTION 'absent device ticket was not pinned absent';
  END IF;
  INSERT INTO public.widget_devices(
    id,user_id,platform,installation_id,secret_hash,token_hash,capabilities,
    binding_generation,expires_at,last_bound_user_hash
  ) VALUES (
    v_device,v_owner,'android-widget',v_install,v_secret,v_token,'{}'::jsonb,
    1,'2099-01-01T00:00:00Z',repeat('a',64)
  );
  v_patch := pg_temp.r160_device_patch(
    'register',v_device,v_owner,v_install,v_secret,pg_temp.r160_token('stale-absent-new'),1
  );
  v_instance_patch := pg_temp.r160_instance(v_instance,'162','small',1);

  v_result := pg_temp.r160_inspect(v_register_ticket,v_owner);
  IF v_result->>'ok' IS DISTINCT FROM 'false' OR v_result->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_DEVICE_CHANGED' THEN
    RAISE EXCEPTION 'stale absent inspect accepted: %',v_result;
  END IF;
  v_result := pg_temp.r160_context(v_context_ticket,v_owner);
  IF v_result->>'ok' IS DISTINCT FROM 'false' OR v_result->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_DEVICE_CHANGED' THEN
    RAISE EXCEPTION 'stale absent context accepted: %',v_result;
  END IF;
  v_result := pg_temp.r160_apply(v_register_ticket,v_owner,v_patch,NULL,v_instance_patch);
  IF v_result->>'ok' IS DISTINCT FROM 'false' OR v_result->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_DEVICE_CHANGED' THEN
    RAISE EXCEPTION 'stale absent apply accepted: %',v_result;
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_bootstrap_receipts WHERE ticket_id IN (v_context_id,v_register_id))
  THEN
    RAISE EXCEPTION 'stale absent rejection wrote a receipt';
  END IF;
  RAISE EXCEPTION 'rollback stale absent case' USING ERRCODE='Z0162';
EXCEPTION WHEN SQLSTATE 'Z0162' THEN NULL;
END;
$r161_stale_absent_namespace$;

DO $r160_identity_conflicts$
DECLARE
  v_owner UUID := 'd1600000-0000-4000-8000-000000000001';
  v_device_id UUID := 'd1600000-0000-4000-8000-000000000101';
  v_installation_id TEXT := 'd1600000-0000-4000-8000-000000001101';
  v_new_device_id UUID := 'd1600000-0000-4000-8000-000000000199';
  v_now BIGINT := pg_temp.r160_now_ms();
  v_wrong_secret_ticket JSONB;
  v_wrong_install_ticket JSONB;
  v_result JSONB;
BEGIN
  v_wrong_secret_ticket := pg_temp.r160_ticket(
    'd1600000-0000-4000-8000-000000002006', 'owner-context', v_device_id,
    v_installation_id, '66', 'd1600000-0000-4000-8000-000000004006',
    'd1600000-0000-4000-8000-000000003006', 'small', '1.0.0', NULL, NULL,
    pg_temp.r160_token('wrong-device-secret'), v_now, v_now + 300000
  );
  v_result := pg_temp.r160_inspect(v_wrong_secret_ticket, v_owner);
  IF v_result->>'ok' IS DISTINCT FROM 'false'
    OR v_result->>'status' IS DISTINCT FROM '409'
  THEN
    RAISE EXCEPTION 'wrong device secret passed inspect: %', v_result;
  END IF;
  v_result := pg_temp.r160_context(v_wrong_secret_ticket, v_owner);
  IF v_result->>'ok' IS DISTINCT FROM 'false'
    OR v_result->>'status' IS DISTINCT FROM '409'
  THEN
    RAISE EXCEPTION 'wrong device secret passed context redemption: %', v_result;
  END IF;

  v_wrong_install_ticket := pg_temp.r160_ticket(
    'd1600000-0000-4000-8000-000000002007', 'owner-context', v_new_device_id,
    v_installation_id, '66', 'd1600000-0000-4000-8000-000000004007',
    'd1600000-0000-4000-8000-000000003007', 'small', '1.0.0', NULL, NULL,
    pg_temp.r160_token('wrong-installation-secret'), v_now, v_now + 300000
  );
  v_result := pg_temp.r160_inspect(v_wrong_install_ticket, v_owner);
  IF v_result->>'ok' IS DISTINCT FROM 'false'
    OR v_result->>'status' IS DISTINCT FROM '409'
  THEN
    RAISE EXCEPTION 'occupied installation namespace passed inspect: %', v_result;
  END IF;
  v_result := pg_temp.r160_context(v_wrong_install_ticket, v_owner);
  IF v_result->>'ok' IS DISTINCT FROM 'false'
    OR v_result->>'status' IS DISTINCT FROM '409'
  THEN
    RAISE EXCEPTION 'occupied installation namespace passed context redemption: %', v_result;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.widget_bootstrap_receipts AS receipts
    WHERE receipts.ticket_id IN (
      'd1600000-0000-4000-8000-000000002006'::UUID,
      'd1600000-0000-4000-8000-000000002007'::UUID
    )
  ) THEN
    RAISE EXCEPTION 'identity conflict consumed a bootstrap ticket';
  END IF;
END;
$r160_identity_conflicts$;
DO $r160_ttl_and_shape$
DECLARE
  v_owner UUID := 'd1600000-0000-4000-8000-000000000001';
  v_device_id UUID := 'd1600000-0000-4000-8000-000000000102';
  v_installation_id TEXT := 'd1600000-0000-4000-8000-000000001102';
  v_nonce UUID := 'd1600000-0000-4000-8000-000000004008';
  v_instance_id UUID := 'd1600000-0000-4000-8000-000000003008';
  v_now BIGINT := pg_temp.r160_now_ms();
  v_secret_hash TEXT := pg_temp.r160_token('ttl-secret');
  v_ticket JSONB;
BEGIN
  v_ticket := pg_temp.r160_ticket(
    'd1600000-0000-4000-8000-000000002008', 'owner-context', v_device_id,
    v_installation_id, '77', v_nonce, v_instance_id, 'small', '1.0.0', NULL,
    NULL, v_secret_hash, v_now - 400000, v_now - 100000
  );
  BEGIN
    PERFORM pg_temp.r160_inspect(v_ticket, v_owner);
    RAISE EXCEPTION 'expired ticket passed inspect';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%WIDGET_BOOTSTRAP_TICKET_EXPIRED%' THEN RAISE; END IF;
  END;

  v_ticket := pg_temp.r160_ticket(
    'd1600000-0000-4000-8000-000000002009', 'owner-context', v_device_id,
    v_installation_id, '77', v_nonce, v_instance_id, 'small', '1.0.0', NULL,
    NULL, v_secret_hash, v_now + 60000, v_now + 360000
  );
  BEGIN
    PERFORM pg_temp.r160_inspect(v_ticket, v_owner);
    RAISE EXCEPTION 'future-issued ticket passed inspect';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%WIDGET_BOOTSTRAP_TICKET_EXPIRED%' THEN RAISE; END IF;
  END;

  v_ticket := pg_temp.r160_ticket(
    'd1600000-0000-4000-8000-000000002010', 'owner-context', v_device_id,
    v_installation_id, '77', v_nonce, v_instance_id, 'small', '1.0.0', NULL,
    NULL, v_secret_hash, v_now, v_now + 300001
  );
  BEGIN
    PERFORM pg_temp.r160_inspect(v_ticket, v_owner);
    RAISE EXCEPTION 'overlong ticket passed inspect';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%WIDGET_BOOTSTRAP_TICKET_EXPIRED%' THEN RAISE; END IF;
  END;

  v_ticket := pg_temp.r160_ticket(
    'd1600000-0000-4000-8000-000000002011', 'owner-context', v_device_id,
    v_installation_id, '77', v_nonce, v_instance_id, 'small', '1.0.0', NULL,
    NULL, v_secret_hash, v_now, v_now + 300000
  ) - 'clientVersion';
  BEGIN
    PERFORM pg_temp.r160_inspect(v_ticket, v_owner);
    RAISE EXCEPTION 'ticket with missing field passed inspect';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%WIDGET_BOOTSTRAP_INVALID_TICKET_FIELDS%' THEN RAISE; END IF;
  END;

  v_ticket := pg_temp.r160_ticket(
    'd1600000-0000-4000-8000-000000002012', 'owner-context', v_device_id,
    v_installation_id, '77', v_nonce, v_instance_id, 'small', '1.0.0', NULL,
    NULL, v_secret_hash, v_now, v_now + 300000
  ) || jsonb_build_object('unexpected', TRUE);
  BEGIN
    PERFORM pg_temp.r160_inspect(v_ticket, v_owner);
    RAISE EXCEPTION 'ticket with extra field passed inspect';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%WIDGET_BOOTSTRAP_INVALID_TICKET_FIELDS%' THEN RAISE; END IF;
  END;

  v_ticket := pg_temp.r160_ticket(
    'd1600000-0000-4000-8000-000000002015', 'owner-context', v_device_id,
    v_installation_id, '77', v_nonce, v_instance_id, 'small', '1.0.0', NULL,
    NULL, v_secret_hash, v_now, v_now + 300000
  ) || jsonb_build_object(
    'ticketId', upper('d1600000-0000-4000-8000-000000002015')
  );
  BEGIN
    PERFORM pg_temp.r160_inspect(v_ticket, v_owner);
    RAISE EXCEPTION 'noncanonical UUID passed inspect';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%WIDGET_BOOTSTRAP_INVALID_UUID%' THEN RAISE; END IF;
  END;

  IF EXISTS (
    SELECT 1 FROM public.widget_bootstrap_receipts AS receipts
    WHERE receipts.ticket_id IN (
      'd1600000-0000-4000-8000-000000002008'::UUID,
      'd1600000-0000-4000-8000-000000002009'::UUID,
      'd1600000-0000-4000-8000-000000002010'::UUID,
      'd1600000-0000-4000-8000-000000002011'::UUID,
      'd1600000-0000-4000-8000-000000002012'::UUID,
      'd1600000-0000-4000-8000-000000002015'::UUID
    )
  ) THEN
    RAISE EXCEPTION 'invalid ticket consumed a receipt';
  END IF;
END;
$r160_ttl_and_shape$;
CREATE OR REPLACE FUNCTION pg_temp.r160_fail_instance()
RETURNS trigger
LANGUAGE plpgsql
AS $r160_fail_instance$
BEGIN
  IF NEW.host_instance_id = '12345' THEN
    RAISE EXCEPTION 'R160_FORCED_INSTANCE_FAILURE';
  END IF;
  RETURN NEW;
END;
$r160_fail_instance$;
CREATE TRIGGER r160_force_instance_failure
BEFORE INSERT ON public.widget_instances
FOR EACH ROW EXECUTE FUNCTION pg_temp.r160_fail_instance();

DO $r160_core_failure_and_atomicity$
DECLARE
  v_owner UUID := 'd1600000-0000-4000-8000-000000000001';
  v_device_id UUID := 'd1600000-0000-4000-8000-000000000101';
  v_installation_id TEXT := 'd1600000-0000-4000-8000-000000001101';
  v_ticket_id UUID := 'd1600000-0000-4000-8000-000000002013';
  v_nonce UUID := 'd1600000-0000-4000-8000-000000004013';
  v_instance_id UUID := 'd1600000-0000-4000-8000-000000003013';
  v_fail_ticket_id UUID := 'd1600000-0000-4000-8000-000000002014';
  v_fail_device_id UUID := 'd1600000-0000-4000-8000-000000000105';
  v_fail_installation_id TEXT := 'd1600000-0000-4000-8000-000000001105';
  v_fail_nonce UUID := 'd1600000-0000-4000-8000-000000004014';
  v_fail_instance_id UUID := 'd1600000-0000-4000-8000-000000003014';
  v_now BIGINT := pg_temp.r160_now_ms();
  v_secret_hash TEXT := pg_temp.r160_token('register-new-secret');
  v_token_hash TEXT := pg_temp.r160_token('non-consuming-token');
  v_fail_secret_hash TEXT := pg_temp.r160_token('atomic-failure-secret');
  v_fail_token_hash TEXT := pg_temp.r160_token('atomic-failure-token');
  v_ticket JSONB;
  v_patch JSONB;
  v_instance JSONB;
  v_observed JSONB;
  v_result JSONB;
  v_fail_ticket JSONB;
  v_fail_patch JSONB;
  v_fail_instance JSONB;
BEGIN
  v_ticket := pg_temp.r160_ticket(
    v_ticket_id, 'register', v_device_id, v_installation_id, '99',
    v_nonce, v_instance_id, 'small', '1.0.0', NULL, v_owner, v_secret_hash,
    v_now, v_now + 300000
  );
  v_patch := pg_temp.r160_device_patch(
    'register', v_device_id, v_owner, v_installation_id,
    v_secret_hash, v_token_hash, 1
  );
  v_instance := pg_temp.r160_instance(v_instance_id, '99', 'small', 1);
  v_observed := pg_temp.r160_observed(v_device_id)
    || jsonb_build_object('binding_generation', 999);

  v_result := pg_temp.r160_apply(v_ticket, v_owner, v_patch, v_observed, v_instance);
  IF v_result->>'ok' IS DISTINCT FROM 'false'
    OR v_result->>'status' IS DISTINCT FROM '409'
  THEN
    RAISE EXCEPTION 'stale core failure was not propagated: %', v_result;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.widget_bootstrap_receipts AS receipts
    WHERE receipts.ticket_id = v_ticket_id
  ) THEN
    RAISE EXCEPTION 'core failure consumed the ticket receipt';
  END IF;

  v_result := pg_temp.r160_apply(
    v_ticket, v_owner, v_patch, pg_temp.r160_observed(v_device_id), v_instance
  );
  IF v_result->>'ok' IS DISTINCT FROM 'true'
    OR v_result->>'tokenHash' IS DISTINCT FROM v_token_hash
    OR v_result->>'instanceId' IS DISTINCT FROM v_instance_id::TEXT
  THEN
    RAISE EXCEPTION 'retry after non-consuming core failure failed: %', v_result;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.widget_bootstrap_receipts AS receipts
    WHERE receipts.ticket_id = v_ticket_id AND receipts.result = v_result
  ) THEN
    RAISE EXCEPTION 'successful retry did not create the receipt';
  END IF;

  v_fail_ticket := pg_temp.r160_ticket(
    v_fail_ticket_id, 'register', v_fail_device_id, v_fail_installation_id, '12345',
    v_fail_nonce, v_fail_instance_id, 'small', '1.0.0', NULL, v_owner,
    v_fail_secret_hash, v_now, v_now + 300000
  );
  v_fail_patch := pg_temp.r160_device_patch(
    'register', v_fail_device_id, v_owner, v_fail_installation_id,
    v_fail_secret_hash, v_fail_token_hash, 1
  );
  v_fail_instance := pg_temp.r160_instance(v_fail_instance_id, '12345', 'small', 1);


  BEGIN
    PERFORM pg_temp.r160_apply(v_fail_ticket, v_owner, v_fail_patch, NULL, v_fail_instance);
    RAISE EXCEPTION 'forced instance failure unexpectedly succeeded';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%R160_FORCED_INSTANCE_FAILURE%' THEN RAISE; END IF;
  END;

  IF EXISTS (SELECT 1 FROM public.widget_devices WHERE id = v_fail_device_id)
    OR EXISTS (SELECT 1 FROM public.widget_instances WHERE id = v_fail_instance_id)
    OR EXISTS (
      SELECT 1 FROM public.widget_bootstrap_receipts AS receipts
      WHERE receipts.ticket_id = v_fail_ticket_id
    )
  THEN
    RAISE EXCEPTION 'forced core failure left a partial binding or receipt';
  END IF;
END;
$r160_core_failure_and_atomicity$;
DROP TRIGGER r160_force_instance_failure ON public.widget_instances;
DO $r160_cleanup_bounded$
DECLARE
  v_owner UUID := 'd1600000-0000-4000-8000-000000000001';
  v_device_id UUID := 'd1600000-0000-4000-8000-000000000101';
  v_installation_id TEXT := 'd1600000-0000-4000-8000-000000001101';
  v_old_issued TIMESTAMPTZ := clock_timestamp() - INTERVAL '10 days';
  v_old_expires TIMESTAMPTZ;
  v_recent_issued TIMESTAMPTZ := clock_timestamp();
  v_recent_expires TIMESTAMPTZ;
  v_device_count BIGINT;
  v_instance_count BIGINT;
  v_deleted INTEGER;
BEGIN
  v_old_expires := v_old_issued + INTERVAL '5 minutes';
  v_recent_expires := v_recent_issued + INTERVAL '5 minutes';
  SELECT count(*) INTO v_device_count FROM public.widget_devices;
  SELECT count(*) INTO v_instance_count FROM public.widget_instances;

  INSERT INTO public.widget_bootstrap_receipts(
    ticket_id, ticket_digest, user_id, device_id, installation_id, phase,
    host_instance_id, bootstrap_nonce, instance_id, issued_at, expires_at, result
  ) VALUES
    ('d1600000-0000-4000-8000-000000002101', repeat('c', 64), v_owner,
     v_device_id, v_installation_id, 'owner-context', '101',
     'd1600000-0000-4000-8000-000000004101',
     'd1600000-0000-4000-8000-000000003101', v_old_issued, v_old_expires, '{}'::JSONB),
    ('d1600000-0000-4000-8000-000000002102', repeat('d', 64), v_owner,
     v_device_id, v_installation_id, 'register', '102',
     'd1600000-0000-4000-8000-000000004102',
     'd1600000-0000-4000-8000-000000003102', v_old_issued, v_old_expires, '{}'::JSONB),
    ('d1600000-0000-4000-8000-000000002103', repeat('e', 64), v_owner,
     v_device_id, v_installation_id, 'owner-context', '103',
     'd1600000-0000-4000-8000-000000004103',
     'd1600000-0000-4000-8000-000000003103', v_recent_issued, v_recent_expires, '{}'::JSONB);

  v_deleted := pg_temp.r160_cleanup(5000);
  IF v_deleted <> 2 THEN
    RAISE EXCEPTION 'cleanup deleted % receipts, expected 2', v_deleted;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.widget_bootstrap_receipts AS receipts
    WHERE receipts.ticket_id IN (
      'd1600000-0000-4000-8000-000000002101'::UUID,
      'd1600000-0000-4000-8000-000000002102'::UUID
    )
  ) THEN
    RAISE EXCEPTION 'cleanup retained expired receipts';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.widget_bootstrap_receipts AS receipts
    WHERE receipts.ticket_id = 'd1600000-0000-4000-8000-000000002103'
  ) THEN
    RAISE EXCEPTION 'cleanup deleted a recent receipt';
  END IF;
  IF (SELECT count(*) FROM public.widget_devices) <> v_device_count
    OR (SELECT count(*) FROM public.widget_instances) <> v_instance_count
  THEN
    RAISE EXCEPTION 'cleanup touched device or instance rows';
  END IF;
END;
$r160_cleanup_bounded$;

DO $r160_service_direct_read_denied$
DECLARE
  v_count BIGINT;
BEGIN
  BEGIN
    SET LOCAL ROLE service_role;
    SELECT count(*) INTO v_count FROM public.widget_bootstrap_receipts;
    RAISE EXCEPTION 'service_role direct receipt SELECT was allowed';
  EXCEPTION WHEN insufficient_privilege THEN
    RESET ROLE;
  WHEN OTHERS THEN
    RESET ROLE;
    RAISE;
  END;
END;
$r160_service_direct_read_denied$;

RESET ROLE;

-- Cached receipt replay is not a bypass for a subsequently invalid device proof.
DO $r159_root_receipt_proof_and_index$
DECLARE
  v_owner UUID := 'd1600000-0000-4000-8000-000000000001';
  v_device UUID := 'd1590000-0000-4000-8000-000000008801';
  v_install TEXT := 'd1590000-0000-4000-8000-000000008802';
  v_instance UUID := 'd1590000-0000-4000-8000-000000008803';
  v_nonce UUID := 'd1590000-0000-4000-8000-000000008804';
  v_context_id UUID := 'd1590000-0000-4000-8000-000000008805';
  v_register_id UUID := 'd1590000-0000-4000-8000-000000008806';
  v_now BIGINT := pg_temp.r160_now_ms();
  v_secret TEXT := pg_temp.r160_token('root-proof');
  v_patch JSONB;
  v_context JSONB;
  v_register JSONB;
  v_result JSONB;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_indexes
    WHERE schemaname = 'public' AND tablename = 'widget_bootstrap_receipts'
      AND indexname = 'idx_widget_bootstrap_receipts_user'
      AND indexdef LIKE '%(user_id)%'
  ) THEN RAISE EXCEPTION 'receipt owner foreign-key covering index is missing'; END IF;
  v_patch := pg_temp.r160_device_patch('register',v_device,v_owner,v_install,v_secret,
    pg_temp.r160_token('root-token'),1);
  v_result := public.apply_widget_register_binding(v_owner,v_patch,NULL,
    pg_temp.r160_instance(v_instance,'15988','2x2',1));
  IF (v_result->>'ok')::BOOLEAN IS NOT TRUE THEN RAISE EXCEPTION 'root proof fixture core failed: %',v_result; END IF;
  v_context := pg_temp.r160_ticket(v_context_id,'owner-context',v_device,v_install,'15988',v_nonce,
    v_instance,'2x2','r159-proof',NULL,NULL,v_secret,v_now,v_now+300000);
  v_register := pg_temp.r160_ticket(v_register_id,'register',v_device,v_install,'15988',v_nonce,
    v_instance,'2x2','r159-proof',NULL,v_owner,v_secret,v_now,v_now+300000);
  v_result := pg_temp.r160_context(v_context,v_owner);
  IF (v_result->>'ok')::BOOLEAN IS NOT TRUE THEN RAISE EXCEPTION 'root context fixture failed: %',v_result; END IF;
  v_result := pg_temp.r160_apply(v_register,v_owner,v_patch,pg_temp.r160_observed(v_device),
    pg_temp.r160_instance(v_instance,'15988','2x2',1));
  IF (v_result->>'ok')::BOOLEAN IS NOT TRUE THEN RAISE EXCEPTION 'root register fixture failed: %',v_result; END IF;
  UPDATE public.widget_devices SET secret_hash=pg_temp.r160_token('root-changed-proof') WHERE id=v_device;
  v_result := pg_temp.r160_inspect(v_context,v_owner);
  IF (v_result->>'ok')::BOOLEAN IS NOT FALSE THEN RAISE EXCEPTION 'inspect replay bypassed current device proof'; END IF;
  v_result := pg_temp.r160_context(v_context,v_owner);
  IF (v_result->>'ok')::BOOLEAN IS NOT FALSE THEN RAISE EXCEPTION 'context replay bypassed current device proof'; END IF;
  v_result := pg_temp.r160_apply(v_register,v_owner,v_patch,NULL,pg_temp.r160_instance(v_instance,'15988','2x2',1));
  IF (v_result->>'ok')::BOOLEAN IS NOT FALSE THEN RAISE EXCEPTION 'binding replay bypassed current device proof'; END IF;
  IF (SELECT count(*) FROM public.widget_bootstrap_receipts WHERE ticket_id IN (v_context_id,v_register_id)) <> 2 THEN
    RAISE EXCEPTION 'rejected replays changed original receipts';
  END IF;
END;
$r159_root_receipt_proof_and_index$;


-- Cached register receipts must still describe a currently usable binding.
DO $r160_current_receipt_tuple$
DECLARE
  v_owner UUID := 'd1600000-0000-4000-8000-000000000001';
  v_other UUID := 'd1600000-0000-4000-8000-000000000002';
  v_device UUID := 'd1600000-0000-4000-8000-000000009101';
  v_install TEXT := 'd1600000-0000-4000-8000-000000009102';
  v_instance UUID := 'd1600000-0000-4000-8000-000000009103';
  v_nonce UUID := 'd1600000-0000-4000-8000-000000009104';
  v_ticket_id UUID := 'd1600000-0000-4000-8000-000000009105';
  v_secret TEXT := pg_temp.r160_token('current-receipt-secret');
  v_now BIGINT := pg_temp.r160_now_ms();
  v_ticket JSONB;
  v_fresh JSONB;
  v_patch JSONB;
  v_result JSONB;
  v_receipt JSONB;
  v_case TEXT;
BEGIN
  v_patch := pg_temp.r160_device_patch('register',v_device,v_owner,v_install,v_secret,
    pg_temp.r160_token('current-receipt-token'),1);
  v_ticket := pg_temp.r160_ticket(v_ticket_id,'register',v_device,v_install,'16091',v_nonce,
    v_instance,'2x2','r160',NULL,v_owner,v_secret,v_now,v_now+300000);
  v_result := pg_temp.r160_apply(v_ticket,v_owner,v_patch,NULL,pg_temp.r160_instance(v_instance,'16091','2x2',1));
  IF v_result->>'ok' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'receipt fixture failed: %',v_result; END IF;
  SELECT to_jsonb(r) INTO v_receipt FROM public.widget_bootstrap_receipts r WHERE ticket_id=v_ticket_id;
  FOREACH v_case IN ARRAY ARRAY['revoked','expired','deleted','generation','token','owner','uninstalled','instance-generation','instance-device'] LOOP
    BEGIN
      CASE v_case
        WHEN 'revoked' THEN UPDATE public.widget_devices SET revoked_at=clock_timestamp() WHERE id=v_device;
        WHEN 'expired' THEN UPDATE public.widget_devices SET expires_at=clock_timestamp()-interval '1 second' WHERE id=v_device;
        WHEN 'deleted' THEN DELETE FROM public.widget_devices WHERE id=v_device;
        WHEN 'generation' THEN UPDATE public.widget_devices SET binding_generation=2 WHERE id=v_device;
        WHEN 'token' THEN UPDATE public.widget_devices SET token_hash=pg_temp.r160_token('changed-token') WHERE id=v_device;
        WHEN 'owner' THEN UPDATE public.widget_devices SET user_id=v_other WHERE id=v_device;
        WHEN 'uninstalled' THEN UPDATE public.widget_instances SET uninstalled_at=clock_timestamp() WHERE id=v_instance;
        WHEN 'instance-generation' THEN UPDATE public.widget_instances SET binding_generation=2 WHERE id=v_instance;
        WHEN 'instance-device' THEN DELETE FROM public.widget_instances WHERE id=v_instance;
      END CASE;
      v_result := pg_temp.r160_inspect(v_ticket,v_owner);
      IF v_result->>'ok' IS DISTINCT FROM 'false' OR v_result->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_RECEIPT_STALE' THEN
        RAISE EXCEPTION 'inspect returned stale binding for %: %',v_case,v_result;
      END IF;
      v_result := pg_temp.r160_apply(v_ticket,v_owner,v_patch,NULL,pg_temp.r160_instance(v_instance,'16091','2x2',1));
      IF v_result->>'ok' IS DISTINCT FROM 'false' OR v_result->>'code' IS DISTINCT FROM 'WIDGET_BOOTSTRAP_RECEIPT_STALE' THEN
        RAISE EXCEPTION 'apply returned stale binding for %: %',v_case,v_result;
      END IF;
      IF (SELECT to_jsonb(r) FROM public.widget_bootstrap_receipts r WHERE ticket_id=v_ticket_id) IS DISTINCT FROM v_receipt THEN
        RAISE EXCEPTION 'stale rejection mutated original receipt for %',v_case;
      END IF;
      IF v_case IN ('revoked','expired') THEN
        v_fresh := pg_temp.r160_ticket(
          'd1600000-0000-4000-8000-000000009106','register',v_device,v_install,'16091',v_nonce,
          v_instance,'2x2','r160',NULL,v_owner,v_secret,v_now,v_now+300000
        );
        v_patch := pg_temp.r160_device_patch('rotate',v_device,v_owner,v_install,v_secret,pg_temp.r160_token('new-token'),2);
        v_result := pg_temp.r160_apply(v_fresh,v_owner,v_patch,pg_temp.r160_observed(v_device),pg_temp.r160_instance(v_instance,'16091','2x2',2));
        IF v_result->>'ok' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'fresh ticket cannot repair %: %',v_case,v_result; END IF;
      END IF;
      -- Roll back only this case; preserve the shared source fixture unchanged.
      RAISE EXCEPTION 'rollback synthetic case' USING ERRCODE='Z0160';
    EXCEPTION WHEN SQLSTATE 'Z0160' THEN NULL;
    END;
    v_patch := pg_temp.r160_device_patch('register',v_device,v_owner,v_install,v_secret,pg_temp.r160_token('current-receipt-token'),1);
  END LOOP;
END;
$r160_current_receipt_tuple$;

DO $r160_fixed_ttl_boundaries$
DECLARE
  v_owner UUID := 'd1600000-0000-4000-8000-000000000001';
  v_now BIGINT := pg_temp.r160_now_ms();
  v_ticket JSONB;
  v_ttl BIGINT;
  v_result JSONB;
BEGIN
  FOREACH v_ttl IN ARRAY ARRAY[299999::BIGINT,300000::BIGINT,300001::BIGINT] LOOP
    v_ticket := pg_temp.r160_ticket('d1600000-0000-4000-8000-000000009205','owner-context',
      'd1600000-0000-4000-8000-000000009201','d1600000-0000-4000-8000-000000009202','16092',
      'd1600000-0000-4000-8000-000000009204','d1600000-0000-4000-8000-000000009203','2x2','r160',
      NULL,NULL,pg_temp.r160_token('ttl-boundary'),v_now,v_now+v_ttl);
    IF v_ttl=300000 THEN
      v_result := pg_temp.r160_inspect(v_ticket,v_owner);
      IF v_result->>'ok' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'exact 300000ms TTL rejected'; END IF;
    ELSE
      BEGIN
        PERFORM pg_temp.r160_inspect(v_ticket,v_owner);
        RAISE EXCEPTION 'non-exact TTL accepted: %',v_ttl;
      EXCEPTION WHEN invalid_parameter_value THEN
        IF SQLERRM NOT LIKE '%WIDGET_BOOTSTRAP_TICKET_EXPIRED%' THEN RAISE; END IF;
      END;
    END IF;
  END LOOP;
END;
$r160_fixed_ttl_boundaries$;

-- Exact post-shape/ACL re-read: replaying the reviewed migration must land on
-- this shape, and any drift fails closed instead of being masked by IF NOT EXISTS.
DO $r162_receipt_catalog$
DECLARE
  v_table OID := to_regclass('public.widget_bootstrap_receipts');
  v_columns INTEGER;
  v_checks INTEGER;
  v_fks INTEGER;
  v_indexes INTEGER;
  v_policy INTEGER;
  v_trigger INTEGER;
  v_grantee INTEGER;
  v_column_acl INTEGER;
  v_user_attnum SMALLINT;
BEGIN
  IF v_table IS NULL THEN RAISE EXCEPTION 'receipt table missing'; END IF;
  SELECT count(*) INTO v_columns FROM pg_catalog.pg_attribute
    WHERE attrelid = v_table AND attnum > 0 AND NOT attisdropped;
  SELECT count(*) INTO v_checks FROM pg_catalog.pg_constraint
    WHERE conrelid = v_table AND contype = 'c';
  SELECT count(*) INTO v_fks FROM pg_catalog.pg_constraint
    WHERE conrelid = v_table AND contype = 'f';
  SELECT count(*) INTO v_indexes FROM pg_catalog.pg_class AS c
    JOIN pg_catalog.pg_index AS i ON i.indexrelid = c.oid
    WHERE i.indrelid = v_table AND c.relkind = 'i';
  SELECT count(*) INTO v_policy FROM pg_catalog.pg_policy WHERE polrelid = v_table;
  SELECT count(*) INTO v_trigger FROM pg_catalog.pg_trigger
    WHERE tgrelid = v_table AND NOT tgisinternal;
  SELECT attribute_row.attnum INTO v_user_attnum FROM pg_catalog.pg_attribute AS attribute_row
    WHERE attribute_row.attrelid = 'auth.users'::regclass
      AND attribute_row.attname = 'id' AND NOT attribute_row.attisdropped;
  IF v_columns <> 13 OR v_checks <> 7 OR v_fks <> 1 OR v_indexes <> 3
    OR v_policy <> 0 OR v_trigger <> 0
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS c
      WHERE c.conrelid = v_table AND c.conname = 'widget_bootstrap_receipts_pkey'
        AND c.contype = 'p' AND c.conkey = ARRAY[1]::SMALLINT[] AND c.convalidated
    )
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS c
      WHERE c.conrelid = v_table AND c.conname = 'widget_bootstrap_receipts_user_id_fkey'
        AND c.contype = 'f' AND c.conkey = ARRAY[3]::SMALLINT[]
        AND c.confrelid = 'auth.users'::regclass AND c.confkey = ARRAY[v_user_attnum]::SMALLINT[]
        AND c.confdeltype = 'c' AND c.convalidated
    )
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
      WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity
    )
  THEN
    RAISE EXCEPTION 'receipt catalog drift cols=% checks=% fks=% indexes=% policies=% triggers=%',
      v_columns, v_checks, v_fks, v_indexes, v_policy, v_trigger;
  END IF;

  IF (SELECT count(*) FROM pg_catalog.pg_index AS index_meta
      WHERE index_meta.indrelid = v_table
        AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) IN (
          'CREATE INDEX idx_widget_bootstrap_receipts_user ON public.widget_bootstrap_receipts USING btree (user_id)',
          'CREATE INDEX idx_widget_bootstrap_receipts_expiry ON public.widget_bootstrap_receipts USING btree (expires_at, ticket_id)'
        )) <> 2
  THEN
    RAISE EXCEPTION 'receipt index definition drift';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS index_meta
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
    WHERE index_meta.indrelid = v_table
      AND index_class.relname = 'idx_widget_bootstrap_receipts_user'
      AND (
        SELECT pg_catalog.array_agg(attribute_row.attname::TEXT ORDER BY key_row.ord)
        FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_row(attnum, ord)
        JOIN pg_catalog.pg_attribute AS attribute_row
          ON attribute_row.attrelid = index_meta.indrelid AND attribute_row.attnum = key_row.attnum
      ) = ARRAY['user_id']::TEXT[]
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS index_meta
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
    WHERE index_meta.indrelid = v_table
      AND index_class.relname = 'idx_widget_bootstrap_receipts_expiry'
      AND (
        SELECT pg_catalog.array_agg(attribute_row.attname::TEXT ORDER BY key_row.ord)
        FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_row(attnum, ord)
        JOIN pg_catalog.pg_attribute AS attribute_row
          ON attribute_row.attrelid = index_meta.indrelid AND attribute_row.attnum = key_row.attnum
      ) = ARRAY['expires_at', 'ticket_id']::TEXT[]
  )
  THEN
    RAISE EXCEPTION 'receipt index column order drift';
  END IF;

  SELECT count(*) INTO v_grantee FROM pg_catalog.pg_class AS c
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) AS acl
    WHERE c.oid = v_table AND acl.grantee <> c.relowner;
  SELECT count(*) INTO v_column_acl FROM pg_catalog.pg_attribute
    WHERE attrelid = v_table AND attnum > 0 AND attacl IS NOT NULL;
  IF v_grantee <> 0 OR v_column_acl <> 0 THEN
    RAISE EXCEPTION 'receipt ACL drift table_grants=% column_acl=%', v_grantee, v_column_acl;
  END IF;

  IF NOT has_function_privilege('service_role', 'public.inspect_widget_bootstrap_ticket(jsonb,uuid)', 'EXECUTE')
    OR NOT has_function_privilege('service_role', 'public.redeem_widget_bootstrap_context(jsonb,uuid)', 'EXECUTE')
    OR NOT has_function_privilege('service_role', 'public.apply_widget_bootstrap_ticket_binding(jsonb,uuid,jsonb,jsonb,jsonb)', 'EXECUTE')
    OR NOT has_function_privilege('service_role', 'public.cleanup_widget_bootstrap_ticket_receipts(integer)', 'EXECUTE')
    OR has_function_privilege('anon', 'public.inspect_widget_bootstrap_ticket(jsonb,uuid)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.redeem_widget_bootstrap_context(jsonb,uuid)', 'EXECUTE')
    OR has_function_privilege('service_role', 'public.widget_bootstrap_ticket_normalize(jsonb,uuid)', 'EXECUTE')
    OR has_function_privilege('service_role', 'public.widget_bootstrap_ticket_resolve_device(uuid,text,text,boolean)', 'EXECUTE')
    OR has_function_privilege('service_role', 'public.widget_bootstrap_ticket_assert_device_snapshot(jsonb,jsonb)', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'bootstrap RPC authority drift';
  END IF;
  RAISE NOTICE 'R162_RECEIPT_CATALOG_OK';
END;
$r162_receipt_catalog$;

ROLLBACK;
