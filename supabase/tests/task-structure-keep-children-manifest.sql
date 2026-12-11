-- Synthetic-only. Requires 070 then 110 applied to a fresh Supabase SQL sandbox.
-- Run with psql -X -v ON_ERROR_STOP=1; the whole file rolls back.
BEGIN;
SET LOCAL statement_timeout = '60s';

CREATE FUNCTION pg_temp.kc_member(
  p_task_id uuid,
  p_revision bigint,
  p_pre_parent uuid,
  p_pre_stage integer,
  p_pre_order integer,
  p_pre_rank numeric,
  p_pre_x numeric,
  p_pre_y numeric,
  p_pre_short text,
  p_pre_deleted timestamptz,
  p_pre_parking jsonb,
  p_post_parent uuid,
  p_post_stage integer,
  p_post_order integer,
  p_post_rank numeric,
  p_post_x numeric,
  p_post_y numeric,
  p_post_short text,
  p_post_deleted timestamptz,
  p_post_parking jsonb
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $function$
  SELECT jsonb_build_object(
    'task_id', p_task_id,
    'expected_pre_revision', p_revision::text,
    'parent_id', p_pre_parent,
    'stage', p_pre_stage,
    'order', p_pre_order,
    'rank', p_pre_rank,
    'x', p_pre_x,
    'y', p_pre_y,
    'short_id', p_pre_short,
    'deleted_at', p_pre_deleted,
    'parking_meta', p_pre_parking,
    'post_parent_id', p_post_parent,
    'post_stage', p_post_stage,
    'post_order', p_post_order,
    'post_rank', p_post_rank,
    'post_x', p_post_x,
    'post_y', p_post_y,
    'post_short_id', p_post_short,
    'post_deleted_at', p_post_deleted,
    'post_parking_meta', p_post_parking
  );
$function$;

CREATE FUNCTION pg_temp.kc_members_for_project(
  p_project uuid,
  p_root uuid,
  p_parent uuid,
  p_child uuid,
  p_grandchild uuid,
  p_deleted_at timestamptz
) RETURNS jsonb
LANGUAGE sql
STABLE
AS $function$
  WITH p AS (
    SELECT * FROM public.tasks WHERE id = p_parent AND project_id = p_project
  ), c AS (
    SELECT * FROM public.tasks WHERE id = p_child AND project_id = p_project
  ), gc AS (
    SELECT * FROM public.tasks WHERE id = p_grandchild AND project_id = p_project
  ), g AS (
    SELECT t.* FROM public.tasks t JOIN p ON t.id = p.parent_id AND t.project_id = p_project
  )
  SELECT jsonb_build_array(
    pg_temp.kc_member(p_parent, p.structure_revision, p.parent_id, p.stage, p."order", p.rank, p.x, p.y,
      p.short_id, p.deleted_at, p.parking_meta, p.parent_id, NULL, p."order", p.rank, p.x, p.y,
      p.short_id, p_deleted_at, NULL),
    pg_temp.kc_member(p_child, c.structure_revision, c.parent_id, c.stage, c."order", c.rank, c.x, c.y,
      c.short_id, c.deleted_at, c.parking_meta, p.parent_id, COALESCE(g.stage + 1, 1), c."order", c.rank,
      c.x, c.y, c.short_id, NULL, NULL),
    pg_temp.kc_member(p_grandchild, gc.structure_revision, gc.parent_id, gc.stage, gc."order", gc.rank,
      gc.x, gc.y, gc.short_id, gc.deleted_at, gc.parking_meta, p_child, COALESCE(g.stage + 2, 2),
      gc."order", gc.rank, gc.x, gc.y, gc.short_id, NULL, NULL)
  )
  FROM p, c, gc, g;
$function$;

DO $test$
DECLARE
  v_owner uuid := '7a2f3d19-1111-4c6b-9a31-1c2f22100001';
  v_other_owner uuid := '7a2f3d19-2222-4c6b-9a31-1c2f22100002';
  v_project uuid := '7a2f3d19-3333-4c6b-9a31-1c2f22100003';
  v_other_project uuid := '7a2f3d19-4444-4c6b-9a31-1c2f22100004';
  v_root uuid := '7a2f3d19-5555-4c6b-9a31-1c2f22100005';
  v_parent uuid := '7a2f3d19-6666-4c6b-9a31-1c2f22100006';
  v_child uuid := '7a2f3d19-7777-4c6b-9a31-1c2f22100007';
  v_grandchild uuid := '7a2f3d19-8888-4c6b-9a31-1c2f22100008';
  v_other_task uuid := '7a2f3d19-9999-4c6b-9a31-1c2f22100009';
  v_operation uuid := '7a2f3d19-aaaa-4c6b-9a31-1c2f2210000a';
  v_restore_operation uuid := '7a2f3d19-bbbb-4c6b-9a31-1c2f2210000b';
  v_missing_operation uuid := '7a2f3d19-cccc-4c6b-9a31-1c2f2210000c';
  v_stale_operation uuid := '7a2f3d19-dddd-4c6b-9a31-1c2f2210000d';
  v_foreign_operation uuid := '7a2f3d19-eeee-4c6b-9a31-1c2f2210000e';
  v_drift_operation uuid := '7a2f3d19-ffff-4c6b-9a31-1c2f2210000f';
  v_external_operation uuid := '7a2f3d19-1212-4c6b-9a31-1c2f22100010';
  v_parent_deleted_operation uuid := '7a2f3d19-1313-4c6b-9a31-1c2f22100011';
  v_cycle_a uuid := '7a2f3d19-1515-4c6b-9a31-1c2f22100013';
  v_cycle_b uuid := '7a2f3d19-1616-4c6b-9a31-1c2f22100014';
  v_cycle_child uuid := '7a2f3d19-1717-4c6b-9a31-1c2f22100015';
  v_depth_root uuid := '7a2f3d19-1818-4c6b-9a31-1c2f22100016';
  v_ext_project uuid := '7a2f3d19-1919-4c6b-9a31-1c2f22100017';
  v_ext_root uuid := '7a2f3d19-1a1a-4c6b-9a31-1c2f22100018';
  v_ext_parent uuid := '7a2f3d19-1b1b-4c6b-9a31-1c2f22100019';
  v_ext_child uuid := '7a2f3d19-1c1c-4c6b-9a31-1c2f22100020';
  v_ext_grandchild uuid := '7a2f3d19-1d1d-4c6b-9a31-1c2f22100021';
  v_pdel_project uuid := '7a2f3d19-1e1e-4c6b-9a31-1c2f22100022';
  v_pdel_root uuid := '7a2f3d19-1f1f-4c6b-9a31-1c2f22100023';
  v_pdel_parent uuid := '7a2f3d19-2020-4c6b-9a31-1c2f22100024';
  v_pdel_child uuid := '7a2f3d19-2121-4c6b-9a31-1c2f22100025';
  v_pdel_grandchild uuid := '7a2f3d19-2222-4c6b-9a31-1c2f22100026';
  v_depth_tail uuid := v_depth_root;
  v_deleted_at timestamptz := now();
  v_revision_before bigint;
  v_structure_before jsonb;
  v_original_stage integer;
  v_result jsonb;
  v_manifest_digest text;
  v_members jsonb;
  v_read jsonb;
  v_next uuid;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner), (v_other_owner);
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);

  INSERT INTO public.projects(id, owner_id, title)
  VALUES (v_project, v_owner, 'keep-children manifest synthetic'),
         (v_other_project, v_other_owner, 'foreign project');

  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta)
  VALUES
    (v_root, v_project, NULL, 'root', 'root body', 1, 1, 10000, 0, 0, 'R', NULL),
    (v_parent, v_project, v_root, 'parent', 'parent body', 2, 1, 10000, 10, 10, 'P', '{"lane":1}'::jsonb),
    (v_child, v_project, v_parent, 'child', 'child body', 3, 1, 20000, 20, 20, 'C', NULL),
    (v_grandchild, v_project, v_child, 'grandchild', 'grandchild body', 4, 1, 30000, 30, 30, 'G', NULL),
    (v_other_task, v_other_project, NULL, 'foreign', 'foreign body', 1, 1, 10000, 0, 0, 'F', NULL);

  SELECT structure_revision INTO v_revision_before FROM public.tasks WHERE id = v_parent;

  v_members := pg_temp.kc_members_for_project(v_project, v_root, v_parent, v_child, v_grandchild, v_deleted_at);

  BEGIN
    PERFORM public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
      'operation_id', v_missing_operation, 'project_id', v_project, 'deleted_task_id', v_parent,
      'members', jsonb_build_array(jsonb_array_element(v_members, 0))
    ));
    RAISE EXCEPTION 'missing direct child was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF position('member-set-incomplete' IN SQLERRM) = 0 AND position('direct child set mismatch' IN SQLERRM) = 0 THEN RAISE; END IF;
    RAISE NOTICE 'PASS: missing direct child rejected: %', SQLERRM;
  END;

  BEGIN
    PERFORM public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
      'operation_id', v_stale_operation, 'project_id', v_project, 'deleted_task_id', v_parent,
      'members', jsonb_set(v_members, '{0,expected_pre_revision}', to_jsonb((v_revision_before + 9)::text))
    ));
    RAISE EXCEPTION 'stale revision was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF position('declared preimage mismatch' IN SQLERRM) = 0 THEN RAISE; END IF;
    RAISE NOTICE 'PASS: stale revision rejected: %', SQLERRM;
  END;

  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_operation, 'project_id', v_project, 'deleted_task_id', v_parent, 'members', v_members
  ));
  IF v_result->>'status' <> 'applied' OR (v_result->>'member_count')::int <> 3 THEN
    RAISE EXCEPTION 'forward failed: %', v_result;
  END IF;
  v_manifest_digest := v_result->>'manifest_digest';
  IF (SELECT stage FROM public.tasks WHERE id = v_parent) IS NOT NULL
    OR (SELECT parking_meta FROM public.tasks WHERE id = v_parent) IS NOT NULL
    OR (SELECT deleted_at FROM public.tasks WHERE id = v_parent) IS NULL THEN
    RAISE EXCEPTION 'deleted parent postimage mismatch';
  END IF;
  IF (SELECT parent_id FROM public.tasks WHERE id = v_child) <> v_root
    OR (SELECT stage FROM public.tasks WHERE id = v_child) <> 2 THEN
    RAISE EXCEPTION 'promoted child postimage mismatch';
  END IF;
  IF (SELECT parent_id FROM public.tasks WHERE id = v_grandchild) <> v_child
    OR (SELECT stage FROM public.tasks WHERE id = v_grandchild) <> 3 THEN
    RAISE EXCEPTION 'layout descendant postimage mismatch';
  END IF;
  IF (SELECT content FROM public.tasks WHERE id = v_child) <> 'child body'
    OR (SELECT title FROM public.tasks WHERE id = v_child) <> 'child' THEN
    RAISE EXCEPTION 'content changed during structural forward';
  END IF;
  RAISE NOTICE 'PASS: forward applied exact parent/child/layout postimage';
  v_result := public.sync_get_task_structure_operation_for_task_v1(jsonb_build_object(
    'project_id', v_project, 'deleted_task_id', v_parent
  ));
  IF v_result->>'status' <> 'ok'
    OR v_result->>'operation_id' <> v_operation::text
    OR v_result->>'deleted_task_id' <> v_parent::text
    OR (v_result->>'member_count')::int <> 3 THEN
    RAISE EXCEPTION 'task-scoped manifest lookup mismatch: %', v_result;
  END IF;
  v_result := public.sync_get_task_structure_operation_for_task_v1(jsonb_build_object(
    'project_id', v_project, 'deleted_task_id', v_child
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'manifest_not_found' THEN
    RAISE EXCEPTION 'non-deleted member was exposed as a recovery root: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: task-scoped manifest lookup returns only the exact deleted root';

  IF (SELECT count(*) FROM public.sync_operation_log
      WHERE operation_id = v_operation
        AND user_id = v_owner
        AND entity_type = 'task-structure-keep-children'
        AND entity_id = v_project
        AND status = 'applied'
        AND (result_payload->>'manifest_digest') = v_manifest_digest) <> 1 THEN
    RAISE EXCEPTION 'forward operation settlement missing';
  END IF;
  IF EXISTS (SELECT 1 FROM public.task_tombstones WHERE task_id = v_parent) THEN
    RAISE EXCEPTION 'restorable soft delete must not write a task tombstone';
  END IF;
  RAISE NOTICE 'PASS: forward operation settled without irreversible tombstones';

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.prevent_soft_deleted_row_resurrection()'::REGPROCEDURE
      AND p.prosecdef = false
      AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']::TEXT[]
      AND p.prosrc LIKE '%current_user%'
      AND p.prosrc LIKE '%task_structure_operation_manifests%'
      AND p.prosrc LIKE '%nanoflow.connection_structure_restore_ids%'
      AND p.prosrc LIKE '%string_to_array%'
  ) THEN
    RAISE EXCEPTION 'resurrection guard source binding drift';
  END IF;
  -- Tasks intentionally support trash restore through the reviewed sync path; the
  -- resurrection guard exception below is scoped to connections only.
  RAISE NOTICE 'PASS: resurrection guard source bound; task trash restore stays allowed';

  v_read := public.sync_read_task_structure_members_v1(jsonb_build_object(
    'project_id', v_project,
    'task_ids', jsonb_build_array(v_parent, v_child, v_grandchild)
  ));
  IF v_read->>'status' <> 'ok'
    OR (SELECT count(*) FROM jsonb_array_elements(v_read->'members')) <> 3
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_read->'members') m
      WHERE jsonb_typeof(m->'structure_revision') <> 'string'
    ) THEN
    RAISE EXCEPTION 'Structure member readback failed: %', v_read;
  END IF;
  v_read := public.sync_get_task_structure_operation_v1(jsonb_build_object('operation_id', v_operation));
  IF v_read->>'status' <> 'ok' OR v_read->>'manifest_status' <> 'applied'
    OR v_read->>'manifest_digest' <> v_manifest_digest
    OR (SELECT count(*) FROM jsonb_array_elements(v_read->'members')) <> 3 THEN
    RAISE EXCEPTION 'Operation readback failed: %', v_read;
  END IF;
  IF has_function_privilege('anon', 'public.sync_read_task_structure_members_v1(jsonb)', 'EXECUTE')
    OR has_function_privilege('service_role', 'public.sync_read_task_structure_members_v1(jsonb)', 'EXECUTE')
    OR has_function_privilege('anon', 'public.sync_get_task_structure_operation_v1(jsonb)', 'EXECUTE')
    OR has_function_privilege('service_role', 'public.sync_get_task_structure_operation_v1(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'private structural readback was exposed';
  END IF;
  RAISE NOTICE 'PASS: exact structural readback';

  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_operation, 'project_id', v_project, 'deleted_task_id', v_parent, 'members', v_members
  ));
  IF v_result->>'status' <> 'idempotent-replay' OR (v_result->>'member_count')::int <> 3 THEN
    RAISE EXCEPTION 'idempotent replay failed: %', v_result;
  END IF;
  IF (SELECT count(*) FROM public.sync_operation_log WHERE operation_id = v_operation) <> 1 THEN
    RAISE EXCEPTION 'idempotent replay duplicated operation settlement';
  END IF;
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_operation, 'project_id', v_project, 'deleted_task_id', v_parent,
    'members', jsonb_set(v_members, '{1,post_order}', '99'::jsonb)
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'operation_payload_mismatch' THEN
    RAISE EXCEPTION 'changed payload was accepted: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: same operation changed payload rejected';

  UPDATE public.tasks SET content = 'later edited child body' WHERE id = v_child;

  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_operation, 'restore_operation_id', v_restore_operation,
    'manifest_digest', v_manifest_digest
  ));
  IF v_result->>'status' <> 'applied' OR (v_result->>'restored_count')::int <> 3 THEN
    RAISE EXCEPTION 'restore failed: %', v_result;
  END IF;
  IF (SELECT parent_id FROM public.tasks WHERE id = v_parent) <> v_root
    OR (SELECT stage FROM public.tasks WHERE id = v_parent) <> 2
    OR (SELECT parking_meta FROM public.tasks WHERE id = v_parent) <> '{"lane":1}'::jsonb
    OR (SELECT deleted_at FROM public.tasks WHERE id = v_parent) IS NOT NULL THEN
    RAISE EXCEPTION 'parent restore mismatch';
  END IF;
  IF (SELECT parent_id FROM public.tasks WHERE id = v_child) <> v_parent
    OR (SELECT stage FROM public.tasks WHERE id = v_child) <> 3 THEN
    RAISE EXCEPTION 'child restore mismatch';
  END IF;
  IF (SELECT stage FROM public.tasks WHERE id = v_grandchild) <> 4 THEN
    RAISE EXCEPTION 'descendant restore mismatch';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.task_structure_operation_members m
    JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_project
    WHERE m.operation_id = v_operation AND t.structure_revision <> m.post_structure_revision + 1
  ) THEN
    RAISE EXCEPTION 'restore revision transition mismatch';
  END IF;
  IF (SELECT content FROM public.tasks WHERE id = v_child) <> 'later edited child body' THEN
    RAISE EXCEPTION 'later content was not preserved by restore';
  END IF;
  RAISE NOTICE 'PASS: restore exact revisions and later content preserved';

  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_operation, 'restore_operation_id', gen_random_uuid(),
    'manifest_digest', v_manifest_digest
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'operation_already_restored' THEN
    RAISE EXCEPTION 'second restore not rejected: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: second restore rejected';

  PERFORM set_config('request.jwt.claim.sub', v_other_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other_owner, 'role', 'authenticated')::text, true);
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_operation, 'restore_operation_id', v_foreign_operation,
    'manifest_digest', v_manifest_digest
  ));
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'manifest_not_owned' THEN
    RAISE EXCEPTION 'foreign owner restore not rejected: %', v_result;
  END IF;
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  RAISE NOTICE 'PASS: foreign owner denied';

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.task_structure_operation_manifests'::regclass
      AND c.relrowsecurity AND c.relforcerowsecurity
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.task_structure_operation_members'::regclass
      AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'manifest tables are not FORCE RLS';
  END IF;
  IF has_table_privilege('authenticated', 'public.task_structure_operation_manifests', 'SELECT')
    OR has_table_privilege('authenticated', 'public.task_structure_operation_manifests', 'INSERT')
    OR has_table_privilege('authenticated', 'public.task_structure_operation_members', 'SELECT')
    OR has_table_privilege('authenticated', 'public.task_structure_operation_members', 'INSERT') THEN
    RAISE EXCEPTION 'authenticated direct table privilege was granted';
  END IF;
  RAISE NOTICE 'PASS: FORCE RLS and direct table denial';

  v_members := pg_temp.kc_members_for_project(v_project, v_root, v_parent, v_child, v_grandchild, v_deleted_at);
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_drift_operation, 'project_id', v_project, 'deleted_task_id', v_parent, 'members', v_members
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'drift forward failed: %', v_result; END IF;
  SELECT stage INTO v_original_stage FROM public.tasks WHERE id = v_grandchild;
  UPDATE public.tasks SET stage = stage + 7 WHERE id = v_grandchild;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'parent_id', parent_id, 'stage', stage, 'order', "order", 'rank', rank,
    'x', x, 'y', y, 'short_id', short_id, 'deleted_at', deleted_at,
    'parking_meta', parking_meta, 'structure_revision', structure_revision
  ) ORDER BY id), '[]'::jsonb)
  INTO v_structure_before
  FROM public.tasks
  WHERE id IN (SELECT task_id FROM public.task_structure_operation_members WHERE operation_id = v_drift_operation);
  INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, fields, field_versions, tombstone)
  VALUES (v_owner, 'task', v_grandchild, '{}'::jsonb, '{}'::jsonb,
    jsonb_build_object('physicalMs', 1, 'logical', 0, 'deviceId', 'synthetic', 'operationId', v_drift_operation));
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_drift_operation, 'restore_operation_id', gen_random_uuid(),
    'manifest_digest', v_result->>'manifest_digest'
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'member_revision_or_postimage_mismatch' THEN
    RAISE EXCEPTION 'postimage drift restore not rejected: %', v_result;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_grandchild
      AND tombstone->>'operationId' = v_drift_operation::text
  ) THEN
    RAISE EXCEPTION 'failed restore changed projection tombstone';
  END IF;
  IF (SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'parent_id', parent_id, 'stage', stage, 'order', "order", 'rank', rank,
    'x', x, 'y', y, 'short_id', short_id, 'deleted_at', deleted_at,
    'parking_meta', parking_meta, 'structure_revision', structure_revision
  ) ORDER BY id), '[]'::jsonb)
  FROM public.tasks
  WHERE id IN (SELECT task_id FROM public.task_structure_operation_members WHERE operation_id = v_drift_operation)) IS DISTINCT FROM v_structure_before THEN
    RAISE EXCEPTION 'rejected restore wrote rows';
  END IF;
  UPDATE public.tasks SET stage = v_original_stage WHERE id = v_grandchild;
  RAISE NOTICE 'PASS: postimage drift rejected with zero writes and fixture restored';

  INSERT INTO public.projects(id, owner_id, title) VALUES (v_ext_project, v_owner, 'external child project');
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta)
  VALUES
    (v_ext_root, v_ext_project, NULL, 'ext root', 'root body', 1, 1, 10000, 0, 0, 'ER', NULL),
    (v_ext_parent, v_ext_project, v_ext_root, 'ext parent', 'parent body', 2, 1, 10000, 10, 10, 'EP', '{"lane":1}'::jsonb),
    (v_ext_child, v_ext_project, v_ext_parent, 'ext child', 'child body', 3, 1, 20000, 20, 20, 'EC', NULL),
    (v_ext_grandchild, v_ext_project, v_ext_child, 'ext grandchild', 'grandchild body', 4, 1, 30000, 30, 30, 'EG', NULL);
  v_members := pg_temp.kc_members_for_project(v_ext_project, v_ext_root, v_ext_parent, v_ext_child, v_ext_grandchild, v_deleted_at);
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_external_operation, 'project_id', v_ext_project, 'deleted_task_id', v_ext_parent, 'members', v_members
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'external fixture forward failed: %', v_result; END IF;
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id)
  VALUES (gen_random_uuid(), v_ext_project, v_ext_parent, 'late child', 'late child body', 3, 2, 25000, 25, 25, 'LC');
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_external_operation, 'restore_operation_id', gen_random_uuid(),
    'manifest_digest', v_result->>'manifest_digest'
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'external_child_added_under_deleted_parent' THEN
    RAISE EXCEPTION 'external child restore not rejected: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: external child blocks restore';

  INSERT INTO public.projects(id, owner_id, title) VALUES (v_pdel_project, v_owner, 'deleted ancestor project');
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta)
  VALUES
    (v_pdel_root, v_pdel_project, NULL, 'pdel root', 'root body', 1, 1, 10000, 0, 0, 'PR', NULL),
    (v_pdel_parent, v_pdel_project, v_pdel_root, 'pdel parent', 'parent body', 2, 1, 10000, 10, 10, 'PP', '{"lane":1}'::jsonb),
    (v_pdel_child, v_pdel_project, v_pdel_parent, 'pdel child', 'child body', 3, 1, 20000, 20, 20, 'PC', NULL),
    (v_pdel_grandchild, v_pdel_project, v_pdel_child, 'pdel grandchild', 'grandchild body', 4, 1, 30000, 30, 30, 'PG', NULL);
  v_members := pg_temp.kc_members_for_project(v_pdel_project, v_pdel_root, v_pdel_parent, v_pdel_child, v_pdel_grandchild, v_deleted_at);
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_parent_deleted_operation, 'project_id', v_pdel_project, 'deleted_task_id', v_pdel_parent, 'members', v_members
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'parent-deleted fixture forward failed: %', v_result; END IF;
  UPDATE public.tasks SET deleted_at = now() WHERE id = v_pdel_root;
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_parent_deleted_operation, 'restore_operation_id', gen_random_uuid(),
    'manifest_digest', v_result->>'manifest_digest'
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'parent_not_restorable' THEN
    RAISE EXCEPTION 'deleted ancestor restore not rejected: %', v_result;
  END IF;
  UPDATE public.tasks SET deleted_at = NULL WHERE id = v_pdel_root;
  RAISE NOTICE 'PASS: deleted ancestor blocks restore';

  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id)
  VALUES
    (v_cycle_a, v_project, v_cycle_b, 'cycle a', 'a', 2, 1, 10000, 0, 0, 'CA'),
    (v_cycle_b, v_project, v_cycle_a, 'cycle b', 'b', 1, 1, 10000, 0, 0, 'CB'),
    (v_cycle_child, v_project, v_cycle_a, 'cycle child', 'c', 3, 1, 20000, 0, 0, 'CC');
  BEGIN
    PERFORM public.task_structure_assert_valid_tree(v_project);
    RAISE EXCEPTION 'cycle tree was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF position('cycle/orphan' IN SQLERRM) = 0 THEN RAISE; END IF;
    RAISE NOTICE 'PASS: ancestor cycle rejected';
  END;
  DELETE FROM public.tasks WHERE id IN (v_cycle_child, v_cycle_a, v_cycle_b);

  -- The composite parent FK normally makes orphans unreachable; simulate a
  -- corrupted legacy row to prove the tree guard still fails closed.
  PERFORM pg_catalog.set_config('session_replication_role', 'replica', true);
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id)
  VALUES (gen_random_uuid(), v_project, gen_random_uuid(), 'orphan', 'o', 2, 1, 10000, 0, 0, 'OR');
  PERFORM pg_catalog.set_config('session_replication_role', 'origin', true);
  BEGIN
    PERFORM public.task_structure_assert_valid_tree(v_project);
    RAISE EXCEPTION 'orphan tree was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF position('cycle/orphan' IN SQLERRM) = 0 THEN RAISE; END IF;
    RAISE NOTICE 'PASS: orphan rejected';
  END;
  DELETE FROM public.tasks
   WHERE project_id = v_project AND title = 'orphan' AND id <> v_depth_root;

  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id)
  VALUES (v_depth_root, v_project, NULL, 'depth 0', 'd', 1, 1, 10000, 0, 0, 'D0');
  FOR i IN 1..99 LOOP
    v_next := gen_random_uuid();
    INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id)
    VALUES (v_next, v_project, v_depth_tail, 'depth ' || i, 'd', i + 1, 1, 10000, 0, 0, 'D' || i);
    v_depth_tail := v_next;
  END LOOP;
  PERFORM public.task_structure_assert_valid_tree(v_project);
  RAISE NOTICE 'PASS: depth 100 accepted';
  v_next := gen_random_uuid();
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id)
  VALUES (v_next, v_project, v_depth_tail, 'depth 100', 'd', 101, 1, 10000, 0, 0, 'D100');
  BEGIN
    PERFORM public.task_structure_assert_valid_tree(v_project);
    RAISE EXCEPTION 'over-depth tree was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF position('max depth 100' IN SQLERRM) = 0 AND position('cycle/orphan' IN SQLERRM) = 0 THEN RAISE; END IF;
    RAISE NOTICE 'PASS: depth 101 rejected';
  END;
  DELETE FROM public.tasks WHERE id = v_next;
