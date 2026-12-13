-- PostgREST switches to the request role before calling db_pre_request.
-- Keep the executable entry point outside the exposed schemas and leave the
-- connection-identity policy in the existing, owner-only implementation.
DO $migration$
DECLARE
  v_database name := current_database();
  v_database_oid oid := (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database());
  v_authenticator oid := 'authenticator'::regrole;
  v_old_hook constant text := 'public.enforce_connection_identity_request';
  v_new_hook constant text := 'nanoflow_internal.enforce_connection_identity_request';
  v_wrapper_body constant text := 'SELECT public.enforce_connection_identity_request()';
  v_role_setting text;
  v_database_setting text;
  v_hook_schema oid := pg_catalog.to_regnamespace('nanoflow_internal');
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
    WHERE p.oid = pg_catalog.to_regprocedure(v_old_hook || '()')
      AND p.proowner = 'postgres'::regrole AND p.prosecdef
      AND p.prorettype = 'void'::regtype AND p.proconfig = ARRAY['search_path=pg_catalog']
      AND pg_catalog.md5(p.prosrc) = '819c4edd2131bff08c85cb9032dc7fe0'
  ) THEN
    RAISE EXCEPTION 'Connection identity pre-request policy does not match the reviewed definition';
  END IF;

  SELECT split_part(cfg.entry, '=', 2) INTO v_role_setting
  FROM pg_catalog.pg_db_role_setting AS s
  CROSS JOIN LATERAL unnest(s.setconfig) AS cfg(entry)
  WHERE s.setrole = v_authenticator AND s.setdatabase = 0
    AND cfg.entry LIKE 'pgrst.db_pre_request=%';

  SELECT split_part(cfg.entry, '=', 2) INTO v_database_setting
  FROM pg_catalog.pg_db_role_setting AS s
  CROSS JOIN LATERAL unnest(s.setconfig) AS cfg(entry)
  WHERE s.setrole = v_authenticator AND s.setdatabase = v_database_oid
    AND cfg.entry LIKE 'pgrst.db_pre_request=%';

  IF v_role_setting IS DISTINCT FROM v_old_hook OR (
    v_database_setting IS NOT NULL AND v_database_setting NOT IN (v_old_hook, v_new_hook)
  ) THEN
    RAISE EXCEPTION 'Connection identity pre-request configuration does not match the known hook';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_db_role_setting AS s
    CROSS JOIN LATERAL unnest(s.setconfig) AS cfg(entry)
    WHERE s.setrole IN (0, v_authenticator) AND s.setdatabase IN (0, v_database_oid)
      AND cfg.entry LIKE 'pgrst.db_schemas=%'
      AND split_part(cfg.entry, '=', 2) ~ '(^|[^a-zA-Z0-9_])nanoflow_internal([^a-zA-Z0-9_]|$)'
  ) THEN
    RAISE EXCEPTION 'The connection identity pre-request schema must be outside the PostgREST API';
  END IF;

  IF v_hook_schema IS NULL AND v_database_setting IS DISTINCT FROM v_new_hook THEN
    CREATE SCHEMA nanoflow_internal AUTHORIZATION postgres;
    CREATE FUNCTION nanoflow_internal.enforce_connection_identity_request()
    RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
    AS $hook$SELECT public.enforce_connection_identity_request()$hook$;
    ALTER FUNCTION nanoflow_internal.enforce_connection_identity_request() OWNER TO postgres;
  ELSIF v_database_setting IS DISTINCT FROM v_new_hook OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.oid = v_hook_schema AND n.nspowner = 'postgres'::regrole
      AND p.oid = pg_catalog.to_regprocedure(v_new_hook || '()')
      AND p.proowner = 'postgres'::regrole AND p.prosecdef
      AND p.prorettype = 'void'::regtype AND p.proconfig = ARRAY['search_path=pg_catalog']
      AND p.prosrc = v_wrapper_body
  ) THEN
    RAISE EXCEPTION 'Unexpected connection identity pre-request wrapper or schema state';
  END IF;

  REVOKE ALL ON SCHEMA nanoflow_internal FROM PUBLIC, anon, authenticated, service_role, authenticator;
  GRANT USAGE ON SCHEMA nanoflow_internal TO anon, authenticated, service_role, authenticator;
  REVOKE ALL ON FUNCTION nanoflow_internal.enforce_connection_identity_request()
    FROM PUBLIC, anon, authenticated, service_role, authenticator;
  GRANT EXECUTE ON FUNCTION nanoflow_internal.enforce_connection_identity_request()
    TO anon, authenticated, service_role, authenticator;

  REVOKE ALL ON FUNCTION public.enforce_connection_identity_request()
    FROM PUBLIC, anon, authenticated, service_role;
  GRANT EXECUTE ON FUNCTION public.enforce_connection_identity_request() TO authenticator;

  EXECUTE format('ALTER ROLE authenticator IN DATABASE %I SET pgrst.db_pre_request = %L',
    v_database, v_new_hook);
END;
$migration$;

NOTIFY pgrst, 'reload config';
NOTIFY pgrst, 'reload schema';
