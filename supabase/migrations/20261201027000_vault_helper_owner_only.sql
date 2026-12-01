-- Preserve cron/widget SECURITY DEFINER calls while retiring direct secret reads.
-- The helper body, owner, configuration and all stored Vault values stay intact.
DO $vault_owner_only$
DECLARE
  source record;
  source_metadata jsonb;
  source_role oid:=to_regrole('postgres');
BEGIN
  PERFORM set_config('lock_timeout','5s',true);
  SELECT p.*,l.lanname INTO source FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
    WHERE p.oid=to_regprocedure('public.get_vault_secret(text)');
  IF NOT FOUND OR source.proowner<>source_role OR source.prokind<>'f'
    OR NOT source.prosecdef OR source.prorettype<>'text'::regtype OR source.proretset
    OR source.lanname<>'sql' OR source.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, vault']::text[]
    OR md5(replace(source.prosrc,E'
',E'
'))<>'cacf303a47edd5cc6c1cb37218831570'
    OR EXISTS(SELECT 1 FROM aclexplode(coalesce(source.proacl,acldefault('f',source.proowner))) a
      WHERE a.grantee NOT IN(0,source_role,to_regrole('anon'),to_regrole('authenticated'),to_regrole('service_role')) OR a.grantor<>source_role)
  THEN RAISE EXCEPTION 'unreviewed Vault helper source/ACL; preserve and review before convergence'; END IF;
  SELECT to_jsonb(p.*)-'proacl' INTO source_metadata FROM pg_proc p WHERE p.oid=source.oid;
  REVOKE ALL ON FUNCTION public.get_vault_secret(text) FROM PUBLIC,anon,authenticated,service_role;
  IF (SELECT to_jsonb(p.*)-'proacl' FROM pg_proc p WHERE p.oid=source.oid) IS DISTINCT FROM source_metadata
    OR has_function_privilege('anon',source.oid,'EXECUTE')
    OR has_function_privilege('authenticated',source.oid,'EXECUTE')
    OR has_function_privilege('service_role',source.oid,'EXECUTE')
    OR NOT has_function_privilege('postgres',source.oid,'EXECUTE')
    OR EXISTS(SELECT 1 FROM pg_proc p,LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE p.oid=source.oid AND a.grantee=0 AND a.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION 'Vault helper owner-only postcondition failed'; END IF;
  PERFORM pg_notify('pgrst','reload schema');
END;
$vault_owner_only$;