END;
$test$;

-- A-B-A convergence: forward, exact restore, forward again with a new operation,
-- then exact restore again. The second forward must read the restored preimage,
-- not reuse the first operation's revisions or manifest.
DO $aba$
DECLARE
  v_owner uuid := '7a2f3d19-3333-4c6b-9a31-7aba00000001';
  v_project uuid := '7a2f3d19-3333-4c6b-9a31-7aba00000002';
  v_root uuid := '7a2f3d19-3333-4c6b-9a31-7aba00000003';
  v_parent uuid := '7a2f3d19-3333-4c6b-9a31-7aba00000004';
  v_child uuid := '7a2f3d19-3333-4c6b-9a31-7aba00000005';
  v_grandchild uuid := '7a2f3d19-3333-4c6b-9a31-7aba00000006';
  v_op1 uuid := '7a2f3d19-3333-4c6b-9a31-7aba00000007';
  v_op2 uuid := '7a2f3d19-3333-4c6b-9a31-7aba00000008';
  v_members jsonb;
  v_result jsonb;
  v_digest text;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner);
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  INSERT INTO public.projects(id, owner_id, title) VALUES (v_project, v_owner, 'ABA convergence');
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta)
  VALUES
    (v_root, v_project, NULL, 'root', 'root body', 1, 1, 10000, 0, 0, 'AR', NULL),
    (v_parent, v_project, v_root, 'parent', 'parent body', 2, 1, 10000, 10, 10, 'AP', '{"lane":7}'::jsonb),
    (v_child, v_project, v_parent, 'child', 'child body', 3, 1, 20000, 20, 20, 'AC', NULL),
    (v_grandchild, v_project, v_child, 'grandchild', 'grandchild body', 4, 1, 30000, 30, 30, 'AG', NULL);

  v_members := pg_temp.kc_members_for_project(v_project, v_root, v_parent, v_child, v_grandchild, now());
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_op1, 'project_id', v_project, 'deleted_task_id', v_parent, 'members', v_members
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'ABA first forward failed: %', v_result; END IF;
  v_digest := v_result->>'manifest_digest';
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_op1, 'restore_operation_id', gen_random_uuid(), 'manifest_digest', v_digest
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'ABA first restore failed: %', v_result; END IF;

  v_members := pg_temp.kc_members_for_project(v_project, v_root, v_parent, v_child, v_grandchild, now());
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_op2, 'project_id', v_project, 'deleted_task_id', v_parent, 'members', v_members
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'ABA second forward failed: %', v_result; END IF;
  v_digest := v_result->>'manifest_digest';
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_op2, 'restore_operation_id', gen_random_uuid(), 'manifest_digest', v_digest
  ));
  IF v_result->>'status' <> 'applied' THEN
    RAISE EXCEPTION 'ABA second restore failed: % diag=% mismatch=%', v_result,
      (SELECT jsonb_agg(jsonb_build_object(
         'task_id', m.task_id, 'cur_rev', t.structure_revision, 'post_rev', m.post_structure_revision,
         'cur_parent', t.parent_id, 'post_parent', m.post_parent_id,
         'cur_stage', t.stage, 'post_stage', m.post_stage,
         'cur_order', t."order", 'post_order', m.post_order,
         'cur_rank', t.rank, 'post_rank', m.post_rank,
         'cur_x', t.x, 'post_x', m.post_x, 'cur_y', t.y, 'post_y', m.post_y,
         'cur_short', t.short_id, 'post_short', m.post_short_id,
         'cur_deleted', t.deleted_at, 'post_deleted', m.post_deleted_at,
         'cur_parking', t.parking_meta, 'post_parking', m.post_parking_meta
       ) ORDER BY m.task_id)
       FROM public.task_structure_operation_members m
       JOIN public.tasks t ON t.id = m.task_id
       WHERE m.operation_id = v_op2),
      (SELECT count(*) FROM public.task_structure_operation_members m
       JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_project
       WHERE m.operation_id = v_op2 AND (
         t.structure_revision <> m.post_structure_revision
         OR t.parent_id IS DISTINCT FROM m.post_parent_id
         OR t.stage IS DISTINCT FROM m.post_stage
         OR t."order" IS DISTINCT FROM m.post_order
         OR t.rank IS DISTINCT FROM m.post_rank
         OR t.x IS DISTINCT FROM m.post_x
         OR t.y IS DISTINCT FROM m.post_y
         OR t.short_id IS DISTINCT FROM m.post_short_id
         OR t.deleted_at IS DISTINCT FROM m.post_deleted_at
         OR t.parking_meta IS DISTINCT FROM m.post_parking_meta));
  END IF;
  IF (SELECT parent_id FROM public.tasks WHERE id = v_child) <> v_parent
    OR (SELECT deleted_at FROM public.tasks WHERE id = v_parent) IS NOT NULL
    OR (SELECT parking_meta FROM public.tasks WHERE id = v_parent) <> '{"lane":7}'::jsonb THEN
    RAISE EXCEPTION 'ABA final structure mismatch';
  END IF;
  RAISE NOTICE 'PASS: ABA forward/restore/forward/restore converges';
