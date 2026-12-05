-- Local managed Supabase profile only. Root runs transactional:false.
-- Execute the actual 024 statement, byte-bound by the companion contract spec.
-- The embedded statement is generated from the migration, never a copied guard.
-- Unsafe policy/source/privilege fixtures and every DDL/ACL change roll back.
BEGIN;
SET LOCAL statement_timeout='45s';
DO $local_profile$
BEGIN
 IF current_database()<>'sandbox' OR inet_server_addr() IS NOT NULL
  OR to_regprocedure('auth.uid()') IS NULL
  OR NOT EXISTS(SELECT 1 FROM pg_extension WHERE extname='supabase_vault') THEN
  RAISE EXCEPTION 'read surface ACL preconditions require the root-owned local Supabase sandbox';
 END IF;
END; $local_profile$;
CREATE TEMP TABLE read_surface_acl_candidate(source text NOT NULL);
INSERT INTO read_surface_acl_candidate VALUES($candidate_024$-- Restore the already documented legacy read-RPC retirements and owner audit read.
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
$candidate_024$);
CREATE TEMP TABLE read_surface_precondition_receipts(case_name text,passed boolean,detail jsonb);
CREATE FUNCTION pg_temp.read_surface_catalog() RETURNS jsonb LANGUAGE sql AS $snapshot$
 SELECT jsonb_build_object(
  'functions',(SELECT jsonb_agg(to_jsonb(p.*) ORDER BY p.oid) FROM pg_proc p WHERE p.oid IN (
   'public.get_all_projects_data(timestamptz)'::regprocedure,'public.get_dashboard_stats()'::regprocedure,
   'public.get_projects_list(integer,integer)'::regprocedure,'public.get_user_projects_meta(timestamptz)'::regprocedure)),
  'table',(SELECT to_jsonb(c.*) FROM pg_class c WHERE c.oid='public.sync_operation_log'::regclass),
  'policies',(SELECT jsonb_agg(to_jsonb(p.*) ORDER BY p.oid) FROM pg_policy p WHERE p.polrelid='public.sync_operation_log'::regclass),
  'triggers',(SELECT coalesce(jsonb_agg(to_jsonb(t.*) ORDER BY t.oid),'[]'::jsonb) FROM pg_trigger t
   WHERE t.tgrelid='public.sync_operation_log'::regclass));
$snapshot$;
CREATE FUNCTION pg_temp.expect_read_surface_rejection(label text,expected_message text) RETURNS void LANGUAGE plpgsql AS $expect$
DECLARE before_catalog jsonb;after_catalog jsonb;actual_source text;state text;message text;passed boolean;
BEGIN
 SELECT source INTO actual_source FROM read_surface_acl_candidate;
 before_catalog:=pg_temp.read_surface_catalog();
 BEGIN
  EXECUTE actual_source;
 EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE,message=MESSAGE_TEXT;
 END;
 after_catalog:=pg_temp.read_surface_catalog();
 passed:=state='P0001' AND position(expected_message IN message)=1
  AND after_catalog=before_catalog
  AND has_function_privilege('authenticated','public.get_all_projects_data(timestamptz)','EXECUTE')
  AND has_function_privilege('authenticated','public.get_dashboard_stats()','EXECUTE')
  AND has_function_privilege('authenticated','public.get_projects_list(integer,integer)','EXECUTE')
  AND has_function_privilege('authenticated','public.get_user_projects_meta(timestamptz)','EXECUTE')
  AND NOT has_table_privilege('authenticated','public.sync_operation_log','SELECT');
 INSERT INTO read_surface_precondition_receipts VALUES(label,coalesce(passed,false),
  jsonb_build_object('sqlState',state,'message',message,'catalogUnchanged',after_catalog=before_catalog));
END; $expect$;
-- BEGIN reviewed production preimage
-- Test-only historical sources; never apply this fixture to a production database.
CREATE OR REPLACE FUNCTION public.get_user_projects_meta(
  p_since_timestamp TIMESTAMPTZ DEFAULT '1970-01-01'::timestamptz
)
RETURNS JSON
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_result JSON;
  v_user_id UUID;
