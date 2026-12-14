-- Synthetic behaviour proof for 20261214090000_widget_receipt_retention.sql.
-- Run only against a caller-owned Supabase-profile sandbox.
-- Boundary/batch fixtures roll back. The SKIP LOCKED case commits two rows
-- temporarily so a second session can hold a row lock, then deletes them.
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

-- The production cleanup uses this exact inclusive predicate. This fixture
-- pins the lower boundary without changing the production function signature.
CREATE OR REPLACE FUNCTION pg_temp.r140_rotate_receipt_eligible(
  p_expires_at TIMESTAMPTZ,
  p_now TIMESTAMPTZ,
  p_retention INTERVAL
)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $r140_eligible$
  SELECT p_expires_at <= p_now - p_retention;
$r140_eligible$;

DO $r_widget_retention_prerequisites$
DECLARE
  v_bootstrap_cleanup OID := to_regprocedure('public.cleanup_widget_bootstrap_ticket_receipts(integer)');
  v_rotate_cleanup OID := to_regprocedure('public.cleanup_widget_rotate_receipts(interval,integer)');
  v_index OID := to_regclass('public.idx_widget_rotate_receipts_retention');
  v_job_count INTEGER := 0;
  v_secure_table_count INTEGER := 0;
BEGIN
  IF v_bootstrap_cleanup IS NULL OR v_rotate_cleanup IS NULL OR v_index IS NULL THEN
    RAISE EXCEPTION 'Widget receipt retention objects are missing';
  END IF;
  SELECT count(*) INTO v_secure_table_count
  FROM pg_class c
  JOIN pg_roles owner_role ON owner_role.oid = c.relowner
  WHERE c.oid IN ('public.widget_bootstrap_receipts'::regclass, 'public.widget_rotate_receipts'::regclass)
    AND c.relkind = 'r' AND c.relpersistence = 'p'
    AND owner_role.rolname = 'postgres'
    AND c.relrowsecurity AND c.relforcerowsecurity
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
      WHERE acl.grantee <> c.relowner AND acl.grantee <> 0
    )
    AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname)
    AND NOT has_table_privilege('anon', c.oid, 'SELECT')
    AND NOT has_table_privilege('anon', c.oid, 'INSERT')
    AND NOT has_table_privilege('anon', c.oid, 'UPDATE')
    AND NOT has_table_privilege('anon', c.oid, 'DELETE')
    AND NOT has_table_privilege('authenticated', c.oid, 'SELECT')
    AND NOT has_table_privilege('authenticated', c.oid, 'INSERT')
    AND NOT has_table_privilege('authenticated', c.oid, 'UPDATE')
    AND NOT has_table_privilege('authenticated', c.oid, 'DELETE')
    AND NOT has_table_privilege('service_role', c.oid, 'SELECT')
    AND NOT has_table_privilege('service_role', c.oid, 'INSERT');
  IF v_secure_table_count <> 2 THEN
    RAISE EXCEPTION 'receipt table RLS/ACL authority drift';
  END IF;  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid = v_rotate_cleanup
      AND p.proowner = 'postgres'::regrole
      AND p.prosecdef
      AND p.proconfig = ARRAY['search_path=""']::TEXT[]
  ) THEN
    RAISE EXCEPTION 'rotate cleanup authority drift';
  END IF;
  IF NOT has_function_privilege('service_role', v_bootstrap_cleanup, 'EXECUTE')
    OR has_function_privilege('anon', v_bootstrap_cleanup, 'EXECUTE')
    OR has_function_privilege('authenticated', v_bootstrap_cleanup, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'bootstrap cleanup historical ACL drift';
  END IF;
  IF has_function_privilege('anon', v_rotate_cleanup, 'EXECUTE')
    OR has_function_privilege('authenticated', v_rotate_cleanup, 'EXECUTE')
    OR has_function_privilege('service_role', v_rotate_cleanup, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'rotate cleanup EXECUTE widened';
  END IF;
  IF to_regclass('cron.job') IS NOT NULL THEN
    SELECT count(*) INTO v_job_count FROM cron.job
    WHERE jobname IN (
      'nanoflow-cleanup-widget-bootstrap-receipts',
      'nanoflow-cleanup-widget-rotate-receipts'
    );
    IF v_job_count <> 2
      OR NOT EXISTS (
        SELECT 1 FROM cron.job
        WHERE jobname = 'nanoflow-cleanup-widget-bootstrap-receipts'
          AND schedule = '35 3 * * *' AND active
          AND username = 'postgres' AND database = current_database()
          AND command = 'SELECT public.cleanup_widget_bootstrap_ticket_receipts();'
      )
      OR NOT EXISTS (
        SELECT 1 FROM cron.job
        WHERE jobname = 'nanoflow-cleanup-widget-rotate-receipts'
          AND schedule = '25 3 * * *' AND active
          AND username = 'postgres' AND database = current_database()
          AND command = 'SELECT public.cleanup_widget_rotate_receipts();'
      )
    THEN
      RAISE EXCEPTION 'Widget receipt retention cron drift count=%', v_job_count;
    END IF;
  END IF;
END;
$r_widget_retention_prerequisites$;

DO $r_widget_retention_cron_identity_negative$
DECLARE
  v_jobid BIGINT;
  v_matches BOOLEAN;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN RETURN; END IF;
  SELECT jobid INTO v_jobid FROM cron.job
  WHERE jobname = 'nanoflow-cleanup-widget-rotate-receipts';
  IF v_jobid IS NULL THEN RAISE EXCEPTION 'rotate cron job missing'; END IF;
  UPDATE cron.job SET username = 'authenticated', database = 'postgres' WHERE jobid = v_jobid;
  SELECT EXISTS (
    SELECT 1 FROM cron.job
    WHERE jobid = v_jobid
      AND username = 'postgres' AND database = current_database()
  ) INTO v_matches;
  IF v_matches THEN RAISE EXCEPTION 'wrong cron owner/database accepted'; END IF;
  UPDATE cron.job SET username = 'postgres', database = current_database() WHERE jobid = v_jobid;
  IF NOT EXISTS (
    SELECT 1 FROM cron.job
    WHERE jobid = v_jobid
      AND username = 'postgres' AND database = current_database()
  ) THEN RAISE EXCEPTION 'cron identity restore failed'; END IF;
END;
$r_widget_retention_cron_identity_negative$;

DO $r_widget_retention_seed$
DECLARE
  v_owner UUID := 'd1400000-0000-4000-8000-000000000001';
  v_device UUID := 'd1400000-0000-4000-8000-000000000101';
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner) ON CONFLICT DO NOTHING;
  INSERT INTO public.widget_devices(
    id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
    binding_generation, expires_at, last_bound_user_hash
  ) VALUES (
    v_device, v_owner, 'android-widget', 'r140-retention-installation',
    repeat('a', 64), repeat('b', 64), '{}'::jsonb, 1,
    '2099-01-01T00:00:00Z', repeat('c', 64)
  ) ON CONFLICT DO NOTHING;

  INSERT INTO public.widget_rotate_receipts(
    user_id, device_id, operation_id, request_digest, expected_generation,
    resulting_generation, token_hash, instance_id, binding_expires_at
  ) VALUES
    (v_owner, v_device, 'd1400000-0000-4000-8000-000000000201', repeat('1',64), 1, 2, repeat('b',64), NULL, clock_timestamp() - INTERVAL '34 days'),
    (v_owner, v_device, 'd1400000-0000-4000-8000-000000000202', repeat('2',64), 2, 3, repeat('b',64), NULL, clock_timestamp() - INTERVAL '33 days'),
    (v_owner, v_device, 'd1400000-0000-4000-8000-000000000203', repeat('3',64), 3, 4, repeat('b',64), NULL, clock_timestamp() - INTERVAL '32 days'),
    (v_owner, v_device, 'd1400000-0000-4000-8000-000000000204', repeat('4',64), 4, 5, repeat('b',64), NULL, clock_timestamp() - INTERVAL '29 days'),
    (v_owner, v_device, 'd1400000-0000-4000-8000-000000000205', repeat('5',64), 5, 6, repeat('b',64), NULL, clock_timestamp() - INTERVAL '30 days' + INTERVAL '1 minute'),
    (v_owner, v_device, 'd1400000-0000-4000-8000-000000000206', repeat('6',64), 6, 7, repeat('b',64), NULL, clock_timestamp() - INTERVAL '30 days' - INTERVAL '1 minute');
END;
$r_widget_retention_seed$;

DO $r_widget_retention_bounded_delete$
DECLARE
  v_deleted INTEGER;
  v_remaining INTEGER;
BEGIN
  SELECT public.cleanup_widget_rotate_receipts(INTERVAL '30 days', 2) INTO v_deleted;
  IF v_deleted <> 2 THEN
    RAISE EXCEPTION 'first bounded delete expected 2 got %', v_deleted;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.widget_rotate_receipts
    WHERE operation_id IN ('d1400000-0000-4000-8000-000000000201','d1400000-0000-4000-8000-000000000202')
  ) THEN
    RAISE EXCEPTION 'first batch did not remove oldest receipts';
  END IF;
  SELECT public.cleanup_widget_rotate_receipts(INTERVAL '30 days', 2) INTO v_deleted;
  IF v_deleted <> 2 THEN
    RAISE EXCEPTION 'second bounded delete expected 2 got %', v_deleted;
  END IF;
  SELECT count(*) INTO v_remaining FROM public.widget_rotate_receipts
  WHERE user_id = 'd1400000-0000-4000-8000-000000000001';
  IF v_remaining <> 2 THEN
    RAISE EXCEPTION 'recent/boundary receipts changed, remaining=%', v_remaining;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.widget_rotate_receipts
    WHERE operation_id IN ('d1400000-0000-4000-8000-000000000204','d1400000-0000-4000-8000-000000000205')
  ) THEN
    RAISE EXCEPTION 'retained receipts missing';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.widget_rotate_receipts
    WHERE operation_id = 'd1400000-0000-4000-8000-000000000206'
  ) THEN
    RAISE EXCEPTION 'past-grace boundary receipt was not deleted';
  END IF;