END;
$aba$;

DO $test$
DECLARE
  v_before integer;
  v_after integer;
BEGIN
  SELECT count(*) INTO v_before FROM public.task_structure_operation_manifests;
  PERFORM public.sync_delete_tasks(jsonb_build_object(
    'operation_id', gen_random_uuid(), 'project_id', gen_random_uuid(), 'task_ids', '[]'::jsonb
  ));
  SELECT count(*) INTO v_after FROM public.task_structure_operation_manifests;
  IF v_after <> v_before THEN RAISE EXCEPTION 'legacy RPC fabricated manifest'; END IF;
  RAISE NOTICE 'PASS: legacy RPC creates no trusted manifest';
END;
$test$;

-- A transferred or retired project must not expose its structural manifest or
-- allow an old owner to replay/restore through a previously valid operation.
-- This stays in the first transaction so the pg_temp fixture helpers defined at
-- the top remain available; the final ROLLBACK still isolates all fixtures.
DO $project_scope$
DECLARE
  v_owner uuid := '7a2f3d19-3333-4c6b-9a31-1c2f22100003';
  v_new_owner uuid := '7a2f3d19-4444-4c6b-9a31-1c2f22100004';
  v_project uuid := '7a2f3d19-ccc1-4c6b-9a31-1c2f22100001';
  v_root uuid := '7a2f3d19-ccc1-4c6b-9a31-1c2f22100002';
  v_parent uuid := '7a2f3d19-ccc1-4c6b-9a31-1c2f22100003';
  v_child uuid := '7a2f3d19-ccc1-4c6b-9a31-1c2f22100004';
  v_grandchild uuid := '7a2f3d19-ccc1-4c6b-9a31-1c2f22100005';
  v_operation uuid := '7a2f3d19-ccc1-4c6b-9a31-1c2f22100006';
  v_restore_operation uuid := '7a2f3d19-ccc1-4c6b-9a31-1c2f22100007';
  v_deleted_at timestamptz := '2026-12-07T11:00:00Z';
  v_members jsonb;
  v_apply_payload jsonb;
  v_result jsonb;
  v_manifest_digest text;
  v_tasks_before jsonb;
  v_tasks_after jsonb;
  v_manifest_before jsonb;
  v_manifest_after jsonb;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner), (v_new_owner);
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  INSERT INTO public.projects(id, owner_id, title) VALUES (v_project, v_owner, 'project scope fixture');
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta) VALUES
    (v_root, v_project, NULL, 'root', 'root', 1, 1, 10000, 0, 0, 'R', NULL),
    (v_parent, v_project, v_root, 'parent', 'parent', 2, 1, 10000, 10, 10, 'P', NULL),
    (v_child, v_project, v_parent, 'child', 'child', 3, 1, 20000, 20, 20, 'C', NULL),
    (v_grandchild, v_project, v_child, 'grandchild', 'grandchild', 4, 1, 30000, 30, 30, 'G', NULL);
  v_members := pg_temp.kc_members_for_project(v_project, v_root, v_parent, v_child, v_grandchild, v_deleted_at);
  v_apply_payload := jsonb_build_object(
    'operation_id', v_operation, 'project_id', v_project, 'deleted_task_id', v_parent, 'members', v_members
  );
  v_result := public.sync_apply_task_structure_keep_children_v1(v_apply_payload);
  IF v_result->>'status' <> 'applied' THEN
    RAISE EXCEPTION 'project scope fixture forward failed: %', v_result;
  END IF;
  v_manifest_digest := v_result->>'manifest_digest';

  BEGIN
    UPDATE public.projects SET owner_id = v_new_owner WHERE id = v_project;
    RAISE EXCEPTION 'claimed project owner transfer must be rejected';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'task_structure_owner_transfer_pending' THEN RAISE; END IF;
  END;
  IF NOT EXISTS (SELECT 1 FROM public.projects WHERE id = v_project AND owner_id = v_owner) THEN
    RAISE EXCEPTION 'owner transfer denial changed the project owner';
  END IF;
  PERFORM set_config('request.jwt.claim.sub', v_new_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_new_owner, 'role', 'authenticated')::text, true);
  SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) INTO v_tasks_before FROM public.tasks t WHERE t.project_id = v_project;
  SELECT to_jsonb(m) INTO v_manifest_before FROM public.task_structure_operation_manifests m WHERE m.operation_id = v_operation;

  v_result := public.sync_apply_task_structure_keep_children_v1(v_apply_payload);
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'project_not_owned_or_deleted' THEN
    RAISE EXCEPTION 'non-owner replay was not denied: %', v_result;
  END IF;
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_operation, 'restore_operation_id', v_restore_operation,
    'manifest_digest', v_manifest_digest
  ));
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'manifest_not_owned' THEN
    RAISE EXCEPTION 'non-owner restore was not denied: %', v_result;
  END IF;
  v_result := public.sync_read_task_structure_members_v1(jsonb_build_object(
    'project_id', v_project, 'task_ids', jsonb_build_array(v_parent)
  ));
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'project_not_owned_or_deleted' THEN
    RAISE EXCEPTION 'non-owner read was not denied: %', v_result;
  END IF;
  v_result := public.sync_get_task_structure_operation_v1(jsonb_build_object('operation_id', v_operation));
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'manifest_not_owned' THEN
    RAISE EXCEPTION 'non-owner manifest read was not denied: %', v_result;
  END IF;
  v_result := public.sync_get_task_structure_operation_for_task_v1(jsonb_build_object(
    'project_id', v_project, 'deleted_task_id', v_parent
  ));
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'project_not_owned_or_deleted' THEN
    RAISE EXCEPTION 'non-owner task lookup was not denied: %', v_result;
  END IF;

  SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) INTO v_tasks_after FROM public.tasks t WHERE t.project_id = v_project;
  SELECT to_jsonb(m) INTO v_manifest_after FROM public.task_structure_operation_manifests m WHERE m.operation_id = v_operation;
  IF v_tasks_after IS DISTINCT FROM v_tasks_before OR v_manifest_after IS DISTINCT FROM v_manifest_before THEN
    RAISE EXCEPTION 'owner-transfer denial wrote task or manifest state';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  UPDATE public.projects SET deleted_at = now() WHERE id = v_project;
  SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) INTO v_tasks_before FROM public.tasks t WHERE t.project_id = v_project;
  SELECT to_jsonb(m) INTO v_manifest_before FROM public.task_structure_operation_manifests m WHERE m.operation_id = v_operation;

  v_result := public.sync_apply_task_structure_keep_children_v1(v_apply_payload);
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'project_not_owned_or_deleted' THEN
    RAISE EXCEPTION 'deleted-project replay was not denied: %', v_result;
  END IF;
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_operation, 'restore_operation_id', v_restore_operation,
    'manifest_digest', v_manifest_digest
  ));
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'project_not_owned_or_deleted' THEN
    RAISE EXCEPTION 'deleted-project restore was not denied: %', v_result;
  END IF;
  v_result := public.sync_read_task_structure_members_v1(jsonb_build_object(
    'project_id', v_project, 'task_ids', jsonb_build_array(v_parent)
  ));
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'project_not_owned_or_deleted' THEN
    RAISE EXCEPTION 'deleted-project read was not denied: %', v_result;
  END IF;
  v_result := public.sync_get_task_structure_operation_v1(jsonb_build_object('operation_id', v_operation));
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'project_not_owned_or_deleted' THEN
    RAISE EXCEPTION 'deleted-project manifest read was not denied: %', v_result;
  END IF;
  v_result := public.sync_get_task_structure_operation_for_task_v1(jsonb_build_object(
    'project_id', v_project, 'deleted_task_id', v_parent
  ));
  IF v_result->>'status' <> 'unauthorized' OR v_result->>'reason' <> 'project_not_owned_or_deleted' THEN
    RAISE EXCEPTION 'deleted-project task lookup was not denied: %', v_result;
  END IF;

  SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) INTO v_tasks_after FROM public.tasks t WHERE t.project_id = v_project;
  SELECT to_jsonb(m) INTO v_manifest_after FROM public.task_structure_operation_manifests m WHERE m.operation_id = v_operation;
  IF v_tasks_after IS DISTINCT FROM v_tasks_before OR v_manifest_after IS DISTINCT FROM v_manifest_before THEN
    RAISE EXCEPTION 'deleted-project denial wrote task or manifest state';
  END IF;
  RAISE NOTICE 'PASS: project ownership/active state fences replay restore read and lookup';