BEGIN
  v_user_id := auth.uid();

  SELECT json_build_object(
    'projects', COALESCE((
      SELECT json_agg(row_to_json(p.*))
      FROM (
        SELECT id, owner_id, title, description, created_date, updated_at, deleted_at, version
        FROM public.projects
        WHERE owner_id = v_user_id
          AND deleted_at IS NULL
          AND updated_at > p_since_timestamp
        ORDER BY updated_at DESC
      ) p
    ), '[]'::json),
    'server_time', now()
  ) INTO v_result;

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_all_projects_data(
  p_since_timestamp TIMESTAMPTZ DEFAULT '1970-01-01'::TIMESTAMPTZ
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_result JSON;
  v_user_id UUID;
BEGIN
  v_user_id := auth.uid();

  SELECT json_build_object(
    'projects', COALESCE((
      SELECT json_agg(row_to_json(p.*) ORDER BY p.updated_at DESC)
      FROM (
        SELECT id, owner_id, title, description, created_date, updated_at, deleted_at, version
        FROM public.projects
        WHERE owner_id = v_user_id
          AND deleted_at IS NULL
          AND updated_at > p_since_timestamp
      ) p
    ), '[]'::json),
    'server_time', now()
  ) INTO v_result;

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_dashboard_stats()
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  current_user_id uuid := (SELECT auth.uid());
BEGIN
  RETURN json_build_object(
    'pending', (
      SELECT COUNT(*)
      FROM public.tasks t
      JOIN public.projects p ON t.project_id = p.id
      WHERE p.owner_id = current_user_id
        AND p.deleted_at IS NULL
        AND t.status = 'active'
        AND t.deleted_at IS NULL
    ),
    'completed', (
      SELECT COUNT(*)
      FROM public.tasks t
      JOIN public.projects p ON t.project_id = p.id
      WHERE p.owner_id = current_user_id
        AND p.deleted_at IS NULL
        AND t.status = 'completed'
        AND t.deleted_at IS NULL
    ),
    'projects', (
      SELECT COUNT(*)
      FROM public.projects
      WHERE owner_id = current_user_id
        AND deleted_at IS NULL
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_projects_list(
  p_limit INT DEFAULT 50,
  p_offset INT DEFAULT 0
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_result JSON;
  v_user_id UUID;
BEGIN
  v_user_id := auth.uid();

  SELECT json_build_object(
    'projects', COALESCE((
      SELECT json_agg(json_build_object(
        'id', p.id,
        'owner_id', p.owner_id,
        'title', p.title,
        'description', p.description,
        'created_date', p.created_date,
        'updated_at', p.updated_at,
        'version', p.version,
        'task_count', (SELECT COUNT(*) FROM public.tasks WHERE project_id = p.id AND deleted_at IS NULL),
        'last_modified', (SELECT MAX(updated_at) FROM (
          SELECT updated_at FROM public.tasks WHERE project_id = p.id
          UNION ALL
          SELECT updated_at FROM public.connections WHERE project_id = p.id
        ) AS updates)
      ) ORDER BY p.updated_at DESC)
      FROM (
        SELECT *
        FROM public.projects
        WHERE owner_id = v_user_id
          AND deleted_at IS NULL
        ORDER BY updated_at DESC
        LIMIT p_limit OFFSET p_offset
      ) p
    ), '[]'::json),
    'total', (
      SELECT COUNT(*)
      FROM public.projects
      WHERE owner_id = v_user_id
        AND deleted_at IS NULL
    ),
    'server_time', now()
  ) INTO v_result;

  RETURN v_result;
END;
$$;
ALTER FUNCTION public.get_all_projects_data(timestamptz) SECURITY INVOKER STABLE;
ALTER FUNCTION public.get_dashboard_stats() SECURITY INVOKER STABLE;
ALTER FUNCTION public.get_projects_list(integer,integer) SECURITY INVOKER STABLE;
ALTER TABLE public.sync_operation_log NO FORCE ROW LEVEL SECURITY;
-- END reviewed production preimage

-- Represent the exposed production preimage even if run after 024. These are
-- synthetic local ACL fixtures and are rolled back with the outer transaction.
GRANT EXECUTE ON FUNCTION public.get_all_projects_data(timestamptz),public.get_dashboard_stats(),
 public.get_projects_list(integer,integer),public.get_user_projects_meta(timestamptz)
 TO PUBLIC,anon,authenticated,service_role;
REVOKE SELECT ON TABLE public.sync_operation_log FROM authenticated;
ALTER POLICY sync_operation_log_owner_select ON public.sync_operation_log USING (true);
SELECT pg_temp.expect_read_surface_rejection('unsafe-owner-select-policy-rejected-without-partial-acl',
 'read surface ACL owner policy source drift');
ALTER POLICY sync_operation_log_owner_select ON public.sync_operation_log USING (user_id=(SELECT auth.uid()));
CREATE POLICY read_surface_unsafe_extra_select ON public.sync_operation_log FOR SELECT TO authenticated USING (true);
SELECT pg_temp.expect_read_surface_rejection('extra-permissive-select-policy-rejected-without-partial-acl',
 'read surface ACL owner policy source drift');
DROP POLICY read_surface_unsafe_extra_select ON public.sync_operation_log;
ALTER POLICY sync_operation_log_owner_select ON public.sync_operation_log TO PUBLIC;
SELECT pg_temp.expect_read_surface_rejection('owner-policy-role-drift-rejected-without-partial-acl',
 'read surface ACL owner policy source drift');
ALTER POLICY sync_operation_log_owner_select ON public.sync_operation_log TO authenticated;
GRANT INSERT ON TABLE public.sync_operation_log TO authenticated;
SELECT pg_temp.expect_read_surface_rejection('unexpected-audit-write-grant-rejected-without-partial-acl',
 'read surface ACL audit privilege source drift');
REVOKE INSERT ON TABLE public.sync_operation_log FROM authenticated;
DO $source_drift$
DECLARE original_definition text;original_body text;drifted_definition text;
BEGIN
 SELECT pg_get_functiondef(p.oid),p.prosrc INTO original_definition,original_body FROM pg_proc p
  WHERE p.oid='public.get_dashboard_stats()'::regprocedure;
 drifted_definition:=replace(original_definition,original_body,original_body||E'\n-- synthetic source-drift fixture\n');
 IF drifted_definition=original_definition THEN RAISE EXCEPTION 'source drift fixture did not change body';END IF;
 EXECUTE drifted_definition;
 PERFORM pg_temp.expect_read_surface_rejection('unknown-function-body-rejected-without-partial-acl',
  'read surface ACL unreviewed function source:');
 EXECUTE original_definition;
END; $source_drift$;
DO $idempotency$
DECLARE actual_source text;once_catalog jsonb;twice_catalog jsonb;passed boolean;
BEGIN
 SELECT source INTO actual_source FROM read_surface_acl_candidate;
 EXECUTE actual_source;
 once_catalog:=pg_temp.read_surface_catalog();
 EXECUTE actual_source;
 twice_catalog:=pg_temp.read_surface_catalog();
 passed:=once_catalog=twice_catalog
  AND has_table_privilege('authenticated','public.sync_operation_log','SELECT')
  AND NOT has_table_privilege('authenticated','public.sync_operation_log','INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('anon','public.sync_operation_log','SELECT,INSERT,UPDATE,DELETE')
  AND NOT has_function_privilege('authenticated','public.get_all_projects_data(timestamptz)','EXECUTE')
  AND NOT has_function_privilege('authenticated','public.get_dashboard_stats()','EXECUTE')
  AND NOT has_function_privilege('authenticated','public.get_projects_list(integer,integer)','EXECUTE')
  AND NOT has_function_privilege('authenticated','public.get_user_projects_meta(timestamptz)','EXECUTE');
 INSERT INTO read_surface_precondition_receipts VALUES('actual-migration-is-idempotent',coalesce(passed,false),
  jsonb_build_object('catalogStable',once_catalog=twice_catalog));
END; $idempotency$;
SELECT * FROM read_surface_precondition_receipts ORDER BY case_name;
DO $verdict$
BEGIN
 IF (SELECT count(*) FROM read_surface_precondition_receipts)<>6
  OR EXISTS(SELECT 1 FROM read_surface_precondition_receipts WHERE NOT passed) THEN
  RAISE EXCEPTION 'READ_SURFACE_ACL_PRECONDITION_FAILED: %',
   (SELECT jsonb_agg(to_jsonb(r.*)) FROM read_surface_precondition_receipts r WHERE NOT passed);
 END IF;
END; $verdict$;
ROLLBACK;
