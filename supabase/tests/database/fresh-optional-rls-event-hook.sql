-- Synthetic PostgreSQL privilege regression; exact current init block.
BEGIN;
DROP EVENT TRIGGER IF EXISTS ensure_rls;
SET LOCAL ROLE authenticated;
DO $fresh_rls_event$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_event_trigger WHERE evtname='ensure_rls') THEN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND rolsuper) THEN
   EXECUTE 'CREATE EVENT TRIGGER ensure_rls ON ddl_command_end EXECUTE FUNCTION public.rls_auto_enable()';
  ELSE
   RAISE NOTICE 'Optional ensure_rls event hook requires a platform superuser; application tables retain their explicitly installed RLS policies.';
  END IF;
 ELSIF NOT EXISTS(SELECT 1 FROM pg_event_trigger WHERE evtname='ensure_rls' AND evtevent='ddl_command_end' AND evtenabled='O' AND evtfoid='public.rls_auto_enable()'::regprocedure) THEN
  RAISE EXCEPTION 'fresh RLS event trigger source drift';
 END IF;
END; $fresh_rls_event$;
RESET ROLE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_event_trigger WHERE evtname='ensure_rls') THEN RAISE EXCEPTION 'non-superuser unexpectedly created global DDL hook'; END IF;
 IF EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN('r','p') AND NOT c.relrowsecurity) THEN RAISE EXCEPTION 'explicit existing table RLS regressed'; END IF;
 RAISE NOTICE 'PASS non-superuser init hook does not fail or weaken existing application table RLS';
END $$;
ROLLBACK;