END;
$project_scope$;
ROLLBACK;

-- Connection parity, leaf operations, digest fencing and drift refusal.
BEGIN;
SET LOCAL statement_timeout = '60s';
CREATE FUNCTION pg_temp.kc_member(
  p_task_id uuid, p_revision bigint, p_pre_parent uuid, p_pre_stage integer,
  p_pre_order integer, p_pre_rank numeric, p_pre_x numeric, p_pre_y numeric,
  p_pre_short text, p_pre_deleted timestamptz, p_pre_parking jsonb,
  p_post_parent uuid, p_post_stage integer, p_post_order integer, p_post_rank numeric,
  p_post_x numeric, p_post_y numeric, p_post_short text, p_post_deleted timestamptz,
  p_post_parking jsonb
) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $function$
  SELECT jsonb_build_object(
    'task_id', p_task_id, 'expected_pre_revision', p_revision::text,
    'parent_id', p_pre_parent, 'stage', p_pre_stage, 'order', p_pre_order,
    'rank', p_pre_rank, 'x', p_pre_x, 'y', p_pre_y, 'short_id', p_pre_short,
    'deleted_at', p_pre_deleted, 'parking_meta', p_pre_parking,
    'post_parent_id', p_post_parent, 'post_stage', p_post_stage, 'post_order', p_post_order,
    'post_rank', p_post_rank, 'post_x', p_post_x, 'post_y', p_post_y,
    'post_short_id', p_post_short, 'post_deleted_at', p_post_deleted,
    'post_parking_meta', p_post_parking
  );