END;
$r_widget_retention_bounded_delete$;

DO $r_widget_retention_invalid_arguments$
BEGIN
  BEGIN
    PERFORM public.cleanup_widget_rotate_receipts(INTERVAL '12 hours', 1);
    RAISE EXCEPTION 'short retention unexpectedly accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.cleanup_widget_rotate_receipts(INTERVAL '30 days', 0);
    RAISE EXCEPTION 'zero batch unexpectedly accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
END;
$r_widget_retention_invalid_arguments$;

DO $r_widget_retention_exact_boundary$
DECLARE
  v_now TIMESTAMPTZ := '2026-01-01T00:00:00Z';
  v_retention INTERVAL := INTERVAL '30 days';
  v_cutoff TIMESTAMPTZ := v_now - INTERVAL '30 days';
BEGIN
  IF NOT pg_temp.r140_rotate_receipt_eligible(v_cutoff, v_now, v_retention) THEN
    RAISE EXCEPTION 'exact 30-day boundary must be eligible';
  END IF;
  IF pg_temp.r140_rotate_receipt_eligible(v_cutoff + INTERVAL '1 second', v_now, v_retention) THEN
    RAISE EXCEPTION 'post-boundary receipt must remain inside grace';
  END IF;
END;
$r_widget_retention_exact_boundary$;

