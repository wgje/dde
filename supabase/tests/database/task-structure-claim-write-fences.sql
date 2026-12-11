-- Synthetic-only regression for task-structure claim validation and write fences.
-- Requires the atomic 20261211160000 lifecycle migration. All rows roll back.
BEGIN;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION pg_temp.expect_true(p_ok BOOLEAN, p_label TEXT)
RETURNS VOID LANGUAGE plpgsql AS $function$
BEGIN
  IF p_ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: %', p_label;
  END IF;
END;
$function$;

CREATE FUNCTION pg_temp.expect_pending_error(p_sql TEXT, p_fragment TEXT)
RETURNS VOID LANGUAGE plpgsql AS $function$
BEGIN
  EXECUTE p_sql;
  RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: expected error containing %', p_fragment
    USING ERRCODE = 'XX000';
EXCEPTION
  WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE '%' || p_fragment || '%' THEN
      RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: unexpected error % (expected %)', SQLERRM, p_fragment;
    END IF;
END;
$function$;

DO $preflight$
DECLARE
  v_trigger TEXT;
  v_function TEXT;
  v_owner NAME;
  v_bypass BOOLEAN;
  v_super BOOLEAN;
BEGIN
  FOREACH v_trigger IN ARRAY ARRAY[
    'zy_task_structure_lifecycle_write',
    'zzz_connection_structure_claim_write',
    'zzz_project_structure_owner_transfer'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger
      WHERE tgenabled = 'O' AND tgname = v_trigger
    ) THEN
      RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: missing trigger %', v_trigger;
    END IF;
  END LOOP;

  FOREACH v_function IN ARRAY ARRAY[
    'public.sync_validate_task_structure_lifecycle_claims()',
    'nanoflow_internal.read_task_structure_lifecycle_claim(text,uuid)',
    'nanoflow_internal.has_incident_claimed_connection(uuid,uuid)',
    'public.guard_task_structure_owner_transfer()'
  ] LOOP
    SELECT r.rolname, r.rolbypassrls, r.rolsuper
      INTO v_owner, v_bypass, v_super
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
      WHERE p.oid = v_function::regprocedure;
    IF v_owner IS NULL OR NOT (v_bypass OR v_super) THEN
      RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: helper cannot bypass FORCE RLS: %', v_function;
    END IF;
  END LOOP;

  IF NOT has_function_privilege('authenticated',
       'nanoflow_internal.read_task_structure_lifecycle_claim(text,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated',
       'nanoflow_internal.has_incident_claimed_connection(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.sync_validate_task_structure_lifecycle_claims()', 'EXECUTE')
     OR to_regprocedure('public.sync_read_task_structure_lifecycle_claim(text,uuid)') IS NOT NULL
     OR to_regprocedure('public.sync_has_incident_claimed_connection(uuid,uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: private helper exposure contract mismatch';
  END IF;
END;
$preflight$;

INSERT INTO auth.users(id) VALUES
  ('b1000000-0000-4000-8000-000000000001'),
  ('b1000000-0000-4000-8000-000000000002');
INSERT INTO public.projects(id, owner_id, title) VALUES
  ('b2000000-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000001', 'claim writes'),
  ('b2000000-0000-4000-8000-000000000002', 'b1000000-0000-4000-8000-000000000001', 'move target'),
  ('b2000000-0000-4000-8000-000000000003', 'b1000000-0000-4000-8000-000000000001', 'task-only');

INSERT INTO public.tasks(
  id, project_id, parent_id, title, content, stage, "order", rank, x, y, short_id, deleted_at
) VALUES
  ('b3000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000001', NULL, 'root', 'root', 1, 1, 100, 0, 0, 'R', NULL),
  ('b3000000-0000-4000-8000-000000000002', 'b2000000-0000-4000-8000-000000000001', 'b3000000-0000-4000-8000-000000000001', 'child', 'child', 2, 2, 200, 10, 20, 'C', NULL),
  ('b3000000-0000-4000-8000-000000000003', 'b2000000-0000-4000-8000-000000000001', NULL, 'outside', 'outside', 1, 3, 300, 30, 40, 'O', NULL),
  ('b3000000-0000-4000-8000-000000000004', 'b2000000-0000-4000-8000-000000000003', NULL, 'terminal', 'terminal', 1, 1, 100, 0, 0, 'T', NULL),
  ('b3000000-0000-4000-8000-000000000005', 'b2000000-0000-4000-8000-000000000001', 'b3000000-0000-4000-8000-000000000001', 'claimed-subtree member', 'claimed-subtree member', 2, 4, 400, 50, 60, 'S', NULL),
  ('b3000000-0000-4000-8000-000000000006', 'b2000000-0000-4000-8000-000000000001', NULL, 'ordinary mover', 'ordinary mover', 1, 5, 500, 70, 80, 'M', NULL);

UPDATE public.tasks SET deleted_at = '2026-12-11T12:00:00Z'
WHERE id = 'b3000000-0000-4000-8000-000000000001';
UPDATE public.tasks SET parent_id = NULL, stage = 1
WHERE id = 'b3000000-0000-4000-8000-000000000002';

INSERT INTO public.connections(
  id, project_id, source_id, target_id, title, description, deleted_at, updated_at, identity_version
) VALUES
  ('b4000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000001',
   'b3000000-0000-4000-8000-000000000001', 'b3000000-0000-4000-8000-000000000002',
   'edge', 'root child', '2026-12-11T12:00:00Z', '2026-12-11T12:00:00Z', 1),
  ('b4000000-0000-4000-8000-000000000002', 'b2000000-0000-4000-8000-000000000001',
   'b3000000-0000-4000-8000-000000000001', 'b3000000-0000-4000-8000-000000000003',
   'outside edge', 'root outside', '2026-12-11T12:00:00Z', '2026-12-11T12:00:00Z', 1);

INSERT INTO public.task_structure_operation_manifests(
  operation_id, owner_id, project_id, kind, request_digest, manifest_digest,
  member_count, connection_count, connection_manifest, status
) VALUES (
  'b5000000-0000-4000-8000-000000000001',
  'b1000000-0000-4000-8000-000000000001',
  'b2000000-0000-4000-8000-000000000001',
  'keep-children', repeat('a', 64), repeat('b', 64), 2, 2,
  jsonb_build_array(
    jsonb_build_object(
      'connection_id', 'b4000000-0000-4000-8000-000000000001',
      'pre_project_id', 'b2000000-0000-4000-8000-000000000001',
      'pre_source_id', 'b3000000-0000-4000-8000-000000000001',
      'pre_target_id', 'b3000000-0000-4000-8000-000000000002',
      'pre_title', 'edge', 'pre_description', 'root child',
      'pre_updated_at', '2026-12-11T11:59:00Z', 'pre_deleted_at', NULL, 'pre_identity_version', 1,
      'post_project_id', 'b2000000-0000-4000-8000-000000000001',
      'post_source_id', 'b3000000-0000-4000-8000-000000000001',
      'post_target_id', 'b3000000-0000-4000-8000-000000000002',
      'post_title', 'edge', 'post_description', 'root child',
      'post_updated_at', '2026-12-11T12:00:00Z', 'post_deleted_at', '2026-12-11T12:00:00Z',
      'post_identity_version', 1
    ),
    jsonb_build_object(
      'connection_id', 'b4000000-0000-4000-8000-000000000002',
      'pre_project_id', 'b2000000-0000-4000-8000-000000000001',
      'pre_source_id', 'b3000000-0000-4000-8000-000000000001',
      'pre_target_id', 'b3000000-0000-4000-8000-000000000003',
      'pre_title', 'outside edge', 'pre_description', 'root outside',
      'pre_updated_at', '2026-12-11T11:59:00Z', 'pre_deleted_at', NULL, 'pre_identity_version', 1,
      'post_project_id', 'b2000000-0000-4000-8000-000000000001',
      'post_source_id', 'b3000000-0000-4000-8000-000000000001',
      'post_target_id', 'b3000000-0000-4000-8000-000000000003',
      'post_title', 'outside edge', 'post_description', 'root outside',
      'post_updated_at', '2026-12-11T12:00:00Z', 'post_deleted_at', '2026-12-11T12:00:00Z',
      'post_identity_version', 1
    )
  ),
  'applied'
);

INSERT INTO public.task_structure_operation_members(
  operation_id, task_id, pre_structure_revision, post_structure_revision,
  pre_parent_id, pre_stage, pre_order, pre_rank, pre_x, pre_y, pre_short_id, pre_deleted_at, pre_parking_meta,
  post_parent_id, post_stage, post_order, post_rank, post_x, post_y, post_short_id, post_deleted_at, post_parking_meta
) VALUES
  ('b5000000-0000-4000-8000-000000000001', 'b3000000-0000-4000-8000-000000000001',
   0, 1, NULL, 1, 1, 100, 0, 0, 'R', NULL, NULL,
   NULL, 1, 1, 100, 0, 0, 'R', '2026-12-11T12:00:00Z', NULL),
  ('b5000000-0000-4000-8000-000000000001', 'b3000000-0000-4000-8000-000000000002',
   0, 1, 'b3000000-0000-4000-8000-000000000001', 2, 2, 200, 10, 20, 'C', NULL, NULL,
   NULL, 1, 2, 200, 10, 20, 'C', NULL, NULL);

-- No inference: an applied manifest without exact claims aborts validation and
-- leaves the claims table empty.
DO $unsettled$
BEGIN
  BEGIN
    PERFORM public.sync_validate_task_structure_lifecycle_claims();
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: unsettled applied manifest was accepted'
      USING ERRCODE = 'XX000';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE '%unsettled_applied_manifest%' THEN RAISE; END IF;
  END;
  IF EXISTS (SELECT 1 FROM public.task_structure_lifecycle_claims) THEN
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: validator inferred claims';
  END IF;
END;
$unsettled$;

-- Exact persisted claims are the only admission evidence. No postimage scan is
-- performed, so ordinary same-project child edits remain legal after admission.
INSERT INTO public.task_structure_lifecycle_claims(
  entity_type, entity_id, operation_id, owner_id, project_id
) VALUES
  ('task', 'b3000000-0000-4000-8000-000000000001', 'b5000000-0000-4000-8000-000000000001',
   'b1000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000001'),
  ('task', 'b3000000-0000-4000-8000-000000000002', 'b5000000-0000-4000-8000-000000000001',
   'b1000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000001'),
  ('connection', 'b4000000-0000-4000-8000-000000000001', 'b5000000-0000-4000-8000-000000000001',
   'b1000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000001'),
  ('connection', 'b4000000-0000-4000-8000-000000000002', 'b5000000-0000-4000-8000-000000000001',
   'b1000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000001');

DO $admitted$
DECLARE v_result JSONB;
BEGIN
  v_result := public.sync_validate_task_structure_lifecycle_claims();
  IF (v_result->>'pending_manifests')::INTEGER <> 1
     OR (v_result->>'claims')::BIGINT <> 4 THEN
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: unexpected validation %', v_result;
  END IF;
END;
$admitted$;

SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.projects SET owner_id = 'b1000000-0000-4000-8000-000000000002'
       WHERE id = 'b2000000-0000-4000-8000-000000000001'$sql$,
  'task_structure_owner_transfer_pending'
);