$function$;
DO $connection_parity$
DECLARE
  v_owner uuid := '6b6b6b6b-0000-4000-8000-000000000001';
  v_project uuid := '6b6b6b6b-0000-4000-8000-000000000002';
  v_root uuid := '6b6b6b6b-0000-4000-8000-000000000003';
  v_parent uuid := '6b6b6b6b-0000-4000-8000-000000000004';
  v_child uuid := '6b6b6b6b-0000-4000-8000-000000000005';
  v_other uuid := '6b6b6b6b-0000-4000-8000-000000000006';
  v_c1 uuid := '6b6b6b6b-0000-4000-8000-000000000007';
  v_c2 uuid := '6b6b6b6b-0000-4000-8000-000000000008';
  v_c3 uuid := '6b6b6b6b-0000-4000-8000-000000000009';
  v_c_external uuid := '6b6b6b6b-0000-4000-8000-00000000000a';
  v_operation uuid := '6b6b6b6b-0000-4000-8000-00000000000b';
  v_restore_operation uuid := '6b6b6b6b-0000-4000-8000-00000000000c';
  v_leaf_project uuid := '6b6b6b6b-0000-4000-8000-00000000000d';
  v_leaf_root uuid := '6b6b6b6b-0000-4000-8000-00000000000e';
  v_leaf uuid := '6b6b6b6b-0000-4000-8000-00000000000f';
  v_leaf_connection uuid := '6b6b6b6b-0000-4000-8000-000000000010';
  v_leaf_operation uuid := '6b6b6b6b-0000-4000-8000-000000000011';
  v_leaf_restore_operation uuid := '6b6b6b6b-0000-4000-8000-000000000012';
  v_drift_project uuid := '6b6b6b6b-0000-4000-8000-000000000013';
  v_drift_parent uuid := '6b6b6b6b-0000-4000-8000-000000000014';
  v_drift_child uuid := '6b6b6b6b-0000-4000-8000-000000000015';
  v_drift_connection uuid := '6b6b6b6b-0000-4000-8000-000000000016';
  v_drift_operation uuid := '6b6b6b6b-0000-4000-8000-000000000017';
  v_drift_restore uuid := '6b6b6b6b-0000-4000-8000-000000000018';
  v_drift_root uuid := '6b6b6b6b-0000-4000-8000-000000000020';
  v_external_project uuid := '6b6b6b6b-0000-4000-8000-000000000019';
  v_external_parent uuid := '6b6b6b6b-0000-4000-8000-00000000001a';
  v_external_child uuid := '6b6b6b6b-0000-4000-8000-00000000001b';
  v_external_connection uuid := '6b6b6b6b-0000-4000-8000-00000000001c';
  v_external_operation uuid := '6b6b6b6b-0000-4000-8000-00000000001d';
  v_external_restore uuid := '6b6b6b6b-0000-4000-8000-00000000001e';
  v_external_new_connection uuid := '6b6b6b6b-0000-4000-8000-00000000001f';
  v_external_root uuid := '6b6b6b6b-0000-4000-8000-000000000021';
  v_parent_deleted_at timestamptz := '2026-12-07T10:00:00Z';
  v_members jsonb;
  v_connections jsonb;
  v_result jsonb;
  v_read jsonb;
  v_manifest_digest text;
  v_error text;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner);
  INSERT INTO public.connection_identity_rollout(owner_id, mode, reason, updated_by)
  VALUES (v_owner, 'dual', 'synthetic task structure connection parity', 'synthetic-test')
  ON CONFLICT (owner_id) DO UPDATE SET mode = 'dual', reason = EXCLUDED.reason,
    updated_by = EXCLUDED.updated_by, updated_at = now();
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.headers', jsonb_build_object('x-nanoflow-connection-identity', '2')::text, true);

  INSERT INTO public.projects(id, owner_id, title) VALUES
    (v_project, v_owner, 'connection parity'),
    (v_leaf_project, v_owner, 'leaf parity'),
    (v_drift_project, v_owner, 'connection drift'),
    (v_external_project, v_owner, 'external connection');

  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta) VALUES
    (v_root, v_project, NULL, 'root', 'root', 1, 1, 10000, 0, 0, 'R', NULL),
    (v_parent, v_project, v_root, 'parent', 'parent', 2, 1, 10000, 10, 10, 'P', '{"lane":1}'),
    (v_child, v_project, v_parent, 'child', 'child', 3, 1, 20000, 20, 20, 'C', NULL),
    (v_other, v_project, v_root, 'other', 'other', 2, 2, 20000, 30, 30, 'O', NULL);

  INSERT INTO public.connections(id, project_id, source_id, target_id, title, description, identity_version) VALUES
    (v_c1, v_project, v_parent, v_child, 'v1 parent child', 'v1 body', 1),
    (v_c2, v_project, v_parent, v_root, 'v2 parent root', 'v2 body', 2),
    (v_c3, v_project, v_child, v_root, 'unaffected', 'unaffected body', 1);

  v_members := jsonb_build_array(
    pg_temp.kc_member(v_parent, (SELECT structure_revision FROM public.tasks WHERE id = v_parent),
      v_root, 2, 1, 10000, 10, 10, 'P', NULL, '{"lane":1}',
      v_root, NULL, 1, 10000, 10, 10, 'P', v_parent_deleted_at, NULL),
    pg_temp.kc_member(v_child, (SELECT structure_revision FROM public.tasks WHERE id = v_child),
      v_parent, 3, 1, 20000, 20, 20, 'C', NULL, NULL,
      v_root, 2, 1, 20000, 20, 20, 'C', NULL, NULL)
  );
  v_connections := jsonb_build_array(
    jsonb_build_object('connection_id', v_c1),
    jsonb_build_object('connection_id', v_c2)
  );

  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_operation, 'project_id', v_project, 'deleted_task_id', v_parent,
    'members', v_members, 'connections', v_connections
  ));
  IF v_result->>'status' <> 'applied' OR (v_result->>'connection_count')::int <> 2 THEN
    RAISE EXCEPTION 'connection forward failed: %', v_result;
  END IF;
  v_manifest_digest := v_result->>'manifest_digest';
  IF (SELECT count(*) FROM public.connections WHERE id IN (v_c1, v_c2)
      AND deleted_at = v_parent_deleted_at) <> 2 THEN
    RAISE EXCEPTION 'forward did not soft-delete the exact connection set';
  END IF;
  IF (SELECT deleted_at FROM public.connections WHERE id = v_c3) IS NOT NULL THEN
    RAISE EXCEPTION 'forward deleted an unclaimed connection';
  END IF;
  IF EXISTS (SELECT 1 FROM public.connection_tombstones WHERE connection_id IN (v_c1, v_c2)) THEN
    RAISE EXCEPTION 'restorable soft delete must not write a connection tombstone';
  END IF;

  v_read := public.sync_get_task_structure_operation_v1(jsonb_build_object('operation_id', v_operation));
  IF v_read->>'status' <> 'ok' OR (v_read->>'connection_count')::int <> 2
    OR jsonb_array_length(v_read->'connection_manifest') <> 2
    OR (SELECT count(DISTINCT item->>'pre_identity_version')
        FROM jsonb_array_elements(v_read->'connection_manifest') item) <> 2 THEN
    RAISE EXCEPTION 'connection manifest readback failed: %', v_read;
  END IF;

  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_operation, 'project_id', v_project, 'deleted_task_id', v_parent,
    'members', v_members,
    'connections', jsonb_build_array(jsonb_build_object('connection_id', v_c1))
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'operation_payload_mismatch' THEN
    RAISE EXCEPTION 'connection payload change was not digest-fenced: %', v_result;
  END IF;

  BEGIN
    UPDATE public.connections SET deleted_at = NULL WHERE id = v_c1;
    RAISE EXCEPTION 'direct connection resurrection was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF position('cannot be resurrected' IN SQLERRM) = 0 THEN RAISE; END IF;
    RAISE NOTICE 'PASS: direct connection resurrection rejected without trusted restore';
  END;

  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_operation, 'restore_operation_id', v_restore_operation,
    'manifest_digest', v_manifest_digest
  ));
  IF v_result->>'status' <> 'applied' OR (v_result->>'connection_count')::int <> 2 THEN
    RAISE EXCEPTION 'connection restore failed: %', v_result;
  END IF;
  IF (v_result->>'restored_connection_count')::int <> 2
    OR (SELECT count(DISTINCT value) FROM jsonb_array_elements_text(v_result->'connection_ids')) <> 2
    OR NOT (v_result->'connection_ids' @> jsonb_build_array(v_c1::text))
    OR NOT (v_result->'connection_ids' @> jsonb_build_array(v_c2::text)) THEN
    RAISE EXCEPTION 'connection restore identity receipt mismatch: %', v_result;
  END IF;
  IF (SELECT count(*) FROM public.connections WHERE id IN (v_c1, v_c2)
      AND deleted_at IS NULL AND source_id IN (v_parent, v_child, v_root)) <> 2
    OR (SELECT identity_version FROM public.connections WHERE id = v_c1) <> 1
    OR (SELECT identity_version FROM public.connections WHERE id = v_c2) <> 2
    OR (SELECT title FROM public.connections WHERE id = v_c1) <> 'v1 parent child'
    OR (SELECT description FROM public.connections WHERE id = v_c2) <> 'v2 body' THEN
    RAISE EXCEPTION 'connection restore did not preserve exact identity/content';
  END IF;
  IF public.is_task_tombstoned(v_parent)
    OR public.is_connection_tombstoned(v_c1)
    OR public.is_connection_tombstoned(v_c2) THEN
    RAISE EXCEPTION 'restored operation is still tombstoned';
  END IF;
  RAISE NOTICE 'PASS: connection forward/readback/restore preserves v1/v2 identity and content';

  -- Leaf keep-children operations are one-member manifests and remain invertible.
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta) VALUES
    (v_leaf_root, v_leaf_project, NULL, 'leaf root', 'root', 1, 1, 10000, 0, 0, 'L', NULL),
    (v_leaf, v_leaf_project, v_leaf_root, 'leaf', 'leaf body', 2, 1, 10000, 10, 10, 'E', NULL);
  INSERT INTO public.connections(id, project_id, source_id, target_id, title, description, identity_version)
  VALUES (v_leaf_connection, v_leaf_project, v_leaf, v_leaf_root, 'leaf connection', 'leaf body', 2);
  v_members := jsonb_build_array(
    pg_temp.kc_member(v_leaf, (SELECT structure_revision FROM public.tasks WHERE id = v_leaf),
      v_leaf_root, 2, 1, 10000, 10, 10, 'E', NULL, NULL,
      v_leaf_root, NULL, 1, 10000, 10, 10, 'E', v_parent_deleted_at, NULL)
  );
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_leaf_operation, 'project_id', v_leaf_project, 'deleted_task_id', v_leaf,
    'members', v_members,
    'connections', jsonb_build_array(jsonb_build_object('connection_id', v_leaf_connection))
  ));
  IF v_result->>'status' <> 'applied' OR (v_result->>'member_count')::int <> 1 THEN
    RAISE EXCEPTION 'leaf forward failed: %', v_result;
  END IF;
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_leaf_operation, 'restore_operation_id', v_leaf_restore_operation,
    'manifest_digest', v_result->>'manifest_digest'
  ));
  IF v_result->>'status' <> 'applied'
    OR (SELECT deleted_at FROM public.connections WHERE id = v_leaf_connection) IS NOT NULL THEN
    RAISE EXCEPTION 'leaf restore failed: %', v_result;
  END IF;
  IF (v_result->>'restored_connection_count')::int <> 1
    OR jsonb_array_length(v_result->'connection_ids') <> 1
    OR (v_result->'connection_ids'->>0) <> v_leaf_connection::text THEN
    RAISE EXCEPTION 'leaf restore identity receipt mismatch: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: leaf keep-children connection round-trip';

  -- A later connection mutation refuses restore with zero structural writes.
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta) VALUES
    (v_drift_root, v_drift_project, NULL, 'root', 'root', 1, 1, 10000, 0, 0, 'R', NULL),
    (v_drift_parent, v_drift_project, v_drift_root, 'parent', 'parent', 2, 1, 10000, 10, 10, 'P', NULL),
    (v_drift_child, v_drift_project, v_drift_parent, 'child', 'child', 3, 1, 20000, 20, 20, 'C', NULL);
  INSERT INTO public.connections(id, project_id, source_id, target_id, title, description, identity_version)
  VALUES (v_drift_connection, v_drift_project, v_drift_parent, v_drift_child, 'drift', 'before', 2);
  v_members := jsonb_build_array(
    pg_temp.kc_member(v_drift_parent, (SELECT structure_revision FROM public.tasks WHERE id = v_drift_parent),
      v_drift_root, 2, 1, 10000, 10, 10, 'P', NULL, NULL,
      v_drift_root, NULL, 1, 10000, 10, 10, 'P', v_parent_deleted_at, NULL),
    pg_temp.kc_member(v_drift_child, (SELECT structure_revision FROM public.tasks WHERE id = v_drift_child),
      v_drift_parent, 3, 1, 20000, 20, 20, 'C', NULL, NULL,
      v_drift_root, 2, 1, 20000, 20, 20, 'C', NULL, NULL)
  );
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_drift_operation, 'project_id', v_drift_project, 'deleted_task_id', v_drift_parent,
    'members', v_members,
    'connections', jsonb_build_array(jsonb_build_object('connection_id', v_drift_connection))
  ));
  v_manifest_digest := v_result->>'manifest_digest';
  BEGIN
    UPDATE public.connections SET title = 'later title' WHERE id = v_drift_connection;
    RAISE EXCEPTION 'generic change must not consume a claimed connection';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'connection_structure_restore_pending' THEN RAISE; END IF;
  END;
  IF EXISTS (SELECT 1 FROM public.connections WHERE id = v_drift_connection AND title = 'later title')
     OR (SELECT deleted_at FROM public.tasks WHERE id = v_drift_parent) IS NULL THEN
    RAISE EXCEPTION 'rejected connection edit changed domain state';
  END IF;
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_drift_operation, 'restore_operation_id', v_drift_restore,
    'manifest_digest', v_manifest_digest
  ));
  IF v_result->>'status' IS DISTINCT FROM 'applied'
     OR NOT EXISTS (SELECT 1 FROM public.connections WHERE id = v_drift_connection AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'claimed connection did not remain restorable: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: generic connection edit rejected and original connection restored';

  -- New active connections under the deleted parent block restore.
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta) VALUES
    (v_external_root, v_external_project, NULL, 'root', 'root', 1, 1, 10000, 0, 0, 'R', NULL),
    (v_external_parent, v_external_project, v_external_root, 'parent', 'parent', 2, 1, 10000, 10, 10, 'P', NULL),
    (v_external_child, v_external_project, v_external_parent, 'child', 'child', 3, 1, 20000, 20, 20, 'C', NULL);
  INSERT INTO public.connections(id, project_id, source_id, target_id, title, description, identity_version)
  VALUES (v_external_connection, v_external_project, v_external_parent, v_external_child, 'before', 'before', 2);
  v_members := jsonb_build_array(
    pg_temp.kc_member(v_external_parent, (SELECT structure_revision FROM public.tasks WHERE id = v_external_parent),
      v_external_root, 2, 1, 10000, 10, 10, 'P', NULL, NULL,
      v_external_root, NULL, 1, 10000, 10, 10, 'P', v_parent_deleted_at, NULL),
    pg_temp.kc_member(v_external_child, (SELECT structure_revision FROM public.tasks WHERE id = v_external_child),
      v_external_parent, 3, 1, 20000, 20, 20, 'C', NULL, NULL,
      v_external_root, 2, 1, 20000, 20, 20, 'C', NULL, NULL)
  );
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_external_operation, 'project_id', v_external_project, 'deleted_task_id', v_external_parent,
    'members', v_members,
    'connections', jsonb_build_array(jsonb_build_object('connection_id', v_external_connection))
  ));
  v_manifest_digest := v_result->>'manifest_digest';
  INSERT INTO public.connections(id, project_id, source_id, target_id, title, description, identity_version)
  VALUES (v_external_new_connection, v_external_project, v_external_parent, v_external_root, 'external', 'external', 2);
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_external_operation, 'restore_operation_id', v_external_restore,
    'manifest_digest', v_manifest_digest
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'external_connection_added_to_deleted_task' THEN
    RAISE EXCEPTION 'external connection did not block restore: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: external connection blocks restore';
