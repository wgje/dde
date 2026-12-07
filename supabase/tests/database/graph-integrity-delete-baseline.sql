-- SYNTHETIC SANDBOX ONLY. Creates synthetic auth.users and commits graph fixtures.
-- The caller owns/reset/stops the isolated Supabase-profile sandbox afterwards.
-- Run once before the migration (the committed-parent-purge assertion must fail),
-- reset/replay the reviewed schema, apply the migration, then rerun this file.
-- Public seams: purge_tasks_v3, cleanup_old_deleted_tasks, sync_delete_project,
-- authenticated table writes, actual FK actions, audit rows and JSON export/readback.
BEGIN;
SET LOCAL TIME ZONE 'UTC';
CREATE TEMP TABLE graph_integrity_exports (
  task_id uuid PRIMARY KEY,
  row_payload jsonb NOT NULL
) ON COMMIT PRESERVE ROWS;

DO $graph_setup_and_purge$
DECLARE
  v_owner constant uuid := '90c00100-0000-4000-8000-000000000001';
  v_project constant uuid := '90c00100-0000-4000-8000-000000000100';
  v_parent constant uuid := '90c00100-0000-4000-8000-000000000200';
  v_live constant uuid := '90c00100-0000-4000-8000-000000000201';
  v_child constant uuid := '90c00100-0000-4000-8000-000000000202';
  v_result public.purge_result;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner), ('90c00100-0000-4000-8000-000000000002');
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  INSERT INTO public.projects(id, owner_id, title) VALUES
    (v_project, v_owner, 'synthetic graph integrity'),
    ('90c00100-0000-4000-8000-000000000101', '90c00100-0000-4000-8000-000000000002', 'synthetic other owner');
  INSERT INTO public.tasks(id, project_id, title, content, deleted_at) VALUES
    (v_parent, v_project, 'ordinary parent', 'parent evidence', NULL),
    ('90c00100-0000-4000-8000-000000000203', v_project, 'retained parent', 'retained parent evidence', NULL),
    ('90c00100-0000-4000-8000-000000000205', v_project, 'cron parent one', 'cron parent one evidence', now() - interval '31 days'),
    ('90c00100-0000-4000-8000-000000000206', v_project, 'cron parent two', 'cron parent two evidence', now() - interval '32 days');
  INSERT INTO public.tasks(id, project_id, parent_id, title, content, deleted_at, updated_at) VALUES
    (v_live, v_project, v_parent, 'live child', 'live body remains exact', NULL, '2026-11-20T00:00:00Z'),
    (v_child, v_project, v_parent, 'tombstoned child', E'保留正文\nline two: "quoted"', now(), '2026-11-20T00:00:00Z'),
    ('90c00100-0000-4000-8000-000000000204', v_project, '90c00100-0000-4000-8000-000000000203', 'protected child', 'protected original body', now(), '2026-11-20T00:00:00Z'),
    ('90c00100-0000-4000-8000-000000000207', v_project, '90c00100-0000-4000-8000-000000000205', 'cron child one', 'cron body one', now(), '2026-11-20T00:00:00Z'),
    ('90c00100-0000-4000-8000-000000000208', v_project, '90c00100-0000-4000-8000-000000000206', 'cron child two', 'cron body two', now(), '2026-11-20T00:00:00Z');
  INSERT INTO public.task_tombstones(task_id, project_id, deleted_by)
    SELECT id, project_id, v_owner FROM public.tasks
    WHERE id IN (v_child, '90c00100-0000-4000-8000-000000000204',
      '90c00100-0000-4000-8000-000000000207', '90c00100-0000-4000-8000-000000000208');
  INSERT INTO graph_integrity_exports(task_id, row_payload)
    SELECT id, to_jsonb(t) FROM public.tasks t WHERE project_id = v_project;
  v_result := public.purge_tasks_v3(v_project, ARRAY[v_parent]);
  IF v_result.purged_count IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'parent purge did not delete exactly one parent: %', v_result;
  END IF;
END;
$graph_setup_and_purge$;
COMMIT;