ROLLBACK;

-- Concurrency proof: committed synthetic rows are needed so a dblink session
-- can hold one row lock while the main session runs cleanup.
BEGIN;
INSERT INTO auth.users(id) VALUES ('d1400000-0000-4000-8000-000000000002')
ON CONFLICT DO NOTHING;
INSERT INTO public.widget_devices(
  id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
  binding_generation, expires_at, last_bound_user_hash
) VALUES (
  'd1400000-0000-4000-8000-000000000102', 'd1400000-0000-4000-8000-000000000002',
  'android-widget', 'r140-skip-locked-installation', repeat('d',64), repeat('e',64),
  '{}'::jsonb, 1, '2099-01-01T00:00:00Z', repeat('f',64)
) ON CONFLICT DO NOTHING;
INSERT INTO public.widget_rotate_receipts(
  user_id, device_id, operation_id, request_digest, expected_generation,
  resulting_generation, token_hash, instance_id, binding_expires_at
) VALUES
  ('d1400000-0000-4000-8000-000000000002','d1400000-0000-4000-8000-000000000102','d1400000-0000-4000-8000-000000000207',repeat('7',64),1,2,repeat('e',64),NULL,clock_timestamp() - INTERVAL '41 days'),
  ('d1400000-0000-4000-8000-000000000002','d1400000-0000-4000-8000-000000000102','d1400000-0000-4000-8000-000000000208',repeat('8',64),2,3,repeat('e',64),NULL,clock_timestamp() - INTERVAL '40 days')
ON CONFLICT DO NOTHING;
COMMIT;

BEGIN;
CREATE EXTENSION IF NOT EXISTS dblink;
DO $r_widget_retention_skip_locked$
DECLARE
  v_deleted INTEGER;
  v_locked UUID := 'd1400000-0000-4000-8000-000000000207';
BEGIN
  PERFORM dblink_connect('r140_lock', 'host=/tmp port=5432 dbname=sandbox');
  PERFORM dblink_exec('r140_lock', 'BEGIN');
  PERFORM * FROM dblink(
    'r140_lock',
    'SELECT operation_id FROM public.widget_rotate_receipts WHERE operation_id = ''d1400000-0000-4000-8000-000000000207'' FOR UPDATE'
  ) AS locked(operation_id UUID);

  SELECT public.cleanup_widget_rotate_receipts(INTERVAL '30 days', 10) INTO v_deleted;
  IF v_deleted <> 1 THEN RAISE EXCEPTION 'skip-locked cleanup expected 1 got %', v_deleted; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.widget_rotate_receipts WHERE operation_id = v_locked) THEN
    RAISE EXCEPTION 'locked receipt was deleted';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_rotate_receipts WHERE operation_id = 'd1400000-0000-4000-8000-000000000208') THEN
    RAISE EXCEPTION 'unlocked eligible receipt was not deleted';
  END IF;

  PERFORM dblink_exec('r140_lock', 'COMMIT');
  SELECT public.cleanup_widget_rotate_receipts(INTERVAL '30 days', 10) INTO v_deleted;
  IF v_deleted <> 1 THEN RAISE EXCEPTION 'post-lock cleanup expected 1 got %', v_deleted; END IF;
  PERFORM dblink_disconnect('r140_lock');
END;
$r_widget_retention_skip_locked$;
ROLLBACK;

BEGIN;
DELETE FROM public.widget_rotate_receipts
WHERE user_id = 'd1400000-0000-4000-8000-000000000002';
DELETE FROM public.widget_devices WHERE id = 'd1400000-0000-4000-8000-000000000102';
DELETE FROM auth.users WHERE id = 'd1400000-0000-4000-8000-000000000002';
COMMIT;
