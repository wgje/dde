-- Restore the already documented legacy read-RPC retirements and owner audit read.
-- One atomic statement, including preflight and postflight; safe in an outer
-- migration transaction. No function body/config/trigger or audit-row changes.
-- Body hashes bind the live 2026-12-01 postgres/INVOKER production sources.
DO $read_surface_acl$
DECLARE
  target record;
  source record;
  function_oid oid;
  function_oids oid[]:='{}'::oid[];
  audit_oid oid:=pg_catalog.to_regclass('public.sync_operation_log');
  authenticated_oid oid:=pg_catalog.to_regrole('authenticated');
  anon_oid oid:=pg_catalog.to_regrole('anon');
  service_oid oid:=pg_catalog.to_regrole('service_role');
  postgres_oid oid:=pg_catalog.to_regrole('postgres');
  functions_before jsonb;
  functions_after jsonb;
  table_before jsonb;
  table_after jsonb;
  policies_before jsonb;
  policies_after jsonb;
  triggers_before jsonb;
  triggers_after jsonb;
  other_table_acl_before jsonb;
  other_table_acl_after jsonb;
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout','5s',true);
  PERFORM pg_catalog.set_config('statement_timeout','60s',true);
  IF authenticated_oid IS NULL OR anon_oid IS NULL OR service_oid IS NULL OR postgres_oid IS NULL THEN
    RAISE EXCEPTION 'read surface ACL required role missing';
  END IF;

  -- Validate every member before the first privilege change. Do not repair an
  -- unknown source by replaying an older CREATE FUNCTION over current guards.
  FOR target IN SELECT * FROM (VALUES
    ('public.get_all_projects_data(timestamp with time zone)','3b34ff4ea16f18368db82326a0c491c9','empty'),
    ('public.get_dashboard_stats()','7eae9278c968dda305b9ec5396af45fa','catalog-public'),
    ('public.get_projects_list(integer,integer)','00a9c7aaf2936e88d4a70393b4ed61d0','empty'),
    ('public.get_user_projects_meta(timestamp with time zone)','a6c4644c8f593a84043174f9c5af001b','catalog-public')
  ) AS reviewed(signature,body_md5,path_mode)
  LOOP
    function_oid:=pg_catalog.to_regprocedure(target.signature);
    SELECT p.*,l.lanname INTO source FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid=p.prolang WHERE p.oid=function_oid;
    IF NOT FOUND OR source.proowner<>postgres_oid OR source.prosecdef
      OR source.prokind<>'f' OR source.proretset OR source.provariadic<>0
      OR source.proargmodes IS NOT NULL OR source.proallargtypes IS NOT NULL
      OR source.prorettype<>'pg_catalog.json'::pg_catalog.regtype
      OR source.lanname<>'plpgsql'
      OR pg_catalog.md5(pg_catalog.replace(source.prosrc,E'\r\n',E'\n'))<>target.body_md5
      OR (target.path_mode='empty' AND source.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[])
      OR (target.path_mode='catalog-public' AND source.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::text[])
      OR EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(source.proacl,pg_catalog.acldefault('f',source.proowner))) acl
        WHERE acl.grantee NOT IN(0,postgres_oid,anon_oid,authenticated_oid,service_oid)
          OR acl.grantor<>postgres_oid)
    THEN RAISE EXCEPTION 'read surface ACL unreviewed function source: %',target.signature; END IF;
    function_oids:=pg_catalog.array_append(function_oids,function_oid);
  END LOOP;
  IF pg_catalog.cardinality(function_oids)<>4 THEN RAISE EXCEPTION 'read surface ACL scope mismatch'; END IF;

  IF audit_oid IS NULL THEN RAISE EXCEPTION 'read surface ACL audit table source drift'; END IF;
  -- Prevent a concurrent policy/owner change between the exact precheck and
  -- SELECT grant. This metadata transaction has bounded lock acquisition.
  LOCK TABLE public.sync_operation_log IN SHARE ROW EXCLUSIVE MODE;
  IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid=audit_oid
    AND c.relkind='r' AND c.relowner=postgres_oid AND c.relrowsecurity AND NOT c.relforcerowsecurity)
  THEN RAISE EXCEPTION 'read surface ACL audit table source drift'; END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid=audit_oid)<>1
    OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid=audit_oid
      AND p.polname='sync_operation_log_owner_select' AND p.polcmd='r'
      AND p.polpermissive AND p.polroles=ARRAY[authenticated_oid]::oid[]
      AND pg_catalog.pg_get_expr(p.polqual,p.polrelid)='(user_id = ( SELECT auth.uid() AS uid))'
      AND p.polwithcheck IS NULL)
  THEN RAISE EXCEPTION 'read surface ACL owner policy source drift'; END IF;
  IF pg_catalog.has_table_privilege('authenticated',audit_oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    OR pg_catalog.has_any_column_privilege('authenticated',audit_oid,'INSERT,UPDATE,REFERENCES')
    OR pg_catalog.has_table_privilege('anon',audit_oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    OR pg_catalog.has_any_column_privilege('anon',audit_oid,'SELECT,INSERT,UPDATE,REFERENCES')
  THEN RAISE EXCEPTION 'read surface ACL audit privilege source drift'; END IF;

  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(p.*)-'proacl' ORDER BY p.oid)
    INTO functions_before FROM pg_catalog.pg_proc p WHERE p.oid=ANY(function_oids);
  SELECT pg_catalog.to_jsonb(c.*)-'relacl' INTO table_before FROM pg_catalog.pg_class c WHERE c.oid=audit_oid;
  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(p.*) ORDER BY p.oid)
    INTO policies_before FROM pg_catalog.pg_policy p WHERE p.polrelid=audit_oid;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(t.*) ORDER BY t.oid),'[]'::jsonb)
    INTO triggers_before FROM pg_catalog.pg_trigger t WHERE t.tgrelid=audit_oid OR t.tgfoid=ANY(function_oids);
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(acl.*) ORDER BY acl.grantee,acl.privilege_type),'[]'::jsonb)
    INTO other_table_acl_before FROM pg_catalog.pg_class c,
      LATERAL pg_catalog.aclexplode(COALESCE(c.relacl,pg_catalog.acldefault('r',c.relowner))) acl
    WHERE c.oid=audit_oid AND acl.grantee<>authenticated_oid;

  REVOKE EXECUTE ON FUNCTION public.get_all_projects_data(timestamp with time zone)
    FROM PUBLIC, anon, authenticated, service_role;
  REVOKE EXECUTE ON FUNCTION public.get_dashboard_stats()
    FROM PUBLIC, anon, authenticated, service_role;
  REVOKE EXECUTE ON FUNCTION public.get_projects_list(integer,integer)
    FROM PUBLIC, anon, authenticated, service_role;
  REVOKE EXECUTE ON FUNCTION public.get_user_projects_meta(timestamp with time zone)
    FROM PUBLIC, anon, authenticated, service_role;
  GRANT SELECT ON TABLE public.sync_operation_log TO authenticated;

  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(p.*)-'proacl' ORDER BY p.oid)
    INTO functions_after FROM pg_catalog.pg_proc p WHERE p.oid=ANY(function_oids);
  SELECT pg_catalog.to_jsonb(c.*)-'relacl' INTO table_after FROM pg_catalog.pg_class c WHERE c.oid=audit_oid;
  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(p.*) ORDER BY p.oid)
    INTO policies_after FROM pg_catalog.pg_policy p WHERE p.polrelid=audit_oid;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(t.*) ORDER BY t.oid),'[]'::jsonb)
    INTO triggers_after FROM pg_catalog.pg_trigger t WHERE t.tgrelid=audit_oid OR t.tgfoid=ANY(function_oids);
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(acl.*) ORDER BY acl.grantee,acl.privilege_type),'[]'::jsonb)
    INTO other_table_acl_after FROM pg_catalog.pg_class c,
      LATERAL pg_catalog.aclexplode(COALESCE(c.relacl,pg_catalog.acldefault('r',c.relowner))) acl
    WHERE c.oid=audit_oid AND acl.grantee<>authenticated_oid;
  IF functions_after IS DISTINCT FROM functions_before OR table_after IS DISTINCT FROM table_before
    OR policies_after IS DISTINCT FROM policies_before OR triggers_after IS DISTINCT FROM triggers_before
    OR other_table_acl_after IS DISTINCT FROM other_table_acl_before
  THEN RAISE EXCEPTION 'read surface ACL changed non-ACL metadata or unrelated audit grants'; END IF;
  FOREACH function_oid IN ARRAY function_oids LOOP
    IF pg_catalog.has_function_privilege('anon',function_oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated',function_oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('service_role',function_oid,'EXECUTE')
      OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p,
        LATERAL pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) acl
        WHERE p.oid=function_oid AND acl.grantee=0 AND acl.privilege_type='EXECUTE')
    THEN RAISE EXCEPTION 'read surface ACL retired function retained API execution: %',function_oid::regprocedure; END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('authenticated',audit_oid,'SELECT')
    OR pg_catalog.has_table_privilege('authenticated',audit_oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    OR pg_catalog.has_any_column_privilege('authenticated',audit_oid,'INSERT,UPDATE,REFERENCES')
    OR pg_catalog.has_table_privilege('anon',audit_oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    OR pg_catalog.has_any_column_privilege('anon',audit_oid,'SELECT,INSERT,UPDATE,REFERENCES')
  THEN RAISE EXCEPTION 'read surface ACL audit postcondition failed'; END IF;
  PERFORM pg_catalog.pg_notify('pgrst','reload schema');
END;
$read_surface_acl$;