-- Deliberately assert after a real COMMIT: convalidated=true did not catch the bug.
BEGIN;
SET LOCAL TIME ZONE 'UTC';
DO $committed_graph_readback$
DECLARE
  v_child constant uuid := '90c00100-0000-4000-8000-000000000202';
  v_before jsonb;
  v_after jsonb;
  v_export jsonb;
  v_restored public.tasks%ROWTYPE;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.tasks c LEFT JOIN public.tasks p ON p.id = c.parent_id AND p.project_id = c.project_id
    WHERE c.project_id = '90c00100-0000-4000-8000-000000000100' AND c.parent_id IS NOT NULL AND p.id IS NULL
  ) THEN
    RAISE EXCEPTION 'committed parent purge left a dangling child';
  END IF;
  SELECT row_payload INTO STRICT v_before FROM graph_integrity_exports WHERE task_id = v_child;
  SELECT to_jsonb(t) INTO STRICT v_after FROM public.tasks t WHERE t.id = v_child;
  IF (v_after - 'parent_id' - 'updated_at' - 'structure_revision') IS DISTINCT FROM (v_before - 'parent_id' - 'updated_at' - 'structure_revision')
    OR v_after->>'parent_id' IS NOT NULL OR v_after->>'deleted_at' IS NULL
    OR (v_after->>'updated_at')::timestamptz < (v_before->>'updated_at')::timestamptz
  THEN
    RAISE EXCEPTION 'FK maintenance changed tombstoned child business evidence';
  END IF;
  IF (SELECT parent_id FROM public.tasks WHERE id = '90c00100-0000-4000-8000-000000000201') IS NOT NULL THEN
    RAISE EXCEPTION 'ordinary live child was not detached';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.task_change_audit a WHERE a.task_id = v_child AND a.op = 'UPDATE'
      AND a.old_parent_id = '90c00100-0000-4000-8000-000000000200' AND a.new_parent_id IS NULL
      AND a.old_content = v_before->>'content' AND a.new_content = v_before->>'content'
      AND a.old_deleted_at IS NOT DISTINCT FROM a.new_deleted_at
      AND a.old_record->>'content' = v_before->>'content'
      AND a.new_updated_at >= a.old_updated_at
  ) THEN
    RAISE EXCEPTION 'FK maintenance lost before/after audit evidence';
  END IF;
  -- Serialize and restore the current record by original ID; retain full content.
  v_export := v_after;
  SELECT * INTO STRICT v_restored FROM jsonb_populate_record(NULL::public.tasks, v_export);
  IF v_restored.id IS DISTINCT FROM v_child OR v_restored.content IS DISTINCT FROM E'保留正文\nline two: "quoted"'
    OR v_restored.parent_id IS NOT NULL OR v_restored.deleted_at IS NULL THEN
    RAISE EXCEPTION 'export/restore changed task identity, content or deletion state';
  END IF;
  RAISE NOTICE 'PASS committed partial purge: zero dangling children, exact content and audited before/after';
END;
$committed_graph_readback$;

