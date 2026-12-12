-- Synthetic-only regression for JSONB literal null in task-structure manifests.
-- Run after the full local init (or the released schema plus 20261212230000).
-- The whole file rolls back.
BEGIN;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION pg_temp.structure_members(
  p_project UUID,
  p_root UUID,
  p_child UUID,
  p_deleted_at TIMESTAMPTZ
) RETURNS JSONB
LANGUAGE sql
STABLE
AS $members$
  SELECT jsonb_agg(jsonb_build_object(
    'task_id', t.id,
    'expected_pre_revision', t.structure_revision::TEXT,
    'parent_id', t.parent_id,
    'stage', t.stage,
    'order', t."order",
    'rank', t.rank,
    'x', t.x,
    'y', t.y,
    'short_id', t.short_id,
    'deleted_at', t.deleted_at,
    'parking_meta', t.parking_meta,
    'post_parent_id', NULL,
    'post_stage', CASE WHEN t.id = p_root THEN NULL ELSE 1 END,
    'post_order', t."order",
    'post_rank', t.rank,
    'post_x', t.x,
    'post_y', t.y,
    'post_short_id', t.short_id,
    'post_deleted_at', CASE WHEN t.id = p_root THEN p_deleted_at ELSE NULL END,
    'post_parking_meta', NULL
  ) ORDER BY t.id)
  FROM public.tasks t
  WHERE t.project_id = p_project AND t.id IN (p_root, p_child);
$members$;

DO $fixture_a$
DECLARE
  v_owner UUID := 'f1000000-0000-4000-8000-000000000001';
  v_project UUID := 'f2000000-0000-4000-8000-000000000001';
  v_root UUID := 'f3000000-0000-4000-8000-000000000001';
  v_child UUID := 'f3000000-0000-4000-8000-000000000002';
  v_deleted_at TIMESTAMPTZ := now();
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner) ON CONFLICT DO NOTHING;
  INSERT INTO public.projects(id, owner_id, title) VALUES (v_project, v_owner, 'JSONB null full restore');
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta)
  VALUES
    (v_root, v_project, NULL, 'root', 'root', 1, 1, 10000, 0, 0, 'R', 'null'::JSONB),
    (v_child, v_project, v_root, 'child', 'child', 2, 1, 10000, 10, 10, 'C', 'null'::JSONB);
END;
$fixture_a$;

