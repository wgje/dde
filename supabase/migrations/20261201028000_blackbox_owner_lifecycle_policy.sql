-- Black Box entries belong to user_id independently of project lifecycle.
-- Strictly accept the captured production/fresh policy sets or this postimage.
-- Policies only: no row rewrite, ACL, trigger, function-body or owner change.
DO $blackbox_owner_lifecycle$
DECLARE
  relation_oid oid:=pg_catalog.to_regclass('public.black_box_entries');
  postgres_oid oid:=pg_catalog.to_regrole('postgres');
  source_policies jsonb;
  policies_after jsonb;
  production_policies constant jsonb:='[{"name":"black_box_delete_optimized","command":"d","permissive":true,"roles":["public"],"using":"(user_id = current_user_id())","check":null},{"name":"black_box_insert_optimized","command":"a","permissive":true,"roles":["public"],"using":null,"check":"(user_id = current_user_id())"},{"name":"black_box_select_optimized","command":"r","permissive":true,"roles":["public"],"using":"((user_id = current_user_id()) OR (project_id IN ( SELECT user_accessible_project_ids() AS user_accessible_project_ids)))","check":null},{"name":"black_box_update_optimized","command":"w","permissive":true,"roles":["public"],"using":"(user_id = current_user_id())","check":null}]'::jsonb;
  fresh_policies constant jsonb:='[{"name":"black_box_delete_policy","command":"d","permissive":true,"roles":["authenticated"],"using":"((( SELECT current_user_id() AS current_user_id) = user_id) AND ((project_id IS NULL) OR (project_id IN ( SELECT user_accessible_project_ids() AS user_accessible_project_ids))))","check":null},{"name":"black_box_insert_policy","command":"a","permissive":true,"roles":["authenticated"],"using":null,"check":"((( SELECT current_user_id() AS current_user_id) = user_id) AND ((project_id IS NULL) OR (project_id IN ( SELECT user_accessible_project_ids() AS user_accessible_project_ids))))"},{"name":"black_box_select_policy","command":"r","permissive":true,"roles":["authenticated"],"using":"((( SELECT current_user_id() AS current_user_id) = user_id) AND ((project_id IS NULL) OR (project_id IN ( SELECT user_accessible_project_ids() AS user_accessible_project_ids))))","check":null},{"name":"black_box_update_policy","command":"w","permissive":true,"roles":["authenticated"],"using":"((( SELECT current_user_id() AS current_user_id) = user_id) AND ((project_id IS NULL) OR (project_id IN ( SELECT user_accessible_project_ids() AS user_accessible_project_ids))))","check":"((( SELECT current_user_id() AS current_user_id) = user_id) AND ((project_id IS NULL) OR (project_id IN ( SELECT user_accessible_project_ids() AS user_accessible_project_ids))))"}]'::jsonb;
  final_policies constant jsonb:='[{"name":"black_box_owner_delete","command":"d","permissive":true,"roles":["authenticated"],"using":"(user_id = ( SELECT auth.uid() AS uid))","check":null},{"name":"black_box_owner_insert","command":"a","permissive":true,"roles":["authenticated"],"using":null,"check":"(user_id = ( SELECT auth.uid() AS uid))"},{"name":"black_box_owner_select","command":"r","permissive":true,"roles":["authenticated"],"using":"(user_id = ( SELECT auth.uid() AS uid))","check":null},{"name":"black_box_owner_update","command":"w","permissive":true,"roles":["authenticated"],"using":"(user_id = ( SELECT auth.uid() AS uid))","check":"(user_id = ( SELECT auth.uid() AS uid))"}]'::jsonb;
  table_before jsonb;
  table_after jsonb;
  triggers_before jsonb;
  triggers_after jsonb;
  target record;
  acl_entries text[];
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout','5s',true);
  PERFORM pg_catalog.set_config('statement_timeout','60s',true);
  -- Stable pg_get_expr rendering of the reviewed public/auth helper names.
  PERFORM pg_catalog.set_config('search_path','pg_catalog, public',true);
  IF relation_oid IS NULL THEN RAISE EXCEPTION 'blackbox lifecycle table missing';END IF;
  LOCK TABLE public.black_box_entries IN SHARE ROW EXCLUSIVE MODE;
  IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid=relation_oid
    AND c.relkind='r' AND c.relowner=postgres_oid AND c.relrowsecurity AND c.relforcerowsecurity)
    OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid=relation_oid
      AND a.attname='user_id' AND a.atttypid='pg_catalog.uuid'::regtype AND a.attnotnull AND NOT a.attisdropped)
  THEN RAISE EXCEPTION 'blackbox lifecycle owner/RLS/identity source drift';END IF;
  SELECT pg_catalog.array_agg(a::text ORDER BY a::text) INTO acl_entries
    FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.unnest(c.relacl) a WHERE c.oid=relation_oid;
  IF acl_entries IS DISTINCT FROM ARRAY['authenticated=arwd/postgres','postgres=arwdDxtm/postgres','service_role=arwdDxtm/postgres']::text[] THEN
    RAISE EXCEPTION 'blackbox lifecycle table ACL source drift';
  END IF;
  SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'name',p.polname::text,'command',p.polcmd::text,'permissive',p.polpermissive,
    'roles',(SELECT pg_catalog.jsonb_agg(CASE WHEN role_oid=0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(role_oid) END ORDER BY role_oid)
      FROM pg_catalog.unnest(p.polroles) role_oid),
    'using',pg_catalog.pg_get_expr(p.polqual,p.polrelid),'check',pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid)) ORDER BY p.polname)
    INTO source_policies FROM pg_catalog.pg_policy p WHERE p.polrelid=relation_oid;
  IF source_policies IS DISTINCT FROM production_policies
    AND source_policies IS DISTINCT FROM fresh_policies AND source_policies IS DISTINCT FROM final_policies
  THEN RAISE EXCEPTION 'blackbox lifecycle unreviewed policy source';END IF;
  IF source_policies=final_policies THEN RETURN;END IF;
  SELECT pg_catalog.to_jsonb(c.*) INTO table_before FROM pg_catalog.pg_class c WHERE c.oid=relation_oid;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(t.*) ORDER BY t.oid),'[]'::jsonb)
    INTO triggers_before FROM pg_catalog.pg_trigger t WHERE t.tgrelid=relation_oid;
  FOR target IN SELECT p.polname FROM pg_catalog.pg_policy p WHERE p.polrelid=relation_oid LOOP
    EXECUTE pg_catalog.format('DROP POLICY %I ON public.black_box_entries',target.polname);
  END LOOP;
  CREATE POLICY black_box_owner_select ON public.black_box_entries FOR SELECT TO authenticated
    USING (user_id=(SELECT auth.uid()));
  CREATE POLICY black_box_owner_insert ON public.black_box_entries FOR INSERT TO authenticated
    WITH CHECK (user_id=(SELECT auth.uid()));
  CREATE POLICY black_box_owner_update ON public.black_box_entries FOR UPDATE TO authenticated
    USING (user_id=(SELECT auth.uid())) WITH CHECK (user_id=(SELECT auth.uid()));
  CREATE POLICY black_box_owner_delete ON public.black_box_entries FOR DELETE TO authenticated
    USING (user_id=(SELECT auth.uid()));
  SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'name',p.polname::text,'command',p.polcmd::text,'permissive',p.polpermissive,
    'roles',(SELECT pg_catalog.jsonb_agg(CASE WHEN role_oid=0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(role_oid) END ORDER BY role_oid)
      FROM pg_catalog.unnest(p.polroles) role_oid),
    'using',pg_catalog.pg_get_expr(p.polqual,p.polrelid),'check',pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid)) ORDER BY p.polname)
    INTO policies_after FROM pg_catalog.pg_policy p WHERE p.polrelid=relation_oid;
  SELECT pg_catalog.to_jsonb(c.*) INTO table_after FROM pg_catalog.pg_class c WHERE c.oid=relation_oid;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(t.*) ORDER BY t.oid),'[]'::jsonb)
    INTO triggers_after FROM pg_catalog.pg_trigger t WHERE t.tgrelid=relation_oid;
  IF policies_after IS DISTINCT FROM final_policies OR table_after IS DISTINCT FROM table_before
    OR triggers_after IS DISTINCT FROM triggers_before THEN
    RAISE EXCEPTION 'blackbox lifecycle postcondition or non-policy metadata changed';
  END IF;
  PERFORM pg_catalog.pg_notify('pgrst','reload schema');
END;
$blackbox_owner_lifecycle$;