-- Promoted-child structural changes stay legal; the revisioned inverse, not the
-- claim fence, decides whether a later exact restore is still possible.
UPDATE public.tasks SET x = 11
WHERE id = 'b3000000-0000-4000-8000-000000000002';
DO $validation_after_edit$
BEGIN
  PERFORM pg_temp.expect_true(
    (public.sync_validate_task_structure_lifecycle_claims()->>'status') = 'ok',
    'ordinary structure edit changed claim admission semantics'
  );
END;
$validation_after_edit$;

-- Moving under a still-claimed deleted parent remains blocked.
SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.tasks SET parent_id = 'b3000000-0000-4000-8000-000000000001', stage = 2
       WHERE id = 'b3000000-0000-4000-8000-000000000002'$sql$,
  'task_structure_restore_pending'
);
-- An unclaimed task may not enter or leave a claimed parent's subtree.
SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.tasks SET parent_id = NULL, stage = 1
       WHERE id = 'b3000000-0000-4000-8000-000000000005'$sql$,
  'task_structure_restore_pending'
);
SELECT pg_temp.expect_true(
  (SELECT parent_id = 'b3000000-0000-4000-8000-000000000001'
   FROM public.tasks WHERE id = 'b3000000-0000-4000-8000-000000000005'),
  'blocked move out of a claimed subtree must preserve the parent'
);
SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.tasks SET parent_id = 'b3000000-0000-4000-8000-000000000001', stage = 2
       WHERE id = 'b3000000-0000-4000-8000-000000000006'$sql$,
  'task_structure_restore_pending'
);
SELECT pg_temp.expect_true(
  (SELECT parent_id IS NULL
   FROM public.tasks WHERE id = 'b3000000-0000-4000-8000-000000000006'),
  'blocked move into a claimed subtree must preserve the parent'
);
-- A parent change wholly outside claimed subtrees remains an ordinary edit.
UPDATE public.tasks SET parent_id = 'b3000000-0000-4000-8000-000000000003', stage = 2
WHERE id = 'b3000000-0000-4000-8000-000000000006';
UPDATE public.tasks SET parent_id = NULL, stage = 1
WHERE id = 'b3000000-0000-4000-8000-000000000006';
-- The trusted inverse path may replay the operation's own structure transition.
SELECT set_config('nanoflow.task_structure_lifecycle_bypass',
  'b5000000-0000-4000-8000-000000000001', true);