END;
$connection_parity$;
ROLLBACK;

-- Dedicated lifecycle claims, generic fences, and exact projection reconciliation.
BEGIN;
SET LOCAL statement_timeout = '60s';

CREATE FUNCTION pg_temp.claim_member(
  p_task_id uuid, p_revision bigint, p_pre_parent uuid, p_pre_stage integer, p_pre_order integer,
  p_pre_rank numeric, p_pre_x numeric, p_pre_y numeric, p_pre_short text, p_pre_deleted timestamptz,
  p_pre_parking jsonb, p_post_parent uuid, p_post_stage integer, p_post_order integer, p_post_rank numeric,
  p_post_x numeric, p_post_y numeric, p_post_short text, p_post_deleted timestamptz, p_post_parking jsonb
) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $function$
  SELECT jsonb_build_object(
    'task_id', p_task_id, 'expected_pre_revision', p_revision::text,
    'parent_id', p_pre_parent, 'stage', p_pre_stage, 'order', p_pre_order,
    'rank', p_pre_rank, 'x', p_pre_x, 'y', p_pre_y, 'short_id', p_pre_short,
    'deleted_at', p_pre_deleted, 'parking_meta', p_pre_parking,
    'post_parent_id', p_post_parent, 'post_stage', p_post_stage,
    'post_order', p_post_order, 'post_rank', p_post_rank,
    'post_x', p_post_x, 'post_y', p_post_y, 'post_short_id', p_post_short,
    'post_deleted_at', p_post_deleted, 'post_parking_meta', p_post_parking
  );
