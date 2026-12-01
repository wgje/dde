-- Internal trigger functions are invoked through their existing trigger OIDs.
-- Revoke direct API EXECUTE only; preserve bodies, owner, paths and attachments.
-- Requires graph 010 and recorder 018 postimages; no client/owner RLS helpers.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $trigger_helper_acl$
DECLARE
  target record;
  current_function record;
  function_oid oid;
  normalized_body text;
  metadata_before jsonb;
  metadata_after jsonb;
  triggers_before jsonb;
  triggers_after jsonb;
  changed_functions integer:=0;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('update_updated_at_column',false,'catalog-public',ARRAY['301a884953d37769916294bb60562e05','da5ac28a58c8b4bb30209bf0d3d7082c']),
    ('trigger_set_updated_at',false,'catalog-public',ARRAY['da5ac28a58c8b4bb30209bf0d3d7082c']),
    ('user_preferences_keep_latest_backup_proof',false,'backup-path',ARRAY['a0d5c2e50237238fb8eee02ad92fc905']),
    ('prevent_tombstoned_connection_writes',false,'catalog-public',ARRAY['c8b2dd2b3ab89057853a983611173aa2']),
    ('record_connection_tombstone',true,'catalog-temp',ARRAY['db47ff893b78dbbfebe47238e293f4df']),
    ('prevent_tombstoned_task_writes',true,'catalog-temp',ARRAY['635ffecd8c95425c5f9c190babdfbaa7']),
    ('check_version_increment',false,'catalog-public',ARRAY['cee4985fbedb0dff7b938f6e96ef7a29']),
    ('validate_task_data',false,'catalog-public',ARRAY['0afe5cfe0c8e7a4b51a5bf1236b043a5','1753b6e4aa38226dee60c7ffe0e0efd4']),
    ('prevent_soft_deleted_row_resurrection',false,'public-temp',ARRAY['7c2379ec42612b40d67ef36dd6f31951'])
  ) AS reviewed(function_name,security_definer,path_mode,body_md5s)
  LOOP
    function_oid:=pg_catalog.to_regprocedure(format('public.%I()',target.function_name));
    SELECT p.*,r.rolname AS owner_name INTO current_function FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_roles r ON r.oid=p.proowner WHERE p.oid=function_oid;
    IF NOT FOUND OR current_function.owner_name<>'postgres'
      OR current_function.prorettype<>'pg_catalog.trigger'::regtype
      OR current_function.pronargs<>0 OR current_function.proretset
      OR current_function.prosecdef IS DISTINCT FROM target.security_definer
      OR current_function.provolatile<>'v'
    THEN RAISE EXCEPTION 'trigger ACL source kind/owner/security drift: %',target.function_name; END IF;
    normalized_body:=replace(current_function.prosrc,E'\r\n',E'\n');
    IF NOT(md5(normalized_body)=ANY(target.body_md5s))
      OR(target.path_mode='catalog-public' AND current_function.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::text[])
      OR(target.path_mode='catalog-temp' AND current_function.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[])
      OR(target.path_mode='public-temp' AND current_function.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[])
      OR(target.path_mode='backup-path' AND current_function.proconfig IS NOT NULL
        AND current_function.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[])
      OR EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(current_function.proacl,pg_catalog.acldefault('f',current_function.proowner))) acl
        WHERE acl.grantee NOT IN(0,current_function.proowner,'anon'::regrole::oid,'authenticated'::regrole::oid,'service_role'::regrole::oid)
          OR acl.grantor<>current_function.proowner)
    THEN RAISE EXCEPTION 'trigger ACL body/path/grantor source drift: %, body %',target.function_name,md5(normalized_body); END IF;

    SELECT to_jsonb(p.*)-'proacl' INTO metadata_before FROM pg_catalog.pg_proc p WHERE p.oid=function_oid;
    SELECT COALESCE(jsonb_agg(to_jsonb(t.*) ORDER BY t.oid),'[]'::jsonb) INTO triggers_before
      FROM pg_catalog.pg_trigger t WHERE t.tgfoid=function_oid;
    -- trigger_set_updated_at and the superseded connection guard may currently
    -- have zero attachments. Preserve that exact state; never recreate hooks.
    EXECUTE format('REVOKE ALL ON FUNCTION public.%I() FROM PUBLIC, anon, authenticated, service_role',target.function_name);
    SELECT to_jsonb(p.*)-'proacl' INTO metadata_after FROM pg_catalog.pg_proc p WHERE p.oid=function_oid;
    SELECT COALESCE(jsonb_agg(to_jsonb(t.*) ORDER BY t.oid),'[]'::jsonb) INTO triggers_after
      FROM pg_catalog.pg_trigger t WHERE t.tgfoid=function_oid;
    IF metadata_after IS DISTINCT FROM metadata_before OR triggers_after IS DISTINCT FROM triggers_before
      OR pg_catalog.has_function_privilege('anon',function_oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated',function_oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('service_role',function_oid,'EXECUTE')
      OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p,
        LATERAL pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) acl
        WHERE p.oid=function_oid AND acl.grantee<>p.proowner AND acl.privilege_type='EXECUTE')
    THEN RAISE EXCEPTION 'trigger ACL convergence changed behavior/attachment or retained direct access: %',target.function_name; END IF;
    changed_functions:=changed_functions+1;
  END LOOP;
  IF changed_functions<>9 THEN RAISE EXCEPTION 'trigger ACL scope mismatch'; END IF;
END;
$trigger_helper_acl$;
NOTIFY pgrst,'reload schema';