UPDATE public.tasks SET parent_id = 'b3000000-0000-4000-8000-000000000001', stage = 2
WHERE id = 'b3000000-0000-4000-8000-000000000002';
UPDATE public.tasks SET parent_id = NULL, stage = 1
WHERE id = 'b3000000-0000-4000-8000-000000000002';
SELECT set_config('nanoflow.task_structure_lifecycle_bypass', '', true);
-- A claimed child soft-delete is blocked when it would consume an incident
-- claimed connection, including an already-soft-deleted connection row.
SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.tasks SET deleted_at = '2026-12-11T12:03:00Z'
       WHERE id = 'b3000000-0000-4000-8000-000000000002'$sql$,
  'connection_structure_restore_pending'
);
SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.tasks SET project_id = 'b2000000-0000-4000-8000-000000000002'
       WHERE id = 'b3000000-0000-4000-8000-000000000002'$sql$,
  'task_structure_restore_pending'
);
SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.tasks SET id = 'b3000000-0000-4000-8000-000000000099'
       WHERE id = 'b3000000-0000-4000-8000-000000000002'$sql$,
  'task_structure_restore_pending'
);
SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.connections SET title = 'tampered'
       WHERE id = 'b4000000-0000-4000-8000-000000000001'$sql$,
  'connection_structure_restore_pending'
);
SELECT pg_temp.expect_pending_error(
  $sql$DELETE FROM public.connections WHERE id = 'b4000000-0000-4000-8000-000000000001'$sql$,
  'connection_structure_restore_pending'
);

