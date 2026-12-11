-- Synthetic-only. Run after scripts/init-supabase.sql and
-- 20261211020000_task_structure_standalone_restore.sql. Whole file rolls back.
BEGIN;
SET LOCAL statement_timeout = '60s';

CREATE FUNCTION pg_temp.task_only_member(
  p_task_id UUID,
  p_post_parent_id UUID,
  p_post_deleted_at TIMESTAMPTZ
) RETURNS JSONB
LANGUAGE sql
STABLE
AS $member$
  SELECT jsonb_build_object(
    'task_id', t.id,
    'expected_pre_revision', t.structure_revision::text,
    'parent_id', t.parent_id,
    'stage', t.stage,
    'order', t."order",
    'rank', t.rank,
    'x', t.x,
    'y', t.y,
    'short_id', t.short_id,
    'deleted_at', t.deleted_at,
    'parking_meta', t.parking_meta,
    'post_parent_id', p_post_parent_id,
    'post_stage', CASE WHEN t.id = p_task_id THEN NULL ELSE 1 END,
    'post_order', t."order",
    'post_rank', t.rank,
    'post_x', t.x,
    'post_y', t.y,
    'post_short_id', t.short_id,
    'post_deleted_at', p_post_deleted_at,
    'post_parking_meta', NULL
  )
  FROM public.tasks t
  WHERE t.id = p_task_id;
$member$;

CREATE FUNCTION pg_temp.task_only_members(
  p_project_id UUID,
  p_root_id UUID,
  p_child_a UUID,
  p_child_b UUID,
  p_deleted_at TIMESTAMPTZ
) RETURNS JSONB
LANGUAGE sql
STABLE
AS $members$
  SELECT jsonb_build_array(
    pg_temp.task_only_member(p_root_id, NULL, p_deleted_at),
    pg_temp.task_only_member(p_child_a, NULL, NULL),
    pg_temp.task_only_member(p_child_b, NULL, NULL)
  )
  WHERE EXISTS (SELECT 1 FROM public.tasks WHERE id = p_root_id AND project_id = p_project_id)
    AND EXISTS (SELECT 1 FROM public.tasks WHERE id = p_child_a AND project_id = p_project_id)
    AND EXISTS (SELECT 1 FROM public.tasks WHERE id = p_child_b AND project_id = p_project_id);
$members$;

DO $fixtures$
DECLARE
  v_owner UUID := '11111111-1111-4111-8111-111111111111';
  v_other_owner UUID := '99999999-9999-4999-8999-999999999999';
  v_project_a UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  v_project_b UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  v_root_a UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  v_child_a1 UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  v_child_a2 UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
  v_other_a UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
  v_root_b UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  v_child_b1 UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  v_child_b2 UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
  v_other_b UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4';
  v_connection_a UUID := 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner), (v_other_owner);
  INSERT INTO public.projects(id, owner_id, title) VALUES
    (v_project_a, v_owner, 'task-only restore A'),
    (v_project_b, v_owner, 'task-only restore B');

  INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, parking_meta) VALUES
    (v_root_a, v_project_a, NULL, 'root A', 'root A content', 1, 1, 10000, 0, 0, 'RA', NULL),
    (v_child_a1, v_project_a, v_root_a, 'child A1', 'child A1 content', 2, 1, 10000, 10, 10, 'A1', NULL),
    (v_child_a2, v_project_a, v_root_a, 'child A2', 'child A2 content', 2, 2, 20000, 20, 20, 'A2', NULL),
    (v_other_a, v_project_a, NULL, 'other A', 'other A content', 1, 1, 30000, 30, 30, 'OA', NULL),
    (v_root_b, v_project_b, NULL, 'root B', 'root B content', 1, 1, 10000, 0, 0, 'RB', NULL),
    (v_child_b1, v_project_b, v_root_b, 'child B1', 'child B1 content', 2, 1, 10000, 10, 10, 'B1', NULL),
    (v_child_b2, v_project_b, v_root_b, 'child B2', 'child B2 content', 2, 2, 20000, 20, 20, 'B2', NULL),
    (v_other_b, v_project_b, NULL, 'other B', 'other B content', 1, 1, 30000, 30, 30, 'OB', NULL);

  INSERT INTO public.connections(id, project_id, source_id, target_id, title, description)
  VALUES (v_connection_a, v_project_a, v_root_a, v_other_a, 'root A reference', 'must remain deleted');
