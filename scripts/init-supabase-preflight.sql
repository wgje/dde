-- Validate platform-owned prerequisites without application DDL.
DO $nanoflow_preflight$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_role text;
BEGIN
  -- This is a fresh bootstrap, not an upgrade path. Refuse existing app schemas
  -- before the frozen historical DDL can replace any policy or function.
  IF to_regclass('public.projects') IS NOT NULL OR to_regclass('public.tasks') IS NOT NULL
    OR to_regclass('public.sync_operation_log') IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'NanoFlow initialization refuses an existing NanoFlow application',
      HINT = 'Use reviewed forward migrations for upgrades; do not rerun the frozen bootstrap.';
  END IF;
  IF to_regprocedure('auth.uid()') IS NULL THEN
    v_missing := array_append(v_missing, 'auth.uid()');
  END IF;
  IF to_regclass('auth.users') IS NULL THEN
    v_missing := array_append(v_missing, 'auth.users');
  END IF;
  IF to_regclass('storage.objects') IS NULL THEN
    v_missing := array_append(v_missing, 'storage.objects');
  END IF;
  IF to_regclass('storage.buckets') IS NULL THEN
    v_missing := array_append(v_missing, 'storage.buckets');
  END IF;
  IF to_regprocedure('storage.foldername(text)') IS NULL THEN
    v_missing := array_append(v_missing, 'storage.foldername(text)');
  END IF;
  IF to_regclass('vault.decrypted_secrets') IS NULL THEN
    v_missing := array_append(v_missing, 'vault.decrypted_secrets');
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      v_missing := array_append(v_missing, 'role ' || v_role);
    END IF;
  END LOOP;
  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'NanoFlow initialization requires a prepared Supabase database',
      DETAIL = 'Missing prerequisites: ' || array_to_string(v_missing, ', '),
      HINT = 'Use a Supabase project or the managed local Supabase SQL sandbox described in docs/docker-local-test-lifecycle.md. Engine readiness alone does not provide Auth/Storage/Vault.';
  END IF;
END;
$nanoflow_preflight$;