-- The unclaimed endpoint is protected before task cascade/FK deletion.
SELECT pg_temp.expect_pending_error(
  $sql$DELETE FROM public.tasks WHERE id = 'b3000000-0000-4000-8000-000000000003'$sql$,
  'connection_structure_restore_pending'
);
SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.tasks SET deleted_at = '2026-12-11T12:05:00Z'
       WHERE id = 'b3000000-0000-4000-8000-000000000003'$sql$,
  'connection_structure_restore_pending'
);
SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.tasks SET project_id = 'b2000000-0000-4000-8000-000000000002'
       WHERE id = 'b3000000-0000-4000-8000-000000000003'$sql$,
  'connection_structure_restore_pending'
);

-- service_role is not the reviewed inverse owner and cannot spoof root fields.
SET LOCAL ROLE service_role;
SELECT set_config('nanoflow.task_structure_lifecycle_bypass',
  'b5000000-0000-4000-8000-000000000001', true);
DO $service_role_root_bypass$
BEGIN
  BEGIN
    UPDATE public.tasks SET x = 7
    WHERE id = 'b3000000-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: service_role root spoof was accepted'
      USING ERRCODE = 'XX000';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE '%task_structure_restore_pending%' THEN RAISE; END IF;
  END;
END;
$service_role_root_bypass$;
RESET ROLE;
SELECT set_config('nanoflow.task_structure_lifecycle_bypass', '', true);

