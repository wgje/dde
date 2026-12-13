BEGIN;

DO $retention$
DECLARE
  v_owner UUID := gen_random_uuid();
  v_project UUID := gen_random_uuid();
  v_operation UUID := gen_random_uuid();
  v_claimed_task UUID := gen_random_uuid();
  v_claimed_endpoint UUID := gen_random_uuid();
  v_ordinary_task UUID := gen_random_uuid();
  v_first UUID := gen_random_uuid();
  v_second UUID := gen_random_uuid();
  v_claimed_connection UUID := gen_random_uuid();
  v_ordinary_connection UUID := gen_random_uuid();
  v_expired TIMESTAMPTZ := now() - interval '31 days';
BEGIN
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS roles(role_name)
    WHERE has_table_privilege(roles.role_name, 'public.task_structure_lifecycle_claims', 'SELECT')
       OR has_function_privilege(roles.role_name, 'public.cleanup_old_deleted_tasks()', 'EXECUTE')
       OR has_function_privilege(roles.role_name, 'public.cleanup_old_deleted_connections()', 'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'retention unexpectedly expanded role access';
  END IF;
  INSERT INTO auth.users(id) VALUES (v_owner);
  INSERT INTO public.projects(id, owner_id, title) VALUES (v_project, v_owner, 'Structure retention fixture');
  INSERT INTO public.tasks(id, project_id, title, deleted_at)
  VALUES (v_claimed_task, v_project, 'Claimed', NULL),
         (v_claimed_endpoint, v_project, 'Claimed endpoint', NULL),
         (v_ordinary_task, v_project, 'Ordinary expired', NULL),
         (v_first, v_project, 'First live endpoint', NULL),
         (v_second, v_project, 'Second live endpoint', NULL);
  INSERT INTO public.connections(id, project_id, source_id, target_id, title)
  VALUES (v_claimed_connection, v_project, v_claimed_task, v_claimed_endpoint, 'Claimed relation'),
         (v_ordinary_connection, v_project, v_first, v_second, 'Ordinary expired relation');
  UPDATE public.tasks SET deleted_at = v_expired WHERE id IN (v_claimed_task, v_claimed_endpoint, v_ordinary_task);
  UPDATE public.connections SET deleted_at = v_expired WHERE id = v_ordinary_connection;

  INSERT INTO public.task_structure_operation_manifests(
    operation_id, owner_id, project_id, kind, request_digest, manifest_digest, member_count, status
  ) VALUES (v_operation, v_owner, v_project, 'keep-children', repeat('a', 64), repeat('b', 64), 1, 'applied');
  INSERT INTO public.task_structure_lifecycle_claims(entity_type, entity_id, operation_id, owner_id, project_id)
  VALUES ('task', v_claimed_task, v_operation, v_owner, v_project),
         ('connection', v_claimed_connection, v_operation, v_owner, v_project);

  IF public.cleanup_old_deleted_tasks() <> 1 OR public.cleanup_old_deleted_connections() <> 1 THEN
    RAISE EXCEPTION 'retention did not finish both ordinary cleanup batches';
  END IF;
  IF (SELECT count(*) FROM public.tasks WHERE id IN (v_claimed_task, v_claimed_endpoint)) <> 2
     OR NOT EXISTS (SELECT 1 FROM public.connections WHERE id = v_claimed_connection AND deleted_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.task_tombstones WHERE task_id IN (v_claimed_task, v_claimed_endpoint))
     OR EXISTS (SELECT 1 FROM public.connection_tombstones WHERE connection_id = v_claimed_connection) THEN
    RAISE EXCEPTION 'retention consumed recovery evidence';
  END IF;
  IF EXISTS (SELECT 1 FROM public.tasks WHERE id = v_ordinary_task)
     OR EXISTS (SELECT 1 FROM public.connections WHERE id = v_ordinary_connection)
     OR NOT EXISTS (SELECT 1 FROM public.task_tombstones WHERE task_id = v_ordinary_task)
     OR NOT EXISTS (SELECT 1 FROM public.connection_tombstones WHERE connection_id = v_ordinary_connection) THEN
    RAISE EXCEPTION 'retention did not tombstone ordinary rows before removal';
  END IF;
END;
$retention$;

ROLLBACK;
