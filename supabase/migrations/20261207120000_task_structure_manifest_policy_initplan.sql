-- 120: task structure manifest owner-access policies use a scalar subquery for auth.uid().
-- Narrow follow-up to 20261207110000_task_structure_keep_children_manifest.sql.
-- The applied 110 source bytes stay untouched; this file only re-expresses the two
-- owner-access policies so auth.uid() is hoisted to a single InitPlan instead of
-- being evaluated per row. Roles, command, permissiveness, RLS, FORCE, table
-- ownership and the owner relationship are preserved. No business DML, no Auth config.
--
-- Admission is by exact MD5 of pg_get_expr output (whitespace, identifier casing and
-- aliases all matter). Two reviewed states exist per policy: the 110 preimage and the
-- canonical PostgreSQL postimage. Anything else fails closed. No text normalization.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $task_structure_manifest_policy_initplan$
DECLARE
  v_target record;
  v_rel oid;
  v_owner oid;
  v_rls boolean;
  v_force boolean;
  v_pol record;
  v_qual text;
  v_check text;
  v_qual_md5 text;
  v_check_md5 text;
  v_roles text[];
  v_applied integer := 0;
BEGIN
  FOR v_target IN
    SELECT *
      FROM (VALUES
        ('task_structure_operation_manifests'::text,
         'task_structure_manifests_owner_access'::text,
         'e0c5f772f714c133ab547fbb3f6befbd'::text,
         '14aaaf87120a738bf76d35f9e7adab64'::text,
         'ALTER POLICY task_structure_manifests_owner_access ON public.task_structure_operation_manifests USING (owner_id = (SELECT auth.uid())) WITH CHECK (owner_id = (SELECT auth.uid()))'::text),
        ('task_structure_operation_members'::text,
         'task_structure_members_owner_access'::text,
         '185dbf9bf88181a129a70ea5ab999661'::text,
         '3de380ca0ce92f9ddb994969f04a3f68'::text,
         'ALTER POLICY task_structure_members_owner_access ON public.task_structure_operation_members USING (EXISTS (SELECT 1 FROM public.task_structure_operation_manifests m WHERE m.operation_id = task_structure_operation_members.operation_id AND m.owner_id = (SELECT auth.uid()))) WITH CHECK (EXISTS (SELECT 1 FROM public.task_structure_operation_manifests m WHERE m.operation_id = task_structure_operation_members.operation_id AND m.owner_id = (SELECT auth.uid())))'::text)
      ) AS t(relname, polname, old_md5, new_md5, alter_sql)
  LOOP
    v_rel := to_regclass('public.' || v_target.relname);
    IF v_rel IS NULL THEN
      RAISE EXCEPTION '120 preflight failed: relation public.% missing', v_target.relname;
    END IF;

    SELECT c.relowner, c.relrowsecurity, c.relforcerowsecurity
      INTO v_owner, v_rls, v_force
      FROM pg_class c
     WHERE c.oid = v_rel;
    IF v_owner IS DISTINCT FROM 'postgres'::regrole
       OR v_rls IS DISTINCT FROM true
       OR v_force IS DISTINCT FROM true THEN
      RAISE EXCEPTION '120 preflight failed: % owner/RLS/FORCE drift', v_target.relname;
    END IF;

    SELECT p.*
      INTO v_pol
      FROM pg_policy p
     WHERE p.polrelid = v_rel
       AND p.polname = v_target.polname;
    IF NOT FOUND THEN
      RAISE EXCEPTION '120 preflight failed: policy % missing on %', v_target.polname, v_target.relname;
    END IF;

    IF v_pol.polcmd::text <> '*'
       OR v_pol.polpermissive IS DISTINCT FROM true THEN
      RAISE EXCEPTION '120 preflight failed: policy % command/permissive drift', v_target.polname;
    END IF;

    SELECT array_agg(r.rolname::text ORDER BY r.rolname)
      INTO v_roles
      FROM unnest(v_pol.polroles) AS o(role_oid)
      JOIN pg_roles r ON r.oid = o.role_oid;
    IF v_roles IS DISTINCT FROM ARRAY['postgres']::text[] THEN
      RAISE EXCEPTION '120 preflight failed: policy % roles drift: %', v_target.polname, v_roles;
    END IF;

    v_qual := pg_get_expr(v_pol.polqual, v_pol.polrelid);
    v_check := pg_get_expr(v_pol.polwithcheck, v_pol.polrelid);
    IF v_qual IS NULL OR v_check IS NULL THEN
      RAISE EXCEPTION '120 preflight failed: policy % using/check missing', v_target.polname;
    END IF;
    v_qual_md5 := md5(v_qual);
    v_check_md5 := md5(v_check);

    IF v_qual_md5 = v_target.old_md5 AND v_check_md5 = v_target.old_md5 THEN
      EXECUTE v_target.alter_sql;
      v_applied := v_applied + 1;
    ELSIF v_qual_md5 <> v_target.new_md5 OR v_check_md5 <> v_target.new_md5 THEN
      RAISE EXCEPTION '120 preflight failed: policy % expression drift (qual %, check %)',
        v_target.polname, v_qual_md5, v_check_md5;
    ELSE
      RAISE NOTICE '120 policy % already at reviewed postimage', v_target.polname;
    END IF;

    SELECT p.*
      INTO v_pol
      FROM pg_policy p
     WHERE p.polrelid = v_rel
       AND p.polname = v_target.polname;

    SELECT array_agg(r.rolname::text ORDER BY r.rolname)
      INTO v_roles
      FROM unnest(v_pol.polroles) AS o(role_oid)
      JOIN pg_roles r ON r.oid = o.role_oid;

    v_qual := pg_get_expr(v_pol.polqual, v_pol.polrelid);
    v_check := pg_get_expr(v_pol.polwithcheck, v_pol.polrelid);
    IF v_qual IS NULL OR v_check IS NULL THEN
      RAISE EXCEPTION '120 postcondition failed: policy % using/check missing', v_target.polname;
    END IF;

    IF v_pol.polcmd::text <> '*'
       OR v_pol.polpermissive IS DISTINCT FROM true
       OR v_roles IS DISTINCT FROM ARRAY['postgres']::text[]
       OR md5(v_qual) IS DISTINCT FROM v_target.new_md5
       OR md5(v_check) IS DISTINCT FROM v_target.new_md5 THEN
      RAISE EXCEPTION '120 postcondition failed: policy % metadata/expression drift', v_target.polname;
    END IF;

    SELECT c.relowner, c.relrowsecurity, c.relforcerowsecurity
      INTO v_owner, v_rls, v_force
      FROM pg_class c
     WHERE c.oid = v_rel;
    IF v_owner IS DISTINCT FROM 'postgres'::regrole
       OR v_rls IS DISTINCT FROM true
       OR v_force IS DISTINCT FROM true THEN
      RAISE EXCEPTION '120 postcondition failed: % owner/RLS/FORCE drift', v_target.relname;
    END IF;
  END LOOP;

  RAISE NOTICE '120 policy initplan applied=% postimageVerified', v_applied;
END;
$task_structure_manifest_policy_initplan$;

NOTIFY pgrst, 'reload schema';
COMMIT;