$function$;

CREATE FUNCTION pg_temp.claim_members_for_project(
  p_project uuid, p_root uuid, p_parent uuid, p_child uuid, p_deleted_at timestamptz
) RETURNS jsonb LANGUAGE sql STABLE AS $function$
  WITH p AS (SELECT * FROM public.tasks WHERE id=p_parent AND project_id=p_project),
       c AS (SELECT * FROM public.tasks WHERE id=p_child AND project_id=p_project),
       g AS (SELECT t.* FROM public.tasks t JOIN p ON t.id=p.parent_id AND t.project_id=p_project)
  SELECT jsonb_build_array(
    pg_temp.claim_member(p_parent,p.structure_revision,p.parent_id,p.stage,p."order",p.rank,p.x,p.y,p.short_id,p.deleted_at,p.parking_meta,
      p.parent_id,NULL,p."order",p.rank,p.x,p.y,p.short_id,p_deleted_at,NULL),
    pg_temp.claim_member(p_child,c.structure_revision,c.parent_id,c.stage,c."order",c.rank,c.x,c.y,c.short_id,c.deleted_at,c.parking_meta,
      p.parent_id,COALESCE(g.stage+1,1),c."order",c.rank,c.x,c.y,c.short_id,NULL,NULL)
  ) FROM p,c,g;