SELECT set_config('request.jwt.claim.sub', 'f1000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"f1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $forward_restore$
DECLARE
  v_result JSONB;
  v_manifest TEXT;
BEGIN
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', 'f4000000-0000-4000-8000-000000000001',
    'project_id', 'f2000000-0000-4000-8000-000000000001',
    'deleted_task_id', 'f3000000-0000-4000-8000-000000000001',
    'members', pg_temp.structure_members(
      'f2000000-0000-4000-8000-000000000001',
      'f3000000-0000-4000-8000-000000000001',
      'f3000000-0000-4000-8000-000000000002',
      now()
    ),
    'connections', '[]'::JSONB
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'null forward failed: %', v_result; END IF;
  v_manifest := v_result->>'manifest_digest';
  IF (SELECT deleted_at FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000001') IS NULL
    OR (SELECT parent_id FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000002') IS NOT NULL
    OR (SELECT stage FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000002') <> 1 THEN
    RAISE EXCEPTION 'null forward postimage mismatch';
  END IF;
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', 'f4000000-0000-4000-8000-000000000001',
    'restore_operation_id', 'f4000000-0000-4000-8000-000000000002',
    'manifest_digest', v_manifest
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'null restore failed: %', v_result; END IF;
  IF (SELECT deleted_at FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000001') IS NOT NULL
    OR (SELECT parent_id FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000002')
       IS DISTINCT FROM 'f3000000-0000-4000-8000-000000000001'
    OR (SELECT stage FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000002') <> 2 THEN
    RAISE EXCEPTION 'null restore postimage mismatch';
  END IF;
  RAISE NOTICE 'PASS: JSONB null forward and full restore';
END;
$forward_restore$;
RESET ROLE;

DO $fixture_b$
DECLARE
  v_owner UUID := 'f1000000-0000-4000-8000-000000000011';
  v_project UUID := 'f2000000-0000-4000-8000-000000000011';
  v_root UUID := 'f3000000-0000-4000-8000-000000000011';
  v_child UUID := 'f3000000-0000-4000-8000-000000000012';
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner) ON CONFLICT DO NOTHING;
  INSERT INTO public.projects(id, owner_id, title) VALUES (v_project, v_owner, 'JSONB object parity');
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta)
  VALUES
    (v_root, v_project, NULL, 'root', 'root', 1, 1, 10000, 0, 0, 'R', '{"lane":1}'::JSONB),
    (v_child, v_project, v_root, 'child', 'child', 2, 1, 10000, 10, 10, 'C', 'null'::JSONB);
END;
$fixture_b$;

SELECT set_config('request.jwt.claim.sub', 'f1000000-0000-4000-8000-000000000011', true);
SELECT set_config('request.jwt.claims', '{"sub":"f1000000-0000-4000-8000-000000000011","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $object_parity$
DECLARE
  v_result JSONB;
  v_members JSONB;
  v_manifest TEXT;
BEGIN
  v_members := pg_temp.structure_members(
    'f2000000-0000-4000-8000-000000000011',
    'f3000000-0000-4000-8000-000000000011',
    'f3000000-0000-4000-8000-000000000012',
    now()
  );
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', 'f4000000-0000-4000-8000-000000000011',
    'project_id', 'f2000000-0000-4000-8000-000000000011',
    'deleted_task_id', 'f3000000-0000-4000-8000-000000000011',
    'members', v_members, 'connections', '[]'::JSONB
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'object forward failed: %', v_result; END IF;
  v_manifest := v_result->>'manifest_digest';
  IF (SELECT parking_meta FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000012') IS NOT NULL THEN
    RAISE EXCEPTION 'child null postimage changed';
  END IF;
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', 'f4000000-0000-4000-8000-000000000011',
    'restore_operation_id', 'f4000000-0000-4000-8000-000000000012',
    'manifest_digest', v_manifest
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'object restore failed: %', v_result; END IF;
  IF (SELECT parking_meta FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000011')
       IS DISTINCT FROM '{"lane":1}'::JSONB THEN
    RAISE EXCEPTION 'object parking metadata was not restored exactly';
  END IF;
  RAISE NOTICE 'PASS: object/null parity and exact object restore';
END;
$object_parity$;
RESET ROLE;

DO $fixture_c$
DECLARE
  v_owner UUID := 'f1000000-0000-4000-8000-000000000021';
  v_project UUID := 'f2000000-0000-4000-8000-000000000021';
  v_root UUID := 'f3000000-0000-4000-8000-000000000021';
  v_child UUID := 'f3000000-0000-4000-8000-000000000022';
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner) ON CONFLICT DO NOTHING;
  INSERT INTO public.projects(id, owner_id, title) VALUES (v_project, v_owner, 'JSONB drift');
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta)
  VALUES
    (v_root, v_project, NULL, 'root', 'root', 1, 1, 10000, 0, 0, 'R', 'null'::JSONB),
    (v_child, v_project, v_root, 'child', 'child', 2, 1, 10000, 10, 10, 'C', 'null'::JSONB);
END;
$fixture_c$;

SELECT set_config('request.jwt.claim.sub', 'f1000000-0000-4000-8000-000000000021', true);
SELECT set_config('request.jwt.claims', '{"sub":"f1000000-0000-4000-8000-000000000021","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $drift$
DECLARE
  v_result JSONB;
  v_members JSONB;
BEGIN
  v_members := pg_temp.structure_members(
    'f2000000-0000-4000-8000-000000000021',
    'f3000000-0000-4000-8000-000000000021',
    'f3000000-0000-4000-8000-000000000022',
    now()
  );
  v_members := jsonb_set(v_members, '{0,parking_meta}', '{"lane":1}'::JSONB, true);
  BEGIN
    v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
      'operation_id', 'f4000000-0000-4000-8000-000000000021',
      'project_id', 'f2000000-0000-4000-8000-000000000021',
      'deleted_task_id', 'f3000000-0000-4000-8000-000000000021',
      'members', v_members, 'connections', '[]'::JSONB
    ));
    RAISE EXCEPTION 'object/null drift was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF position('declared preimage mismatch' IN SQLERRM) = 0 THEN RAISE; END IF;
    RAISE NOTICE 'PASS: object/null drift rejected';
  END;
END;
$drift$;
RESET ROLE;

DO $fixture_d$
DECLARE
  v_owner UUID := 'f1000000-0000-4000-8000-000000000031';
  v_project UUID := 'f2000000-0000-4000-8000-000000000031';
  v_root UUID := 'f3000000-0000-4000-8000-000000000031';
  v_child UUID := 'f3000000-0000-4000-8000-000000000032';
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner) ON CONFLICT DO NOTHING;
  INSERT INTO public.projects(id, owner_id, title) VALUES (v_project, v_owner, 'JSONB null task-only');
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta)
  VALUES
    (v_root, v_project, NULL, 'root', 'root', 1, 1, 10000, 0, 0, 'R', 'null'::JSONB),
    (v_child, v_project, v_root, 'child', 'child', 2, 1, 10000, 10, 10, 'C', 'null'::JSONB);
END;
$fixture_d$;

SELECT set_config('request.jwt.claim.sub', 'f1000000-0000-4000-8000-000000000031', true);
SELECT set_config('request.jwt.claims', '{"sub":"f1000000-0000-4000-8000-000000000031","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
CREATE TEMP TABLE pg_temp.task_only_state (
  operation_id UUID,
  manifest_digest TEXT,
  deleted_at TIMESTAMPTZ
);
DO $task_only_forward$
DECLARE
  v_result JSONB;
  v_manifest TEXT;
  v_deleted_at TIMESTAMPTZ;
BEGIN
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', 'f4000000-0000-4000-8000-000000000031',
    'project_id', 'f2000000-0000-4000-8000-000000000031',
    'deleted_task_id', 'f3000000-0000-4000-8000-000000000031',
    'members', pg_temp.structure_members(
      'f2000000-0000-4000-8000-000000000031',
      'f3000000-0000-4000-8000-000000000031',
      'f3000000-0000-4000-8000-000000000032',
      now()
    ),
    'connections', '[]'::JSONB
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'task-only forward failed: %', v_result; END IF;
  v_manifest := v_result->>'manifest_digest';
  SELECT deleted_at INTO STRICT v_deleted_at FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000031';
  INSERT INTO pg_temp.task_only_state VALUES ('f4000000-0000-4000-8000-000000000031', v_manifest, v_deleted_at);
END;
$task_only_forward$;
RESET ROLE;

UPDATE public.task_structure_operation_members
SET post_parking_meta = 'null'::JSONB
WHERE operation_id = 'f4000000-0000-4000-8000-000000000031'
  AND task_id = 'f3000000-0000-4000-8000-000000000031';

SELECT set_config('request.jwt.claim.sub', 'f1000000-0000-4000-8000-000000000031', true);
SELECT set_config('request.jwt.claims', '{"sub":"f1000000-0000-4000-8000-000000000031","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $task_only_restore$
DECLARE
  v_state pg_temp.task_only_state%ROWTYPE;
  v_result JSONB;
BEGIN
  SELECT * INTO STRICT v_state FROM pg_temp.task_only_state;
  v_result := public.sync_restore_task_only_v1(jsonb_build_object(
    'operation_id', v_state.operation_id,
    'project_id', 'f2000000-0000-4000-8000-000000000031',
    'deleted_task_id', 'f3000000-0000-4000-8000-000000000031',
    'expected_deleted_at', v_state.deleted_at,
    'restore_operation_id', 'f4000000-0000-4000-8000-000000000032',
    'manifest_digest', v_state.manifest_digest
  ));
  IF v_result->>'status' <> 'applied' THEN RAISE EXCEPTION 'task-only null restore failed: %', v_result; END IF;
  IF (SELECT deleted_at FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000031') IS NOT NULL
    OR (SELECT parent_id FROM public.tasks WHERE id = 'f3000000-0000-4000-8000-000000000032') IS NOT NULL THEN
    RAISE EXCEPTION 'task-only null restore postimage mismatch';
  END IF;
  RAISE NOTICE 'PASS: JSONB null task-only restore';
END;
$task_only_restore$;
RESET ROLE;

RESET ROLE;
ROLLBACK;