END;
$fixtures$;

SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $forward$
DECLARE
  v_operation_a UUID := 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  v_operation_b UUID := 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
  v_project_a UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  v_project_b UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  v_root_a UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  v_child_a1 UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  v_child_a2 UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
  v_root_b UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  v_child_b1 UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  v_child_b2 UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
  v_connection_a UUID := 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  v_deleted_at TIMESTAMPTZ := clock_timestamp();
  v_result JSONB;
BEGIN
  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_operation_a,
    'project_id', v_project_a,
    'deleted_task_id', v_root_a,
    'members', pg_temp.task_only_members(v_project_a, v_root_a, v_child_a1, v_child_a2, v_deleted_at),
    'connections', jsonb_build_array(jsonb_build_object('connection_id', v_connection_a))
  ));
  IF v_result->>'status' <> 'applied' OR (v_result->>'member_count')::INTEGER <> 3 THEN
    RAISE EXCEPTION 'A forward failed: %', v_result;
  END IF;

  v_result := public.sync_apply_task_structure_keep_children_v1(jsonb_build_object(
    'operation_id', v_operation_b,
    'project_id', v_project_b,
    'deleted_task_id', v_root_b,
    'members', pg_temp.task_only_members(v_project_b, v_root_b, v_child_b1, v_child_b2, v_deleted_at),
    'connections', '[]'::JSONB
  ));
  IF v_result->>'status' <> 'applied' OR (v_result->>'member_count')::INTEGER <> 3 THEN
    RAISE EXCEPTION 'B forward failed: %', v_result;
  END IF;
END;
$forward$;
RESET ROLE;
-- Make both structural receipts stale without changing the deleted root itself.
UPDATE public.tasks SET content = 'root A edited after deletion', title = 'root A edited' WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
UPDATE public.tasks SET parent_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', stage = 2 WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
UPDATE public.tasks SET content = 'child A2 content after deletion' WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
UPDATE public.tasks SET content = 'root B edited after deletion' WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

-- Wrong deletion timestamp must be refused without consuming the receipt.
SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $wrong_time$
DECLARE
  v_result JSONB;