-- Authenticated callers can set custom GUCs. The same marker must still fail
-- because trigger execution stays invoker and is not the reviewed table owner.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'b1000000-0000-4000-8000-000000000001', true),
       set_config('request.jwt.claims',
         '{"role":"authenticated","sub":"b1000000-0000-4000-8000-000000000001"}', true);
-- Ordinary authenticated same-project child edits are allowed.
UPDATE public.tasks SET x = 12
WHERE id = 'b3000000-0000-4000-8000-000000000002';
SELECT set_config('nanoflow.task_structure_lifecycle_bypass',
  'b5000000-0000-4000-8000-000000000001', true);
DO $untrusted_bypass$
BEGIN
  BEGIN
    UPDATE public.tasks
    SET project_id = 'b2000000-0000-4000-8000-000000000002'
    WHERE id = 'b3000000-0000-4000-8000-000000000002';
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: untrusted bypass was accepted'
      USING ERRCODE = 'XX000';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE '%task_structure_restore_pending%' THEN RAISE; END IF;
  END;
END;
$untrusted_bypass$;
RESET ROLE;
SELECT set_config('nanoflow.task_structure_lifecycle_bypass', '', true);

-- Only the trusted inverse owner context may use the exact operation marker.
SELECT set_config('nanoflow.task_structure_lifecycle_bypass',
  'b5000000-0000-4000-8000-000000000001', true);
UPDATE public.connections SET title = 'restore preview'
WHERE id = 'b4000000-0000-4000-8000-000000000001';
UPDATE public.connections SET title = 'edge'
WHERE id = 'b4000000-0000-4000-8000-000000000001';
SELECT set_config('nanoflow.task_structure_lifecycle_bypass', '', true);
SELECT pg_temp.expect_pending_error(
  $sql$UPDATE public.connections SET title = 'after reset'
       WHERE id = 'b4000000-0000-4000-8000-000000000001'$sql$,
  'connection_structure_restore_pending'
);

-- Terminal task-only history is excluded from pending-claim validation, and a
-- stray claim would be rejected rather than repaired or adopted.
INSERT INTO public.task_structure_operation_manifests(
  operation_id, owner_id, project_id, kind, request_digest, manifest_digest,
  member_count, connection_count, connection_manifest, status
) VALUES (
  'b5000000-0000-4000-8000-000000000003',
  'b1000000-0000-4000-8000-000000000001',
  'b2000000-0000-4000-8000-000000000003',
  'keep-children', repeat('c', 64), repeat('d', 64), 1, 0, '[]'::JSONB, 'applied'
);
INSERT INTO public.task_structure_task_only_restore_receipts(
  operation_id, owner_id, project_id, deleted_task_id, expected_deleted_at,
  restore_operation_id, request_digest, manifest_digest, restored_revision
) VALUES (
  'b5000000-0000-4000-8000-000000000003',
  'b1000000-0000-4000-8000-000000000001',
  'b2000000-0000-4000-8000-000000000003',
  'b3000000-0000-4000-8000-000000000004',
  '2026-12-11T12:00:00Z',
  'b5000000-0000-4000-8000-000000000007', repeat('e', 64), repeat('f', 64), 1
);
DO $terminal_validation$
DECLARE v_result JSONB;
BEGIN
  v_result := public.sync_validate_task_structure_lifecycle_claims();
  IF (v_result->>'pending_manifests')::INTEGER <> 1 THEN
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: terminal operation counted as pending';
  END IF;
