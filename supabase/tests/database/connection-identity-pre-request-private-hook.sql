BEGIN;

DO $test$
DECLARE
  v_role text;
  v_wrapper regprocedure := 'nanoflow_internal.enforce_connection_identity_request()'::regprocedure;
  v_public_hook regprocedure := 'public.enforce_connection_identity_request()'::regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_db_role_setting AS s
    WHERE s.setrole = 'authenticator'::regrole
      AND s.setdatabase = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
      AND 'pgrst.db_pre_request=nanoflow_internal.enforce_connection_identity_request' = ANY(s.setconfig)
  ) THEN
    RAISE EXCEPTION 'Expected a database-specific private hook';
  END IF;

  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'authenticator'] LOOP
    IF NOT has_schema_privilege(v_role, 'nanoflow_internal', 'USAGE')
      OR has_schema_privilege(v_role, 'nanoflow_internal', 'CREATE')
      OR NOT has_function_privilege(v_role, v_wrapper, 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected private hook privileges for %', v_role;
    END IF;
    IF v_role <> 'authenticator' AND has_function_privilege(v_role, v_public_hook, 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected public hook privilege for %', v_role;
    END IF;
  END LOOP;
END;
$test$;

INSERT INTO auth.users (id) VALUES ('1d35058c-472a-434d-aa56-1decd4111210');
INSERT INTO public.connection_identity_rollout (owner_id, mode, updated_by)
VALUES ('1d35058c-472a-434d-aa56-1decd4111210', 'hard', 'synthetic-test');
INSERT INTO public.connection_identity_owner_floors (owner_id, floor)
VALUES ('1d35058c-472a-434d-aa56-1decd4111210', 2);

SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claims', '{"role":"anon"}', true);
SELECT nanoflow_internal.enforce_connection_identity_request();
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '1d35058c-472a-434d-aa56-1decd4111210', true),
       set_config('request.jwt.claims', '{"role":"authenticated","sub":"1d35058c-472a-434d-aa56-1decd4111210"}', true),
       set_config('request.headers', '{}', true);
DO $test$
BEGIN
  BEGIN
    PERFORM nanoflow_internal.enforce_connection_identity_request();
    RAISE EXCEPTION 'Expected UPGRADE_REQUIRED in hard mode';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'UPGRADE_REQUIRED' THEN RAISE; END IF;
  END;
END;
$test$;
SELECT set_config('request.headers', '{"x-nanoflow-connection-identity":"2"}', true);
SELECT nanoflow_internal.enforce_connection_identity_request();
RESET ROLE;

SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claims', '{"role":"service_role","sub":"1d35058c-472a-434d-aa56-1decd4111210"}', true),
       set_config('request.headers', '{}', true);
SELECT nanoflow_internal.enforce_connection_identity_request();
RESET ROLE;

ROLLBACK;
