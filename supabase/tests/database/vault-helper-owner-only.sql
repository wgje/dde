-- Real Vault extension; an absent synthetic name avoids requiring a server key. Never run against production.
BEGIN;
CREATE TEMP TABLE vault_function_before AS SELECT pg_get_functiondef('public.get_vault_secret(text)'::regprocedure) AS definition;
CREATE FUNCTION pg_temp.widget_owner_secret_call() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$ SELECT public.get_vault_secret('db-chain-owner-only-proof') $$;
GRANT EXECUTE ON FUNCTION pg_temp.widget_owner_secret_call() TO service_role;
DO $vault_contract$
DECLARE actor text; received text;
BEGIN
 FOREACH actor IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  BEGIN
   EXECUTE format('SET LOCAL ROLE %I',actor);
   PERFORM public.get_vault_secret('db-chain-owner-only-proof');
   RESET ROLE;
   RAISE EXCEPTION 'direct Vault plaintext read unexpectedly reachable by %',actor;
  EXCEPTION WHEN insufficient_privilege THEN RESET ROLE;
  END;
 END LOOP;
 SET LOCAL ROLE service_role;
 SELECT pg_temp.widget_owner_secret_call() INTO received;
 RESET ROLE;
 IF received IS NOT NULL THEN RAISE EXCEPTION 'absent synthetic Vault name unexpectedly returned material'; END IF;
 IF pg_get_functiondef('public.get_vault_secret(text)'::regprocedure) IS DISTINCT FROM (SELECT definition FROM vault_function_before) THEN RAISE EXCEPTION 'Vault helper definition changed'; END IF;
 RAISE NOTICE 'PASS direct API-role Vault reads denied; trusted definer invocation and frozen helper body preserved';
END;
$vault_contract$;
ROLLBACK;
