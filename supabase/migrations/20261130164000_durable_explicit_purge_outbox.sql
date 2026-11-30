-- Make explicit task purge durable: delete the task rows and enqueue the
-- attachment cleanup jobs in the same transaction. The cleanup-job trigger
-- writes the retirement proof before the transaction commits, so a client
-- crash after the RPC cannot leave Storage objects without a durable cleanup
-- intent. The returned attachment_paths remain for the existing client path.

CREATE OR REPLACE FUNCTION public.purge_tasks_v3(
  p_project_id uuid,
  p_task_ids uuid[]
)
RETURNS purge_result
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  result purge_result;
  v_owner_id uuid;
  task_record record;
  v_paths text[];
  v_all_paths text[] := ARRAY[]::text[];
  v_jobs jsonb := '[]'::jsonb;
  path text;
  current_user_id uuid;
  rate_limit_record record;
  max_calls_per_minute CONSTANT integer := 10;
  max_tasks_per_call CONSTANT integer := 100;
BEGIN
  result.purged_count := 0;
  result.attachment_paths := ARRAY[]::text[];
  current_user_id := auth.uid();

  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'p_project_id is required';
  END IF;

  IF p_task_ids IS NULL OR array_length(p_task_ids, 1) IS NULL THEN
    RETURN result;
  END IF;

  IF array_length(p_task_ids, 1) > max_tasks_per_call THEN
    RAISE EXCEPTION 'Too many tasks in single request. Maximum: %', max_tasks_per_call;
  END IF;

  INSERT INTO public.purge_rate_limits (user_id, call_count, window_start)
  VALUES (current_user_id, 1, now())
  ON CONFLICT (user_id) DO UPDATE SET
    call_count = CASE
      WHEN purge_rate_limits.window_start < now() - interval '1 minute'
      THEN 1
      ELSE purge_rate_limits.call_count + 1
    END,
    window_start = CASE
      WHEN purge_rate_limits.window_start < now() - interval '1 minute'
      THEN now()
      ELSE purge_rate_limits.window_start
    END
  RETURNING call_count INTO rate_limit_record;

  IF rate_limit_record.call_count > max_calls_per_minute THEN
    RAISE EXCEPTION 'Rate limit exceeded. Maximum % calls per minute', max_calls_per_minute;
  END IF;

  IF NOT public.user_has_project_access(p_project_id) THEN
    RAISE EXCEPTION 'not authorized';
  END IF;

  SELECT p.owner_id INTO v_owner_id
  FROM public.projects p
  WHERE p.id = p_project_id;

  IF v_owner_id IS NULL THEN
    RAISE EXCEPTION 'project not found';
  END IF;

  FOR task_record IN
    SELECT t.id AS task_id, t.attachments
    FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
    FOR UPDATE OF t
  LOOP
    v_paths := public.attachment_object_paths(
      v_owner_id,
      p_project_id,
      task_record.task_id,
      task_record.attachments,
      false
    );

    IF cardinality(v_paths) > 0 THEN
      FOR path IN
        SELECT object_path
        FROM (SELECT DISTINCT unnest(v_paths) AS object_path) AS ordered_paths
        ORDER BY object_path COLLATE "C"
      LOOP
        PERFORM pg_advisory_xact_lock(
          hashtextextended('nanoflow:attachment:attachments:' || path, 0)
        );
      END LOOP;

      v_all_paths := v_all_paths || v_paths;
      SELECT v_jobs || COALESCE(jsonb_agg(jsonb_build_object(
        'object_path', paths.object_path,
        'owner_id', v_owner_id,
        'project_id', p_project_id,
        'task_id', task_record.task_id
      )), '[]'::jsonb)
        INTO v_jobs
      FROM (SELECT DISTINCT unnest(v_paths) AS object_path) AS paths;
    END IF;
  END LOOP;

  INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
  SELECT purge_scope.task_id, p_project_id, now(), auth.uid()
  FROM (
    SELECT candidate.task_id
    FROM (
      SELECT t.id AS task_id
      FROM public.tasks t
      WHERE t.project_id = p_project_id
        AND t.id = ANY(p_task_ids)

      UNION

      SELECT tt.task_id
      FROM public.task_tombstones tt
      WHERE tt.project_id = p_project_id
        AND tt.task_id = ANY(p_task_ids)
    ) AS candidate
  ) AS purge_scope
  ON CONFLICT (task_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  INSERT INTO public.connection_tombstones (connection_id, project_id, deleted_at, deleted_by)
  SELECT c.id, c.project_id, now(), auth.uid()
  FROM public.connections c
  WHERE c.project_id = p_project_id
    AND (c.source_id = ANY(p_task_ids) OR c.target_id = ANY(p_task_ids))
  ON CONFLICT (connection_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  DELETE FROM public.connections c
  WHERE c.project_id = p_project_id
    AND (c.source_id = ANY(p_task_ids) OR c.target_id = ANY(p_task_ids));

  WITH del AS (
    DELETE FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
    RETURNING t.id
  )
  SELECT count(*) INTO result.purged_count FROM del;

  IF jsonb_array_length(v_jobs) > 0 THEN
    INSERT INTO public.attachment_cleanup_jobs (
      bucket, object_path, owner_id, project_id, task_id
    )
    SELECT 'attachments',
      jobs.value->>'object_path',
      (jobs.value->>'owner_id')::uuid,
      (jobs.value->>'project_id')::uuid,
      (jobs.value->>'task_id')::uuid
    FROM jsonb_array_elements(v_jobs) AS jobs(value)
    ON CONFLICT (bucket, object_path) DO NOTHING;
  END IF;

  result.attachment_paths := COALESCE(v_all_paths, ARRAY[]::text[]);
  RETURN result;
END;
$$;

COMMENT ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) IS
  'Permanently deletes tasks and durably enqueues attachment cleanup jobs before returning.';