END;
$terminal_validation$;

INSERT INTO public.task_structure_lifecycle_claims(
  entity_type, entity_id, operation_id, owner_id, project_id
) VALUES (
  'task', 'b3000000-0000-4000-8000-000000000004',
  'b5000000-0000-4000-8000-000000000003',
  'b1000000-0000-4000-8000-000000000001',
  'b2000000-0000-4000-8000-000000000003'
);
DO $terminal_claim_rejected$
BEGIN
  BEGIN
    PERFORM public.sync_validate_task_structure_lifecycle_claims();
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: terminal claim was accepted'
      USING ERRCODE = 'XX000';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM NOT LIKE '%terminal_or_orphan%' THEN RAISE; END IF;
  END;
END;
$terminal_claim_rejected$;
DELETE FROM public.task_structure_lifecycle_claims
WHERE operation_id = 'b5000000-0000-4000-8000-000000000003';

-- Owner transfer is allowed once no recoverable manifest blocks it.
UPDATE public.projects SET owner_id = 'b1000000-0000-4000-8000-000000000002'
WHERE id = 'b2000000-0000-4000-8000-000000000003';
SELECT pg_temp.expect_true(
  (SELECT owner_id = 'b1000000-0000-4000-8000-000000000002'
   FROM public.projects WHERE id = 'b2000000-0000-4000-8000-000000000003'),
  'terminal project owner transfer should remain allowed'
);

-- A trusted definer task upsert must reach the existing-row UPDATE path for a
-- live claimed child. batch_upsert_tasks writes with INSERT ... ON CONFLICT, and
-- PostgreSQL fires BEFORE INSERT before it resolves the conflict, so the fence
-- must admit only that exact candidate and let the UPDATE pass re-validate.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'b1000000-0000-4000-8000-000000000001', true),
       set_config('request.jwt.claims',
         '{"role":"authenticated","sub":"b1000000-0000-4000-8000-000000000001"}', true);
DO $rpc_claimed_child_update$
DECLARE
  v_before RECORD;
  v_after RECORD;
  v_result JSONB;
