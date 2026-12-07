-- Synthetic-only. Requires 070, 110 and 120 applied to a fresh Supabase SQL sandbox.
-- Run with psql -X -v ON_ERROR_STOP=1; the whole file rolls back.
BEGIN;
SET LOCAL statement_timeout = '60s';

DO $task_structure_manifest_policy_initplan_test$
DECLARE
  v_uid uuid := '0b6f2f7e-3d4e-4b8a-9d2f-6f3f0b1b7a01';
  v_foreign uuid := '1c7f3a8f-4e5f-4c9b-8e3a-7a4a1c2c8b02';
  v_manifest_new_md5 text := '14aaaf87120a738bf76d35f9e7adab64';
  v_member_new_md5 text := '3de380ca0ce92f9ddb994969f04a3f68';
  v_manifest_old_md5 text := 'e0c5f772f714c133ab547fbb3f6befbd';
  v_member_old_md5 text := '185dbf9bf88181a129a70ea5ab999661';
  v_qual text;
  v_check text;
  v_roles text[];
  v_cmd text;
  v_perm boolean;
  v_owner oid;
  v_rls boolean;
  v_force boolean;
  v_diff boolean;
  v_md5_one text;
  v_md5_two text;
  v_md5_three text;
  v_acl text;
  v_expr text;
