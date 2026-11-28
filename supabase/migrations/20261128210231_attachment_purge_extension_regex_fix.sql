-- Repair the escaped dot regression in the immutable attachment generation purge path.
-- The live preimage is the reviewed generation migration body; drift fails closed.
DO $guard$
DECLARE
  v_definition TEXT;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_definition
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'purge_tasks_v3'
    AND pg_get_function_identity_arguments(p.oid) = 'p_project_id uuid, p_task_ids uuid[]';

  IF v_definition IS NULL OR md5(v_definition) <> '16a7613700b09414a54a2d2683f3bec0' THEN
    RAISE EXCEPTION 'purge_tasks_v3 differs from the reviewed attachment-generation preimage';
  END IF;
END;
$guard$;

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
  attachment jsonb;
  attachment_paths text[] := ARRAY[]::text[];
  file_ext text;
  object_id text;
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

  FOR task_record IN
    SELECT t.id AS task_id, t.attachments
    FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
      AND t.attachments IS NOT NULL
      AND jsonb_array_length(t.attachments) > 0
  LOOP
    FOR attachment IN SELECT * FROM jsonb_array_elements(task_record.attachments)
    LOOP
      file_ext := COALESCE(
        NULLIF(SUBSTRING((attachment->>'name') FROM '\.([^.]+)$'), ''),
        'bin'
      );

      object_id := attachment->>'id';
      IF attachment ? 'storageGeneration' THEN
        IF jsonb_typeof(attachment->'storageGeneration') IS DISTINCT FROM 'string'
          OR (attachment->>'storageGeneration') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
          RAISE EXCEPTION 'invalid attachment storage generation';
        END IF;
        object_id := object_id || '--' || (attachment->>'storageGeneration');
      END IF;

      attachment_paths := array_append(
        attachment_paths,
        v_owner_id::text || '/' ||
        p_project_id::text || '/' ||
        task_record.task_id::text || '/' ||
        object_id || '.' || file_ext
      );

      IF attachment->>'thumbnailUrl' IS NOT NULL THEN
        attachment_paths := array_append(
          attachment_paths,
          v_owner_id::text || '/' ||
          p_project_id::text || '/' ||
          task_record.task_id::text || '/' ||
          object_id || '_thumb.webp'
        );
      END IF;
    END LOOP;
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

  result.attachment_paths := COALESCE(attachment_paths, ARRAY[]::text[]);
  RETURN result;
END;
$$;