BEGIN
  v_result := public.sync_restore_task_only_v1(jsonb_build_object(
    'operation_id', 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
    'project_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'deleted_task_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    'expected_deleted_at', now() - interval '1 hour',
    'restore_operation_id', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5'
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'deletion_time_mismatch' THEN
    RAISE EXCEPTION 'wrong deletion time was not refused: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: wrong deletion time refused before mutation';
END;
$wrong_time$;
RESET ROLE;
-- A task tombstone must fail closed, then be removed for the remaining tests.
INSERT INTO public.task_tombstones(task_id, project_id)
VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $tombstone$
DECLARE
  v_deleted_at TIMESTAMPTZ;
  v_result JSONB;
BEGIN
  SELECT deleted_at INTO STRICT v_deleted_at FROM public.tasks WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  v_result := public.sync_restore_task_only_v1(jsonb_build_object(
    'operation_id', 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
    'project_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'deleted_task_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    'expected_deleted_at', v_deleted_at,
    'restore_operation_id', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee6'
  ));
  IF v_result->>'reason' IS DISTINCT FROM 'task_tombstoned' THEN
    RAISE EXCEPTION 'tombstoned root did not fail closed: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: tombstoned root refused';
END;
$tombstone$;
RESET ROLE;
DELETE FROM public.task_tombstones
WHERE task_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

-- A live child added under the deleted root blocks task-only recovery.
INSERT INTO public.tasks(id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id)
VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'late child', 'late child content', 2, 3, 30000, 30, 30, 'LC');
SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $live_child$
DECLARE
  v_deleted_at TIMESTAMPTZ;
  v_result JSONB;
BEGIN
  SELECT deleted_at INTO STRICT v_deleted_at FROM public.tasks WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  v_result := public.sync_restore_task_only_v1(jsonb_build_object(
    'operation_id', 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
    'project_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'deleted_task_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    'expected_deleted_at', v_deleted_at,
    'restore_operation_id', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee7'
  ));
  IF v_result->>'reason' IS DISTINCT FROM 'live_child_exists' THEN
    RAISE EXCEPTION 'live child did not block recovery: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: live child refused';
END;
$live_child$;
RESET ROLE;
DELETE FROM public.tasks WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5';

-- An active connection touching the deleted root blocks recovery and must not
-- be inferred as a safe relation to resurrect.
INSERT INTO public.connections(id, project_id, source_id, target_id, title)
VALUES ('cccccccc-cccc-4ccc-8ccc-ccccccccccc2', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4', 'late active link');
SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $active_connection$
DECLARE
  v_deleted_at TIMESTAMPTZ;
  v_result JSONB;
BEGIN
  SELECT deleted_at INTO STRICT v_deleted_at FROM public.tasks WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  v_result := public.sync_restore_task_only_v1(jsonb_build_object(
    'operation_id', 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
    'project_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'deleted_task_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    'expected_deleted_at', v_deleted_at,
    'restore_operation_id', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee8'
  ));
  IF v_result->>'reason' IS DISTINCT FROM 'active_connection_exists' THEN
    RAISE EXCEPTION 'active connection did not block recovery: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: active connection refused';
END;
$active_connection$;
RESET ROLE;
DELETE FROM public.connections WHERE id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';

-- Successful task-only recovery for project A, with a moved child and a
-- soft-deleted connection that must remain untouched.
INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, fields, field_versions, tombstone)
VALUES ('11111111-1111-4111-8111-111111111111', 'task',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', '{}'::JSONB, '{}'::JSONB,
  jsonb_build_object('physicalMs', 1, 'logical', 0, 'deviceId', 'synthetic',
    'operationId', 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'));
SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $restore_a$
DECLARE
  v_owner UUID := '11111111-1111-4111-8111-111111111111';
  v_root UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  v_child_a1 UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  v_child_a2 UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
  v_other UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
  v_operation UUID := 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  v_restore UUID := 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
  v_deleted_at TIMESTAMPTZ;
  v_result JSONB;
  v_root_revision BIGINT;
  v_manifest JSONB;
  v_payload JSONB;
  v_projection public.sync_command_projection%ROWTYPE;
  v_first_reconciliation JSONB;
BEGIN
  SELECT deleted_at INTO STRICT v_deleted_at FROM public.tasks WHERE id = v_root;
  v_manifest := public.sync_get_task_structure_operation_v1(jsonb_build_object('operation_id', v_operation));
  IF v_manifest->>'status' <> 'ok' OR v_manifest ? 'deleted_task_id'
    OR (SELECT count(*) FROM jsonb_array_elements(v_manifest->'members') m
      WHERE m->>'task_id' = v_root::text AND m->>'pre_deleted_at' IS NULL AND m->>'post_deleted_at' IS NOT NULL) <> 1 THEN
    RAISE EXCEPTION 'Unexpected by-operation manifest readback';
  END IF;
  v_payload := jsonb_build_object(
    'operation_id', v_operation,
    'project_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'deleted_task_id', v_root,
    'expected_deleted_at', v_deleted_at,
    'restore_operation_id', v_restore,
    'manifest_digest', v_manifest->>'manifest_digest'
  );
  v_result := public.sync_restore_task_only_v1(v_payload || jsonb_build_object('manifest_digest', repeat('0', 64)));
  IF v_result->>'reason' <> 'manifest_digest_mismatch' OR
    (SELECT deleted_at FROM public.tasks WHERE id = v_root) IS DISTINCT FROM v_deleted_at THEN
    RAISE EXCEPTION 'wrong manifest digest was accepted or changed the root';
  END IF;
  v_result := public.sync_restore_task_only_v1(v_payload);
  IF v_result->>'status' <> 'applied' OR v_result->>'restored_count' <> '1' THEN
    RAISE EXCEPTION 'task-only restore failed: %', v_result;
  END IF;
  v_first_reconciliation := v_result->'reconciliation';
  SELECT * INTO v_projection FROM public.sync_command_projection
  WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_root;
  IF v_projection.tombstone IS NOT NULL
     OR v_projection.restore_version->>'operationId' IS DISTINCT FROM v_restore::TEXT THEN
    RAISE EXCEPTION 'task-only exact projection tombstone was not cleared';
  END IF;

  IF (SELECT deleted_at FROM public.tasks WHERE id = v_root) IS NOT NULL
     OR (SELECT parent_id FROM public.tasks WHERE id = v_root) IS NOT NULL
     OR (SELECT stage FROM public.tasks WHERE id = v_root) IS NOT NULL
     OR (SELECT title FROM public.tasks WHERE id = v_root) <> 'root A edited'
     OR (SELECT content FROM public.tasks WHERE id = v_root) <> 'root A edited after deletion' THEN
    RAISE EXCEPTION 'task-only root postimage mismatch';
  END IF;
  IF (SELECT parent_id FROM public.tasks WHERE id = v_child_a1) <> v_other
     OR (SELECT parent_id FROM public.tasks WHERE id = v_child_a2) IS NOT NULL
     OR (SELECT content FROM public.tasks WHERE id = v_child_a2) <> 'child A2 content after deletion' THEN
    RAISE EXCEPTION 'task-only changed a child';
  END IF;
  IF (SELECT deleted_at FROM public.connections WHERE id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1') IS NULL THEN
    RAISE EXCEPTION 'task-only resurrected a deleted connection';
  END IF;

  SELECT structure_revision INTO v_root_revision FROM public.tasks WHERE id = v_root;
  IF (v_result->>'restored_revision')::BIGINT <> v_root_revision THEN
    RAISE EXCEPTION 'restored revision mismatch: % vs %', v_result->>'restored_revision', v_root_revision;
  END IF;

  v_result := public.sync_get_task_structure_task_only_restore_v1(jsonb_build_object(
    'operation_id', v_operation
  ));
  IF v_result->>'status' <> 'ok'
     OR v_result->>'mode' <> 'task-only'
     OR v_result->>'restore_operation_id' <> v_restore::TEXT
     OR v_result->>'restored_revision' <> (v_root_revision::TEXT) THEN
    RAISE EXCEPTION 'terminal receipt readback mismatch: %', v_result;
  END IF;
  v_result := public.sync_get_task_structure_task_only_restore_v1(jsonb_build_object(
    'restore_operation_id', v_restore
  ));
  IF v_result->>'status' <> 'ok' OR v_result->>'operation_id' <> v_operation::TEXT THEN
    RAISE EXCEPTION 'restore-operation receipt readback mismatch: %', v_result;
  END IF;

  v_result := public.sync_restore_task_only_v1(jsonb_build_object(
    'operation_id', v_operation,
    'project_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'deleted_task_id', v_root,
    'expected_deleted_at', to_char(v_deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'restore_operation_id', v_restore
  ));
  IF v_result->>'status' <> 'idempotent-replay'
     OR v_result->'reconciliation' IS DISTINCT FROM v_first_reconciliation THEN
    RAISE EXCEPTION 'same-operation replay was not idempotent: %', v_result;
  END IF;

  v_result := public.sync_restore_task_only_v1(jsonb_build_object(
    'operation_id', v_operation,
    'project_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'deleted_task_id', v_root,
    'expected_deleted_at', v_deleted_at + interval '1 millisecond',
    'restore_operation_id', v_restore
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'restore_request_mismatch' THEN
    RAISE EXCEPTION 'same-operation changed payload was not refused: %', v_result;
  END IF;
  v_result := public.sync_restore_task_only_v1(jsonb_build_object(
    'operation_id', v_operation,
    'project_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'deleted_task_id', v_root,
    'expected_deleted_at', v_deleted_at,
    'restore_operation_id', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2'
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'task_only_already_restored' THEN
    RAISE EXCEPTION 'different restore operation was not terminal: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: task-only restore preserved root content/children/connections and terminal replay';
END;
$restore_a$;

RESET ROLE;

DO $claim_release$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.task_structure_lifecycle_claims
    WHERE operation_id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
  ) THEN
    RAISE EXCEPTION 'task-only restore did not release lifecycle claims';
  END IF;
  RAISE NOTICE 'PASS: task-only restore released lifecycle claims';
END;
$claim_release$;

-- The old full-manifest restore must not turn a task-only receipt into a full
-- structural restore. Even after the terminal receipt, its status transition is
-- rejected by a database trigger, not merely by client-side policy.
DO $full_restore$
DECLARE
  v_result JSONB;
BEGIN
  v_result := public.sync_restore_task_structure_operation_v1(jsonb_build_object(
    'operation_id', 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
    'restore_operation_id', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3',
    'manifest_digest', (SELECT manifest_digest FROM public.task_structure_operation_manifests
      WHERE operation_id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1')
  ));
  IF v_result->>'status' <> 'rejected' THEN
    RAISE EXCEPTION 'full restore accepted after task-only recovery: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: full structure restore refused after task-only receipt';
END;
$full_restore$;
RESET ROLE;
DO $receipt_check$
DECLARE
  v_count INTEGER;
BEGIN
  SELECT count(*) INTO v_count
  FROM public.task_structure_task_only_restore_receipts r
  WHERE r.operation_id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'terminal receipt count mismatch: %', v_count;
  END IF;
  RAISE NOTICE 'PASS: exactly one terminal receipt recorded';
END;
$receipt_check$;
DO $terminal_trigger$
BEGIN
  BEGIN
    UPDATE public.task_structure_operation_manifests
    SET status = 'restored', restored_at = now(),
        restore_operation_id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee4',
        restore_request_digest = repeat('a', 64)
    WHERE operation_id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
    RAISE EXCEPTION 'terminal trigger accepted a full restore transition';
  EXCEPTION WHEN OTHERS THEN
    IF position('task-only restore is terminal' IN SQLERRM) = 0 THEN
      RAISE;
    END IF;
    RAISE NOTICE 'PASS: task-only terminal trigger blocks full restore';
  END;
END;
$terminal_trigger$;

-- Foreign owners cannot consume another owner's recovery receipt.
SELECT set_config('request.jwt.claim.sub', '99999999-9999-4999-8999-999999999999', true);
SELECT set_config('request.jwt.claims', '{"sub":"99999999-9999-4999-8999-999999999999","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $foreign_owner$
DECLARE
  v_result JSONB;
BEGIN
  v_result := public.sync_restore_task_only_v1(jsonb_build_object(
    'operation_id', 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
    'project_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'deleted_task_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    'expected_deleted_at', now(),
    'restore_operation_id', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee9'
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'manifest_not_owned' THEN
    RAISE EXCEPTION 'foreign owner was not isolated: %', v_result;
  END IF;
  v_result := public.sync_get_task_structure_task_only_restore_v1(jsonb_build_object(
    'operation_id', 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
  ));
  IF v_result->>'status' <> 'rejected' OR v_result->>'reason' <> 'receipt_not_found' THEN
    RAISE EXCEPTION 'foreign owner readback was not isolated: %', v_result;
  END IF;
  RAISE NOTICE 'PASS: foreign owner isolated';
END;
$foreign_owner$;
RESET ROLE;
ROLLBACK;