BEGIN

  -- 1. Metadata must stay exactly as 110 created it.
  SELECT c.relowner, c.relrowsecurity, c.relforcerowsecurity
    INTO v_owner, v_rls, v_force
    FROM pg_class c WHERE c.oid = 'public.task_structure_operation_manifests'::regclass;
  IF v_owner IS DISTINCT FROM 'postgres'::regrole OR v_rls IS DISTINCT FROM true OR v_force IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'manifests owner/RLS/FORCE drift';
  END IF;
  SELECT c.relowner, c.relrowsecurity, c.relforcerowsecurity
    INTO v_owner, v_rls, v_force
    FROM pg_class c WHERE c.oid = 'public.task_structure_operation_members'::regclass;
  IF v_owner IS DISTINCT FROM 'postgres'::regrole OR v_rls IS DISTINCT FROM true OR v_force IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'members owner/RLS/FORCE drift';
  END IF;

  SELECT array_agg(r.rolname::text ORDER BY r.rolname), p.polcmd::text, p.polpermissive
    INTO v_roles, v_cmd, v_perm
    FROM pg_policy p JOIN pg_roles r ON r.oid = ANY(p.polroles)
   WHERE p.polrelid = 'public.task_structure_operation_manifests'::regclass
     AND p.polname = 'task_structure_manifests_owner_access'
   GROUP BY p.polcmd, p.polpermissive;
  IF v_roles IS DISTINCT FROM ARRAY['postgres']::text[] OR v_cmd <> '*' OR v_perm IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'manifests policy metadata drift: % / % / %', v_roles, v_cmd, v_perm;
  END IF;
  SELECT array_agg(r.rolname::text ORDER BY r.rolname), p.polcmd::text, p.polpermissive
    INTO v_roles, v_cmd, v_perm
    FROM pg_policy p JOIN pg_roles r ON r.oid = ANY(p.polroles)
   WHERE p.polrelid = 'public.task_structure_operation_members'::regclass
     AND p.polname = 'task_structure_members_owner_access'
   GROUP BY p.polcmd, p.polpermissive;
  IF v_roles IS DISTINCT FROM ARRAY['postgres']::text[] OR v_cmd <> '*' OR v_perm IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'members policy metadata drift: % / % / %', v_roles, v_cmd, v_perm;
  END IF;
  RAISE NOTICE 'PASS: policy metadata preserved (roles/cmd/permissive/owner/RLS/FORCE)';

  -- 2. Expressions must be the InitPlan form and no longer the per-row md5.
  SELECT pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)
    INTO v_qual, v_check
    FROM pg_policy p
   WHERE p.polrelid = 'public.task_structure_operation_manifests'::regclass
     AND p.polname = 'task_structure_manifests_owner_access';
  IF md5(v_qual) = v_manifest_old_md5 OR md5(v_check) = v_manifest_old_md5 THEN
    RAISE EXCEPTION 'manifests policy still has the per-row auth.uid() form';
  END IF;
  IF md5(v_qual) IS DISTINCT FROM v_manifest_new_md5 OR md5(v_check) IS DISTINCT FROM v_manifest_new_md5 THEN
    RAISE EXCEPTION 'manifests policy postimage mismatch: % / %', v_qual, v_check;
  END IF;
  SELECT pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)
    INTO v_qual, v_check
    FROM pg_policy p
   WHERE p.polrelid = 'public.task_structure_operation_members'::regclass
     AND p.polname = 'task_structure_members_owner_access';
  IF md5(v_qual) = v_member_old_md5 OR md5(v_check) = v_member_old_md5 THEN
    RAISE EXCEPTION 'members policy still has the per-row auth.uid() form';
  END IF;
  IF md5(v_qual) IS DISTINCT FROM v_member_new_md5 OR md5(v_check) IS DISTINCT FROM v_member_new_md5 THEN
    RAISE EXCEPTION 'members policy postimage mismatch: % / %', v_qual, v_check;
  END IF;
  RAISE NOTICE 'PASS: both policies use the scalar-subquery InitPlan form';

  -- 3. Old and new expressions must agree for owner, foreign owner and NULL auth.
  PERFORM set_config('request.jwt.claim.sub', v_uid::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
  IF (v_uid = auth.uid()) IS DISTINCT FROM (v_uid = (SELECT auth.uid())) THEN
    RAISE EXCEPTION 'manifests owner equivalence failed';
  END IF;
  IF (v_uid = auth.uid()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'owner row should match';
  END IF;
  IF (v_foreign = auth.uid()) IS DISTINCT FROM (v_foreign = (SELECT auth.uid())) THEN
    RAISE EXCEPTION 'manifests foreign equivalence failed';
  END IF;
  IF (v_foreign = auth.uid()) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'foreign row should not match';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{}', true);
  IF (v_uid = auth.uid()) IS DISTINCT FROM (v_uid = (SELECT auth.uid())) THEN
    RAISE EXCEPTION 'manifests null equivalence failed';
  END IF;
  IF (v_uid = auth.uid()) IS NOT NULL THEN
    RAISE EXCEPTION 'null auth should yield unknown, not true';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', v_uid::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
  CREATE TEMP TABLE task_structure_policy_probe_manifest(operation_id uuid PRIMARY KEY, owner_id uuid) ON COMMIT DROP;
  CREATE TEMP TABLE task_structure_policy_probe_member(operation_id uuid PRIMARY KEY) ON COMMIT DROP;
  INSERT INTO task_structure_policy_probe_manifest VALUES
    ('9a0e5b1c-1111-4111-8111-111111111111', v_uid),
    ('9b1e5b1c-2222-4222-8222-222222222222', v_foreign);
  INSERT INTO task_structure_policy_probe_member VALUES
    ('9a0e5b1c-1111-4111-8111-111111111111'),
    ('9b1e5b1c-2222-4222-8222-222222222222');
  SELECT
      (SELECT EXISTS (SELECT 1 FROM task_structure_policy_probe_manifest m
                       WHERE m.operation_id = mem.operation_id AND m.owner_id = auth.uid()))
        IS DISTINCT FROM
      (SELECT EXISTS (SELECT 1 FROM task_structure_policy_probe_manifest m
                       WHERE m.operation_id = mem.operation_id AND m.owner_id = (SELECT auth.uid())))
    INTO v_diff
    FROM task_structure_policy_probe_member mem
   WHERE mem.operation_id = '9a0e5b1c-1111-4111-8111-111111111111';
  IF v_diff THEN
    RAISE EXCEPTION 'members owner equivalence failed';
  END IF;
  SELECT
      (SELECT EXISTS (SELECT 1 FROM task_structure_policy_probe_manifest m
                       WHERE m.operation_id = mem.operation_id AND m.owner_id = auth.uid()))
        IS DISTINCT FROM
      (SELECT EXISTS (SELECT 1 FROM task_structure_policy_probe_manifest m
                       WHERE m.operation_id = mem.operation_id AND m.owner_id = (SELECT auth.uid())))
    INTO v_diff
    FROM task_structure_policy_probe_member mem
   WHERE mem.operation_id = '9b1e5b1c-2222-4222-8222-222222222222';
  IF v_diff THEN
    RAISE EXCEPTION 'members foreign equivalence failed';
  END IF;
  RAISE NOTICE 'PASS: owner/null/foreign semantics equivalent between old and new expressions';

  -- 4. Reapplying the same ALTER must stay idempotent.
  SELECT md5(pg_get_expr(p.polqual, p.polrelid)) INTO v_md5_one
    FROM pg_policy p WHERE p.polrelid = 'public.task_structure_operation_manifests'::regclass
     AND p.polname = 'task_structure_manifests_owner_access';
  EXECUTE 'ALTER POLICY task_structure_manifests_owner_access ON public.task_structure_operation_manifests USING (owner_id = (SELECT auth.uid())) WITH CHECK (owner_id = (SELECT auth.uid()))';
  SELECT md5(pg_get_expr(p.polqual, p.polrelid)) INTO v_md5_two
    FROM pg_policy p WHERE p.polrelid = 'public.task_structure_operation_manifests'::regclass
     AND p.polname = 'task_structure_manifests_owner_access';
  EXECUTE 'ALTER POLICY task_structure_manifests_owner_access ON public.task_structure_operation_manifests USING (owner_id = (SELECT auth.uid())) WITH CHECK (owner_id = (SELECT auth.uid()))';
  SELECT md5(pg_get_expr(p.polqual, p.polrelid)) INTO v_md5_three
    FROM pg_policy p WHERE p.polrelid = 'public.task_structure_operation_manifests'::regclass
     AND p.polname = 'task_structure_manifests_owner_access';
  IF v_md5_one IS DISTINCT FROM v_md5_two OR v_md5_two IS DISTINCT FROM v_md5_three THEN
    RAISE EXCEPTION 'manifests repeat is not idempotent';
  END IF;
  IF v_md5_three IS DISTINCT FROM v_manifest_new_md5 THEN
    RAISE EXCEPTION 'manifests repeat diverged from reviewed postimage';
  END IF;
  SELECT md5(pg_get_expr(p.polqual, p.polrelid)) INTO v_md5_one
    FROM pg_policy p WHERE p.polrelid = 'public.task_structure_operation_members'::regclass
     AND p.polname = 'task_structure_members_owner_access';
  EXECUTE 'ALTER POLICY task_structure_members_owner_access ON public.task_structure_operation_members USING (EXISTS (SELECT 1 FROM public.task_structure_operation_manifests m WHERE m.operation_id = task_structure_operation_members.operation_id AND m.owner_id = (SELECT auth.uid()))) WITH CHECK (EXISTS (SELECT 1 FROM public.task_structure_operation_manifests m WHERE m.operation_id = task_structure_operation_members.operation_id AND m.owner_id = (SELECT auth.uid())))';
  SELECT md5(pg_get_expr(p.polqual, p.polrelid)) INTO v_md5_two
    FROM pg_policy p WHERE p.polrelid = 'public.task_structure_operation_members'::regclass
     AND p.polname = 'task_structure_members_owner_access';
  EXECUTE 'ALTER POLICY task_structure_members_owner_access ON public.task_structure_operation_members USING (EXISTS (SELECT 1 FROM public.task_structure_operation_manifests m WHERE m.operation_id = task_structure_operation_members.operation_id AND m.owner_id = (SELECT auth.uid()))) WITH CHECK (EXISTS (SELECT 1 FROM public.task_structure_operation_manifests m WHERE m.operation_id = task_structure_operation_members.operation_id AND m.owner_id = (SELECT auth.uid())))';
  SELECT md5(pg_get_expr(p.polqual, p.polrelid)) INTO v_md5_three
    FROM pg_policy p WHERE p.polrelid = 'public.task_structure_operation_members'::regclass
     AND p.polname = 'task_structure_members_owner_access';
  IF v_md5_one IS DISTINCT FROM v_md5_two OR v_md5_two IS DISTINCT FROM v_md5_three THEN
    RAISE EXCEPTION 'members repeat is not idempotent';
  END IF;
  IF v_md5_three IS DISTINCT FROM v_member_new_md5 THEN
    RAISE EXCEPTION 'members repeat diverged from reviewed postimage';
  END IF;
  RAISE NOTICE 'PASS: repeat is idempotent for both policies';

  -- 5. Drift negative: the same decision must reject an unexpected expression.
  CREATE TEMP TABLE task_structure_policy_drift(owner_id uuid) ON COMMIT DROP;
  EXECUTE 'CREATE POLICY task_structure_policy_drift_pol ON task_structure_policy_drift USING (owner_id = auth.uid() OR true) WITH CHECK (owner_id = auth.uid() OR true)';
  SELECT pg_get_expr(p.polqual, p.polrelid) INTO v_expr
    FROM pg_policy p
   WHERE p.polrelid = 'pg_temp.task_structure_policy_drift'::regclass
     AND p.polname = 'task_structure_policy_drift_pol';
  IF md5(v_expr) IN (v_manifest_old_md5, v_manifest_new_md5) THEN
    RAISE EXCEPTION 'drift guard would accept an unexpected expression';
  END IF;
  RAISE NOTICE 'PASS: drift guard rejects unexpected policy expression';

  -- 6. No privilege escalation: table ACLs stay owner-only.
  SELECT c.relacl::text INTO v_acl FROM pg_class c WHERE c.oid = 'public.task_structure_operation_manifests'::regclass;
  IF v_acl LIKE '%authenticated=%' OR v_acl LIKE '%anon=%' OR v_acl LIKE '%service_role=%' THEN
    RAISE EXCEPTION 'manifests table ACL escalated: %', v_acl;
  END IF;
  SELECT c.relacl::text INTO v_acl FROM pg_class c WHERE c.oid = 'public.task_structure_operation_members'::regclass;
  IF v_acl LIKE '%authenticated=%' OR v_acl LIKE '%anon=%' OR v_acl LIKE '%service_role=%' THEN
    RAISE EXCEPTION 'members table ACL escalated: %', v_acl;
  END IF;
  IF has_table_privilege('anon', 'public.task_structure_operation_manifests', 'SELECT')
     OR has_table_privilege('authenticated', 'public.task_structure_operation_manifests', 'SELECT')
     OR has_table_privilege('anon', 'public.task_structure_operation_members', 'SELECT')
     OR has_table_privilege('authenticated', 'public.task_structure_operation_members', 'SELECT') THEN
    RAISE EXCEPTION 'read privilege leaked to anon/authenticated';
  END IF;
  RAISE NOTICE 'PASS: no table privilege escalation';
END;
$task_structure_manifest_policy_initplan_test$;

ROLLBACK;