BEGIN
  SELECT * INTO v_before FROM public.tasks
  WHERE id = 'b3000000-0000-4000-8000-000000000002';

  v_result := public.sync_upsert_task(jsonb_build_object(
    'operation_id', 'b6000000-0000-4000-8000-000000000001',
    'protocol_version', 1,
    'base_updated_at', v_before.updated_at,
    'task', jsonb_build_object(
      'id', v_before.id,
      'project_id', v_before.project_id,
      'title', v_before.title,
      'content', 'claimed child text after rpc',
      'updated_at', v_before.updated_at,
      'stage', v_before.stage,
      'parent_id', v_before.parent_id,
      'parentId', v_before.parent_id,
      'order', v_before."order",
      'rank', v_before.rank,
      'status', 'active',
      'x', v_before.x,
      'y', v_before.y,
      'short_id', v_before.short_id,
      'write_intent', 'task_text_update'
    )
  ));
  IF v_result->>'status' IS DISTINCT FROM 'applied' THEN
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: claimed child RPC upsert failed: %', v_result;
  END IF;

  SELECT * INTO v_after FROM public.tasks
  WHERE id = 'b3000000-0000-4000-8000-000000000002';
  IF v_after.content IS DISTINCT FROM 'claimed child text after rpc'
     OR v_after.parent_id IS DISTINCT FROM v_before.parent_id
     OR v_after.stage IS DISTINCT FROM v_before.stage
     OR v_after.deleted_at IS DISTINCT FROM v_before.deleted_at THEN
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: claimed child RPC postimage mismatch';
  END IF;

  -- A structural RPC must reach the UPDATE fence after the INSERT candidate
  -- is admitted. Moving back under the claimed deleted parent is forbidden.
  BEGIN
    PERFORM public.sync_upsert_task(jsonb_build_object(
      'operation_id', 'b6000000-0000-4000-8000-000000000003',
      'protocol_version', 1,
      'base_updated_at', v_after.updated_at,
      'task', jsonb_build_object(
        'id', v_after.id,
        'project_id', v_after.project_id,
        'title', v_after.title,
        'content', v_after.content,
        'updated_at', v_after.updated_at,
        'stage', 2,
        'parent_id', 'b3000000-0000-4000-8000-000000000001',
        'parentId', 'b3000000-0000-4000-8000-000000000001',
        'order', v_after."order",
        'rank', v_after.rank,
        'x', v_after.x,
        'y', v_after.y,
        'short_id', v_after.short_id,
        'write_intent', 'task_structure_update'
      )
    ));
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: structural RPC bypassed the UPDATE fence'
      USING ERRCODE = 'XX000';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'task_structure_restore_pending' THEN RAISE; END IF;
  END;
  IF (SELECT parent_id FROM public.tasks WHERE id = v_after.id)
       IS DISTINCT FROM v_after.parent_id THEN
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: rejected structural RPC changed the parent';
  END IF;

  -- The same payload without a write intent still quarantines before writing.
  v_result := public.sync_upsert_task(jsonb_build_object(
    'operation_id', 'b6000000-0000-4000-8000-000000000002',
    'protocol_version', 1,
    'base_updated_at', v_after.updated_at,
    'task', jsonb_build_object(
      'id', v_after.id,
      'project_id', v_after.project_id,
      'title', v_after.title,
      'content', 'claimed child text without intent',
      'updated_at', v_after.updated_at,
      'stage', v_after.stage,
      'parent_id', v_after.parent_id,
      'parentId', v_after.parent_id,
      'order', v_after."order",
      'rank', v_after.rank,
      'status', 'active',
      'x', v_after.x,
      'y', v_after.y,
      'short_id', v_after.short_id
    )
  ));
  IF v_result->>'status' IS DISTINCT FROM 'quarantined'
     OR v_result->>'reason' IS DISTINCT FROM 'task_write_intent_required' THEN
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: missing intent no longer quarantines: %', v_result;
  END IF;
  IF (SELECT content FROM public.tasks WHERE id = v_after.id)
       IS DISTINCT FROM 'claimed child text after rpc' THEN
    RAISE EXCEPTION 'TASK_STRUCTURE_CLAIM_ASSERT: quarantined write mutated the task';
  END IF;
END;
$rpc_claimed_child_update$;

-- The same INSERT shape outside the trusted definer path stays fenced even
-- though a live row exists; only the UPDATE trigger may admit it.
SELECT pg_temp.expect_pending_error(
  $sql$INSERT INTO public.tasks(id, project_id, title, content, stage, "order", rank, x, y, short_id)
       VALUES ('b3000000-0000-4000-8000-000000000002', 'b2000000-0000-4000-8000-000000000001',
               'direct insert', 'direct insert', 1, 2, 200, 10, 20, 'C')$sql$,
  'task_structure_restore_pending'
);
-- Resurrection of the claimed deleted root cannot enter through INSERT either.
SELECT pg_temp.expect_pending_error(
  $sql$INSERT INTO public.tasks(id, project_id, title, content, stage, "order", rank, x, y, short_id)
       VALUES ('b3000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000001',
               'resurrect', 'resurrect', 1, 1, 100, 0, 0, 'R')$sql$,
  'task_structure_restore_pending'
);
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true),
       set_config('request.jwt.claims', '', true);

ROLLBACK;