SELECT set_config('request.jwt.claim.sub', '90c00100-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"90c00100-0000-4000-8000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $client_write_fences$
DECLARE
  v_child constant uuid := '90c00100-0000-4000-8000-000000000204';
  v_rows integer;
BEGIN
  -- User-settable values cannot establish an internal-write privilege.
  PERFORM set_config('app.allow_tombstone_writes', 'true', true);
  PERFORM set_config('app.internal_fk_maintenance', 'true', true);
  UPDATE public.tasks SET parent_id = NULL, updated_at = '2099-01-01T00:00:00Z' WHERE id = v_child;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN RAISE EXCEPTION 'client detached a tombstoned child while its parent still exists'; END IF;
  UPDATE public.tasks SET content = 'forged content' WHERE id = v_child;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN RAISE EXCEPTION 'client modified tombstoned content'; END IF;
  UPDATE public.tasks SET deleted_at = NULL WHERE id = v_child;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN RAISE EXCEPTION 'client cleared tombstone deletion state'; END IF;
  UPDATE public.tasks SET project_id = '90c00100-0000-4000-8000-000000000101', parent_id = NULL WHERE id = v_child;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN RAISE EXCEPTION 'client moved tombstoned task across projects'; END IF;
  UPDATE public.tasks SET id = '90c00100-0000-4000-8000-000000000299' WHERE id = v_child;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN RAISE EXCEPTION 'client changed tombstoned task identity'; END IF;
  INSERT INTO public.tasks(id, project_id, title, content)
    VALUES ('90c00100-0000-4000-8000-000000000200', '90c00100-0000-4000-8000-000000000100', 'resurrection', 'old client body');
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN RAISE EXCEPTION 'client resurrected a purged parent'; END IF;
END;
$client_write_fences$;
RESET ROLE;

DO $cron_partial_batch$
DECLARE v_deleted integer;
BEGIN
  v_deleted := public.cleanup_old_deleted_tasks();
  IF v_deleted < 2 OR EXISTS (SELECT 1 FROM public.tasks WHERE id IN (
    '90c00100-0000-4000-8000-000000000205', '90c00100-0000-4000-8000-000000000206')) THEN
    RAISE EXCEPTION 'cron did not purge both expired parents';
  END IF;
  IF (SELECT count(*) FROM public.tasks WHERE id IN (
    '90c00100-0000-4000-8000-000000000207', '90c00100-0000-4000-8000-000000000208')
      AND parent_id IS NULL AND deleted_at IS NOT NULL AND content IN ('cron body one', 'cron body two')) <> 2 THEN
    RAISE EXCEPTION 'cron batch lost or failed to detach recent tombstoned children';
  END IF;
END;
$cron_partial_batch$;
COMMIT;

BEGIN;
SET LOCAL TIME ZONE 'UTC';
DO $baseline_and_rpc_contract$
DECLARE
  v_owner constant uuid := '90c00100-0000-4000-8000-000000000001';
  v_project constant uuid := '90c00100-0000-4000-8000-000000000110';
  v_task constant uuid := '90c00100-0000-4000-8000-000000000210';
  v_baseline constant timestamptz := '2026-11-30T12:34:56.123456Z';
  v_case jsonb;
  v_cases jsonb := '[{}, {"base_updated_at":null}, {"base_updated_at":""}, {"base_updated_at":"   "},
    {"base_updated_at":42}, {"base_updated_at":false}, {"base_updated_at":[]}, {"base_updated_at":{}},
    {"base_updated_at":"infinity"}, {"base_updated_at":"-infinity"}, {"base_updated_at":"NaN"},
    {"base_updated_at":"not-a-date"}, {"base_updated_at":"now"}, {"base_updated_at":"2026-11-30"},
    {"base_updated_at":"2026-11-30T12:34:56"}, {"base_updated_at":"2026-02-30T00:00:00Z"},
    {"base_updated_at":"999999-12-31T00:00:00Z"}, {"base_updated_at":"2026-11-30T12:34:56+99:00"}]'::jsonb;
  v_payload jsonb;
  v_result jsonb;
  v_repeat jsonb;
  v_protocol integer;
  v_epoch bigint;
  v_index integer := 0;
  v_noop_project uuid;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  SELECT coalesce(min_protocol_version, 1), coalesce(deployment_epoch, 0) INTO v_protocol, v_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  INSERT INTO public.projects(id, owner_id, title, updated_at) VALUES (v_project, v_owner, 'baseline protected', v_baseline);
  INSERT INTO public.tasks(id, project_id, title, content) VALUES (v_task, v_project, 'baseline child', 'baseline child body');
  FOR v_case IN SELECT value FROM jsonb_array_elements(v_cases) LOOP
    v_index := v_index + 1;
    v_payload := jsonb_build_object('operation_id', ('90c00100-0000-4000-8100-' || lpad(v_index::text, 12, '0'))::uuid,
      'project_id', v_project, 'protocol_version', coalesce(v_protocol, 1), 'deployment_epoch', coalesce(v_epoch, 0)) || v_case;
    v_result := public.sync_delete_project(v_payload);
    IF v_result->>'status' IS DISTINCT FROM 'remote-newer'
      OR v_result->>'reason' IS DISTINCT FROM (CASE WHEN v_index <= 4 THEN 'missing_base_updated_at' ELSE 'invalid_base_updated_at' END) THEN
      RAISE EXCEPTION 'unsafe baseline did not return a handled rejection: case %, result %', v_case, v_result;
    END IF;
    IF EXISTS (SELECT 1 FROM public.projects WHERE id = v_project AND (deleted_at IS NOT NULL OR updated_at <> v_baseline))
      OR EXISTS (SELECT 1 FROM public.tasks WHERE id = v_task AND (deleted_at IS NOT NULL OR content <> 'baseline child body')) THEN
      RAISE EXCEPTION 'unsafe baseline mutated project or child';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.sync_operation_log WHERE operation_id = (v_payload->>'operation_id')::uuid
      AND result_payload = v_result AND reject_reason = v_result->>'reason') THEN
      RAISE EXCEPTION 'baseline rejection lost durable result evidence';
    END IF;
    v_repeat := public.sync_delete_project(v_payload);
    IF v_repeat IS DISTINCT FROM v_result THEN RAISE EXCEPTION 'same rejected operation did not replay exactly'; END IF;
  END LOOP;
  v_repeat := public.sync_delete_project(jsonb_set(v_payload, '{base_updated_at}', to_jsonb(v_baseline)));
  IF v_repeat->>'status' IS DISTINCT FROM 'unauthorized' OR v_repeat->>'reason' IS DISTINCT FROM 'operation_id_payload_mismatch' THEN
    RAISE EXCEPTION 'changed baseline replay bypassed the rejected operation receipt: %', v_repeat;
  END IF;
  v_payload := jsonb_build_object('operation_id', '90c00100-0000-4000-8200-000000000001'::uuid,
    'project_id', v_project, 'protocol_version', coalesce(v_protocol, 1), 'deployment_epoch', coalesce(v_epoch, 0),
    'base_updated_at', '2026-11-29T12:34:56.123456Z');
  v_result := public.sync_delete_project(v_payload);
  IF v_result->>'status' IS DISTINCT FROM 'remote-newer' OR v_result->>'reason' IS DISTINCT FROM 'cas_mismatch' THEN
    RAISE EXCEPTION 'stale valid baseline no longer retains CAS protection: %', v_result;
  END IF;
  v_payload := jsonb_set(v_payload, '{operation_id}', '"90c00100-0000-4000-8200-000000000002"');
  v_payload := jsonb_set(v_payload, '{base_updated_at}', to_jsonb(v_baseline));
  v_result := public.sync_delete_project(v_payload);
  IF v_result->>'status' IS DISTINCT FROM 'applied' OR NOT EXISTS (SELECT 1 FROM public.projects WHERE id = v_project AND deleted_at IS NOT NULL)
    OR NOT EXISTS (SELECT 1 FROM public.tasks WHERE id = v_task AND deleted_at IS NOT NULL AND content = 'baseline child body') THEN
    RAISE EXCEPTION 'matching baseline did not soft-delete project and preserve child body: %', v_result;
  END IF;
  -- Already-deleted and absent projects are safe no-ops even with unusable input.
  FOR v_case IN SELECT value FROM jsonb_array_elements(
    '[{}, {"base_updated_at":null}, {"base_updated_at":""}, {"base_updated_at":"infinity"}, {"base_updated_at":"not-a-date"}]'::jsonb)
  LOOP
    FOREACH v_noop_project IN ARRAY ARRAY[v_project, '90c00100-0000-4000-8000-000000000199'::uuid] LOOP
      v_index := v_index + 1;
      v_payload := jsonb_build_object('operation_id', ('90c00100-0000-4000-8300-' || lpad(v_index::text, 12, '0'))::uuid,
        'project_id', v_noop_project, 'protocol_version', coalesce(v_protocol, 1), 'deployment_epoch', coalesce(v_epoch, 0)) || v_case;
      v_result := public.sync_delete_project(v_payload);
      IF v_result->>'status' IS DISTINCT FROM 'applied' THEN RAISE EXCEPTION 'deleted/absent project lost no-op behavior: %', v_result; END IF;
      IF v_noop_project <> v_project AND (v_result->>'deleted_count')::integer IS DISTINCT FROM 0 THEN
        RAISE EXCEPTION 'absent project lost zero-deletion count: %', v_result;
      END IF;
    END LOOP;
  END LOOP;
  v_payload := jsonb_set(v_payload, '{operation_id}', '"90c00100-0000-4000-8200-000000000005"');
  v_payload := jsonb_set(v_payload, '{project_id}', '"90c00100-0000-4000-8000-000000000101"');
  v_result := public.sync_delete_project(v_payload);
  IF v_result->>'status' IS DISTINCT FROM 'unauthorized' OR v_result->>'reason' IS DISTINCT FROM 'project_not_owned' THEN
    RAISE EXCEPTION 'invalid baseline bypassed project ownership: %', v_result;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.tasks c LEFT JOIN public.tasks p ON p.id = c.parent_id AND p.project_id = c.project_id
    WHERE c.project_id = '90c00100-0000-4000-8000-000000000100' AND c.parent_id IS NOT NULL AND p.id IS NULL
  ) THEN RAISE EXCEPTION 'committed cron batch left dangling children'; END IF;
  IF to_regclass('public.idx_tasks_id_project_id') IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'public.uq_tasks_id_project_id'::regclass
      AND indisunique AND indisvalid AND indisready) THEN
    RAISE EXCEPTION 'duplicate-index removal did not preserve the valid unique FK target';
  END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE conname IN (
    'tasks_parent_project_fkey', 'connections_source_project_fkey', 'connections_target_project_fkey')
    AND conindid = 'public.uq_tasks_id_project_id'::regclass AND convalidated) <> 3 THEN
    RAISE EXCEPTION 'same-project FK index dependencies changed';
  END IF;
  IF has_function_privilege('authenticated', 'public.sync_delete_project__unguarded_20260628(jsonb)', 'EXECUTE')
    OR has_function_privilege('service_role', 'public.sync_delete_project__unguarded_20260628(jsonb)', 'EXECUTE')
    OR has_function_privilege('anon', 'public.sync_delete_project(jsonb)', 'EXECUTE')
    OR NOT has_function_privilege('authenticated', 'public.sync_delete_project(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'project-delete wrapper/helper privilege boundary changed';
  END IF;
  RAISE NOTICE 'PASS project baseline: 18 unusable inputs, exact replay, stale/matching CAS, safe no-ops, owner/ACL/index evidence';
END;
$baseline_and_rpc_contract$;
ROLLBACK;