$function$;

DO $claim_lifecycle$
DECLARE
  v_owner uuid := '8a2f3d19-1111-4c6b-9a31-1c2f22100001';
  v_project uuid := '8a2f3d19-3333-4c6b-9a31-1c2f22100003';
  v_root uuid := '8a2f3d19-5555-4c6b-9a31-1c2f22100005';
  v_parent uuid := '8a2f3d19-6666-4c6b-9a31-1c2f22100006';
  v_child uuid := '8a2f3d19-7777-4c6b-9a31-1c2f22100007';
  v_operation uuid := gen_random_uuid();
  v_overlap uuid := gen_random_uuid();
  v_restore uuid := gen_random_uuid();
  v_unmatched uuid := gen_random_uuid();
  v_members jsonb;
  v_result jsonb;
  v_projection public.sync_command_projection%ROWTYPE;
  v_claim_count integer;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner);
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  INSERT INTO public.projects(id, owner_id, title) VALUES (v_project, v_owner, 'claim lifecycle');
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id)
  VALUES
    (v_root, v_project, NULL, 'root', 'root', 1, 1, 10000, 0, 0, 'R'),
    (v_parent, v_project, v_root, 'parent', 'parent', 2, 1, 10000, 10, 10, 'P'),
    (v_child, v_project, v_parent, 'child', 'child', 3, 1, 20000, 20, 20, 'C');

  v_members := pg_temp.claim_members_for_project(v_project, v_root, v_parent, v_child, now());
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_operation, 'project_id', v_project, 'deleted_task_id', v_parent, 'members', v_members
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'claim forward failed: %', v_result; END IF;

  SELECT count(*) INTO v_claim_count FROM public.task_structure_lifecycle_claims WHERE operation_id = v_operation;
  IF v_claim_count <> 2 THEN RAISE EXCEPTION 'claim count mismatch: %', v_claim_count; END IF;

  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_overlap, 'project_id', v_project, 'deleted_task_id', v_parent, 'members', v_members
  ));
  IF v_result->>'reason' <> 'task_structure_lifecycle_claim_conflict' THEN
    RAISE EXCEPTION 'overlap was not fenced: %', v_result;
  END IF;

  v_result := public.sync_delete_tasks(jsonb_build_object(
    'operation_id', gen_random_uuid(), 'project_id', v_project,
    'task_ids', jsonb_build_array(v_child), 'delete_mode', 'purge'
  ));
  IF v_result->>'reason' <> 'task_structure_restore_pending' THEN
    RAISE EXCEPTION 'generic purge was not fenced: %', v_result;
  END IF;

  v_result := public.sync_upsert_task(jsonb_build_object(
    'operation_id', gen_random_uuid(),
    'task', jsonb_build_object('id', v_parent, 'project_id', v_project, 'deleted_at', NULL, 'content', 'restore attempt')
  ));
  IF v_result->>'reason' <> 'dedicated_task_structure_restore_required' THEN
    RAISE EXCEPTION 'generic root restore was not fenced: %', v_result;
  END IF;

  INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, fields, field_versions, tombstone)
  VALUES
    (v_owner, 'task', v_parent, '{}'::jsonb, '{}'::jsonb,
      jsonb_build_object('physicalMs', 8000000000000000, 'logical', 9, 'deviceId', 'synthetic', 'operationId', v_operation)),
    (v_owner, 'task', v_child, '{}'::jsonb, '{}'::jsonb,
      jsonb_build_object('physicalMs', 1, 'logical', 0, 'deviceId', 'synthetic', 'operationId', v_unmatched));

  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_operation, 'restore_operation_id', v_restore,
    'manifest_digest', (SELECT manifest_digest FROM public.task_structure_operation_manifests WHERE operation_id = v_operation)
  ));
  IF v_result->>'status' IS DISTINCT FROM 'reconciliation-pending'
     OR NOT (v_result->'reconciliation'->'tasks' @> jsonb_build_array(
       jsonb_build_object('entity_id', v_child::text, 'reason', 'projection_tombstone_operation_mismatch')
     ))
     OR (v_result->'reconciliation'->'tasks' @> '[{"cleared":true}]'::jsonb) THEN
    RAISE EXCEPTION 'unmatched projection must block the whole restore: %', v_result;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.task_structure_lifecycle_claims WHERE operation_id = v_operation)
     OR EXISTS (SELECT 1 FROM public.sync_operation_log WHERE operation_id = v_restore)
     OR EXISTS (SELECT 1 FROM public.tasks WHERE id = v_parent AND deleted_at IS NULL)
     OR NOT EXISTS (SELECT 1 FROM public.sync_command_projection
        WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_parent AND tombstone IS NOT NULL) THEN
    RAISE EXCEPTION 'blocked restore changed the domain, claims, projections or log';
  END IF;
  UPDATE public.sync_command_projection
  SET tombstone = jsonb_set(tombstone, '{operationId}', to_jsonb(v_operation::text))
  WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_child;
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', v_operation, 'restore_operation_id', v_restore,
    'manifest_digest', (SELECT manifest_digest FROM public.task_structure_operation_manifests WHERE operation_id = v_operation)
  ));
  IF v_result->>'status' IS DISTINCT FROM 'applied' THEN RAISE EXCEPTION 'claim restore retry failed: %', v_result; END IF;

  SELECT * INTO v_projection FROM public.sync_command_projection
  WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_parent;
  IF v_projection.tombstone IS NOT NULL
     OR v_projection.restore_version->>'operationId' IS DISTINCT FROM v_restore::text
     OR (v_projection.restore_version->>'physicalMs')::bigint <= 8000000000000000 THEN
    RAISE EXCEPTION 'exact projection tombstone was not cleared';
  END IF;

  SELECT * INTO v_projection FROM public.sync_command_projection
  WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_child;
  IF v_projection.tombstone IS NOT NULL THEN
    RAISE EXCEPTION 'reconciled projection still has a tombstone';
  END IF;

  IF NOT (v_result->'reconciliation'->'tasks' @> jsonb_build_array(
    jsonb_build_object('entity_id', v_child::text, 'cleared', true)
  )) THEN
    RAISE EXCEPTION 'reconciliation evidence missing exact task result: %', v_result;
  END IF;

  SELECT count(*) INTO v_claim_count FROM public.task_structure_lifecycle_claims WHERE operation_id = v_operation;
  IF v_claim_count <> 0 THEN RAISE EXCEPTION 'claims were not released: %', v_claim_count; END IF;
  RAISE NOTICE 'PASS: claims, generic fences, exact projection clearing and release';
END;
$claim_lifecycle$;
ROLLBACK;
