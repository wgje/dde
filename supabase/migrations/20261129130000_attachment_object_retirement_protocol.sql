-- Every attachment incarnation that enters deletion remains retired permanently.
-- No Storage metadata is changed here. Object operations continue through Storage API.
-- Deploy callers before enabling cleanup; old clients fail closed at restrictive RLS.
CREATE TABLE IF NOT EXISTS public.attachment_object_retirements (
  bucket text NOT NULL DEFAULT 'attachments' CHECK (bucket = 'attachments'),
  object_path text NOT NULL CHECK (length(object_path) BETWEEN 1 AND 1024),
  owner_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  operation_id text NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 255),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 160),
  retired_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket, object_path),
  CHECK (object_path LIKE owner_id::text || '/' || project_id::text || '/' || task_id::text || '/%')
);
ALTER TABLE public.attachment_object_retirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_object_retirements FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.attachment_object_retirements FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.attachment_object_retirements TO service_role;
DROP POLICY IF EXISTS attachment_retirements_service_read ON public.attachment_object_retirements;
CREATE POLICY attachment_retirements_service_read ON public.attachment_object_retirements
  FOR SELECT TO service_role USING (true);
COMMENT ON TABLE public.attachment_object_retirements IS
  'Permanent owner-scoped retirement proof. No TTL or completion deletion; it prevents path reuse by stale clients/workers.';

-- Match the browser path builder exactly; legacy objects omit storageGeneration.
CREATE OR REPLACE FUNCTION public.attachment_object_paths(
  p_owner_id uuid, p_project_id uuid, p_task_id uuid, p_attachments jsonb,
  p_active_only boolean DEFAULT false
) RETURNS text[] LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER
SET search_path = pg_catalog AS $paths$
DECLARE
  a jsonb;
  paths text[] := ARRAY[]::text[];
  object_id text;
  file_ext text;
BEGIN
  IF p_attachments IS NULL OR p_attachments = 'null'::jsonb THEN RETURN paths; END IF;
  IF jsonb_typeof(p_attachments) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'attachment metadata must be an array' USING ERRCODE = '22023';
  END IF;
  IF p_owner_id IS NULL OR p_project_id IS NULL OR p_task_id IS NULL THEN
    RAISE EXCEPTION 'attachment path owner/project/task required' USING ERRCODE = '22023';
  END IF;
  FOR a IN SELECT value FROM jsonb_array_elements(p_attachments) LOOP
    IF jsonb_typeof(a) IS DISTINCT FROM 'object'
      OR jsonb_typeof(a->'id') IS DISTINCT FROM 'string'
      OR jsonb_typeof(a->'name') IS DISTINCT FROM 'string'
      OR length(a->>'id') NOT BETWEEN 1 AND 255
      OR (a->>'id') !~ '^[a-zA-Z0-9_-]+$' THEN
      RAISE EXCEPTION 'invalid attachment path identity' USING ERRCODE = '22023';
    END IF;
    IF a ? 'deletedAt' AND a->'deletedAt' <> 'null'::jsonb
      AND jsonb_typeof(a->'deletedAt') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'invalid attachment deletion timestamp' USING ERRCODE = '22023';
    END IF;
    IF p_active_only AND nullif(a->>'deletedAt', '') IS NOT NULL THEN CONTINUE; END IF;
    object_id := a->>'id';
    IF a ? 'storageGeneration' THEN
      IF jsonb_typeof(a->'storageGeneration') IS DISTINCT FROM 'string'
        OR (a->>'storageGeneration') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'invalid attachment storage generation' USING ERRCODE = '22023';
      END IF;
      object_id := object_id || '--' || (a->>'storageGeneration');
    END IF;
    file_ext := regexp_replace(a->>'name', '^.*[.]', '');
    IF file_ext = '' THEN file_ext := 'bin'; END IF;
    -- chr(92) avoids the SQL E-string/regex double-escape boundary for backslash.
    file_ext := translate(regexp_replace(file_ext, '[.]{2,}', '', 'g'), '/' || chr(92) || '<>:"|?*', '');
    file_ext := regexp_replace(file_ext, '[' || chr(1) || '-' || chr(31) || ']', '', 'g');
    -- ECMAScript String.trim whitespace; btrim(text) alone only removes ASCII space.
    file_ext := btrim(file_ext,
      chr(9)||chr(10)||chr(11)||chr(12)||chr(13)||chr(32)||chr(160)||chr(5760)||
      chr(8192)||chr(8193)||chr(8194)||chr(8195)||chr(8196)||chr(8197)||chr(8198)||
      chr(8199)||chr(8200)||chr(8201)||chr(8202)||chr(8232)||chr(8233)||
      chr(8239)||chr(8287)||chr(12288)||chr(65279));
    IF length(file_ext) NOT BETWEEN 1 AND 255 OR file_ext !~ '^[a-zA-Z0-9_-]+$' THEN
      RAISE EXCEPTION 'invalid attachment storage extension' USING ERRCODE = '22023';
    END IF;
    paths := array_append(paths, p_owner_id::text || '/' || p_project_id::text || '/' || p_task_id::text || '/' || object_id || '.' || file_ext);
    IF nullif(a->>'thumbnailUrl', '') IS NOT NULL THEN
      paths := array_append(paths, p_owner_id::text || '/' || p_project_id::text || '/' || p_task_id::text || '/' || object_id || '_thumb.webp');
    END IF;
  END LOOP;
  RETURN paths;
END;
$paths$;
REVOKE ALL ON FUNCTION public.attachment_object_paths(uuid,uuid,uuid,jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role;


-- Patch only the reviewed attachment-path loop; preserve owner/CAS/tombstone logic and ACL.
DO $purge_paths$
DECLARE
  definition text;
  old_loop text := $old_loop$  FOR task_record IN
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
$old_loop$;
  new_loop text := $new_loop$  FOR task_record IN
    SELECT t.id AS task_id, t.attachments
    FROM public.tasks t
    WHERE t.project_id = p_project_id AND t.id = ANY(p_task_ids)
  LOOP
    attachment_paths := attachment_paths || public.attachment_object_paths(
      v_owner_id, p_project_id, task_record.task_id, task_record.attachments, false
    );
  END LOOP;
$new_loop$;
BEGIN
  SELECT pg_get_functiondef(to_regprocedure('public.purge_tasks_v3(uuid,uuid[])')) INTO definition;
  IF definition IS NULL THEN RAISE EXCEPTION 'purge_tasks_v3 prerequisite missing'; END IF;
  IF strpos(definition, old_loop) > 0 THEN
    EXECUTE replace(definition, old_loop, new_loop);
  ELSIF strpos(definition, new_loop) = 0 THEN
    RAISE EXCEPTION 'purge_tasks_v3 attachment-path preimage changed; review before applying';
  END IF;
END;
$purge_paths$;

-- Private core is callable only from trusted definer functions/triggers. The public
-- wrapper authenticates first; outbox INSERT is already service-role only.
CREATE OR REPLACE FUNCTION public.retire_attachment_objects_internal(
  p_owner_id uuid, p_objects jsonb, p_reason text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $retire$
DECLARE
  target record;
  path text;
  v_project_id uuid;
  v_task_id uuid;
  existing_owner uuid;
  persisted_operation_id text;
  existing_paths text[] := ARRAY[]::text[];
  result_objects jsonb := '[]'::jsonb;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'attachment retirement requires READ COMMITTED isolation' USING ERRCODE = '25000';
  END IF;
  IF p_owner_id IS NULL OR jsonb_typeof(p_objects) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_objects) NOT BETWEEN 1 AND 100
    OR p_reason IS NULL OR length(p_reason) NOT BETWEEN 1 AND 160 THEN
    RAISE EXCEPTION 'invalid attachment retirement request' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_objects) AS e(value)
    WHERE jsonb_typeof(value) IS DISTINCT FROM 'object'
      OR jsonb_typeof(value->'object_path') IS DISTINCT FROM 'string'
      OR jsonb_typeof(value->'operation_id') IS DISTINCT FROM 'string'
      OR length(value->>'operation_id') NOT BETWEEN 1 AND 255
      OR length(value->>'object_path') NOT BETWEEN 1 AND 1024
      OR value->>'object_path' !~ '^[0-9a-fA-F-]{36}/[0-9a-fA-F-]{36}/[0-9a-fA-F-]{36}/[a-zA-Z0-9_-]+[.][a-zA-Z0-9_-]+$'
      OR split_part(value->>'object_path','/',1) IS DISTINCT FROM p_owner_id::text
  ) THEN
    RAISE EXCEPTION 'invalid attachment retirement identity' USING ERRCODE = '22023';
  END IF;
  -- Metadata writes acquire the same locks. Never lock a task row after these locks.
  -- One retirement RPC acquires its own path set in byte-stable order. A multirow
  -- metadata/cleanup transaction can still form a lock cycle: PostgreSQL aborts
  -- one whole transaction, so callers retain the cleanup intent and retry.
  FOR path IN SELECT object_path FROM (SELECT DISTINCT value->>'object_path' AS object_path FROM jsonb_array_elements(p_objects)) AS ordered_paths ORDER BY object_path COLLATE "C" LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('nanoflow:attachment:attachments:' || path, 0));
  END LOOP;
  FOR target IN SELECT value FROM jsonb_array_elements(p_objects) LOOP
    path := target.value->>'object_path';
    v_project_id := split_part(path,'/',2)::uuid;
    v_task_id := split_part(path,'/',3)::uuid;
    SELECT p.owner_id INTO existing_owner FROM public.projects AS p WHERE p.id = v_project_id;
    IF FOUND AND existing_owner IS DISTINCT FROM p_owner_id THEN
      RETURN jsonb_build_object('status','unauthorized');
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.tasks AS t JOIN public.projects AS p ON p.id = t.project_id
      WHERE t.id = v_task_id AND t.project_id = v_project_id
        AND path = ANY(public.attachment_object_paths(p.owner_id,t.project_id,t.id,t.attachments,true))
    ) THEN
      RETURN jsonb_build_object('status','referenced');
    END IF;
    IF EXISTS (SELECT 1 FROM public.attachment_object_retirements AS r
      WHERE r.bucket = 'attachments' AND r.object_path = path
        AND (r.owner_id <> p_owner_id OR r.project_id <> v_project_id OR r.task_id <> v_task_id)) THEN
      RAISE EXCEPTION 'retirement identity conflict' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM public.attachment_object_retirements AS r
      WHERE r.bucket = 'attachments' AND r.object_path = path) THEN
      existing_paths := array_append(existing_paths, path);
    END IF;
  END LOOP;
  INSERT INTO public.attachment_object_retirements(bucket,object_path,owner_id,project_id,task_id,operation_id,reason)
    SELECT 'attachments',value->>'object_path',p_owner_id,
      split_part(value->>'object_path','/',2)::uuid,split_part(value->>'object_path','/',3)::uuid,
      value->>'operation_id',p_reason
    FROM jsonb_array_elements(p_objects)
    ON CONFLICT (bucket,object_path) DO NOTHING;
  -- Return the durable row, not the caller's requested operation id. A previous
  -- retirement is a valid path proof, but its persisted identity must remain visible.
  FOR target IN SELECT value FROM jsonb_array_elements(p_objects) LOOP
    path := target.value->>'object_path';
    SELECT r.operation_id INTO persisted_operation_id
    FROM public.attachment_object_retirements AS r
    WHERE r.bucket = 'attachments' AND r.object_path = path;
    IF persisted_operation_id IS NULL THEN
      RAISE EXCEPTION 'attachment retirement receipt missing durable row' USING ERRCODE = 'XX000';
    END IF;
    result_objects := result_objects || jsonb_build_array(jsonb_build_object(
      'path', path,
      'operationId', persisted_operation_id,
      'status', CASE WHEN path = ANY(existing_paths) THEN 'already-retired' ELSE 'retired' END
    ));
  END LOOP;
  RETURN jsonb_build_object('status','retired','ownerId',p_owner_id,'objects',result_objects);
END;
$retire$;
REVOKE ALL ON FUNCTION public.retire_attachment_objects_internal(uuid,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.retire_attachment_objects(p_owner_id uuid,p_objects jsonb,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $rpc$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' AND (auth.uid() IS NULL OR auth.uid() IS DISTINCT FROM p_owner_id) THEN
    RETURN jsonb_build_object('status','unauthorized');
  END IF;
  RETURN public.retire_attachment_objects_internal(p_owner_id,p_objects,p_reason);
END;
$rpc$;
REVOKE ALL ON FUNCTION public.retire_attachment_objects(uuid,jsonb,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retire_attachment_objects(uuid,jsonb,text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.guard_retired_task_attachment_paths()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $guard$
DECLARE
  owner_id uuid;
  path text;
  paths text[];
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'attachment retirement requires READ COMMITTED isolation' USING ERRCODE = '25000';
  END IF;
  SELECT p.owner_id INTO owner_id FROM public.projects AS p WHERE p.id = NEW.project_id;
  paths := public.attachment_object_paths(owner_id,NEW.project_id,NEW.id,NEW.attachments,true);
  FOR path IN SELECT object_path FROM (SELECT DISTINCT unnest(paths) AS object_path) AS ordered_paths ORDER BY object_path COLLATE "C" LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('nanoflow:attachment:attachments:' || path, 0));
    IF EXISTS (SELECT 1 FROM public.attachment_object_retirements AS r
      WHERE r.bucket = 'attachments' AND r.object_path = path) THEN
      RAISE EXCEPTION 'attachment object path is retired; upload a new generation and preserve the local copy'
        USING ERRCODE = '23514', CONSTRAINT = 'attachment_object_path_retired';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION public.guard_retired_task_attachment_paths() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS guard_retired_task_attachment_paths ON public.tasks;
CREATE TRIGGER guard_retired_task_attachment_paths BEFORE INSERT OR UPDATE OF attachments,project_id,id ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.guard_retired_task_attachment_paths();

CREATE OR REPLACE FUNCTION public.retire_attachment_cleanup_job_path()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $outbox$
DECLARE outcome jsonb;
BEGIN
  outcome := public.retire_attachment_objects_internal(NEW.owner_id,
    jsonb_build_array(jsonb_build_object('object_path',NEW.object_path,
      'operation_id','cloud-cleanup:' || md5(NEW.bucket || ':' || NEW.object_path))), 'cloud-cleanup');
  IF outcome->>'status' NOT IN ('retired', 'already-retired') THEN
    RAISE EXCEPTION 'attachment cleanup refused: object remains referenced' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$outbox$;
REVOKE ALL ON FUNCTION public.retire_attachment_cleanup_job_path() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS retire_attachment_cleanup_job_path ON public.attachment_cleanup_jobs;
CREATE TRIGGER retire_attachment_cleanup_job_path BEFORE INSERT ON public.attachment_cleanup_jobs
  FOR EACH ROW EXECUTE FUNCTION public.retire_attachment_cleanup_job_path();

-- Existing durable jobs may have been issued by older workers. Preserve a permanent
-- proof before changing RLS; refuse this migration if any such path is active again.
DO $backfill$
DECLARE batch record; outcome jsonb;
BEGIN
  FOR batch IN
    SELECT owner_id, batch_no, jsonb_agg(jsonb_build_object('object_path',object_path,
      'operation_id','existing-cleanup:' || md5(bucket || ':' || object_path)) ORDER BY object_path COLLATE "C") AS objects
    FROM (
      SELECT jobs.*, (row_number() OVER (PARTITION BY owner_id ORDER BY object_path COLLATE "C") - 1) / 100 AS batch_no
      FROM public.attachment_cleanup_jobs AS jobs
    ) AS bounded_jobs
    GROUP BY owner_id, batch_no ORDER BY owner_id, batch_no
  LOOP
    outcome := public.retire_attachment_objects_internal(batch.owner_id,batch.objects,'existing-cloud-cleanup');
    IF outcome->>'status' NOT IN ('retired', 'already-retired') THEN
      RAISE EXCEPTION 'pending cleanup paths are referenced; preserve objects and review before release';
    END IF;
  END LOOP;
END;
$backfill$;

CREATE OR REPLACE FUNCTION public.attachment_object_upload_allowed(p_bucket text,p_path text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $upload$
BEGIN
  IF p_bucket IS DISTINCT FROM 'attachments' THEN RETURN true; END IF;
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'attachment retirement requires READ COMMITTED isolation' USING ERRCODE = '25000';
  END IF;
  IF auth.uid() IS NULL OR split_part(p_path,'/',1) IS DISTINCT FROM auth.uid()::text THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('nanoflow:attachment:attachments:' || p_path, 0));
  RETURN NOT EXISTS(SELECT 1 FROM public.attachment_object_retirements WHERE bucket = p_bucket AND object_path = p_path);
END;
$upload$;
CREATE OR REPLACE FUNCTION public.attachment_object_delete_allowed(p_bucket text,p_path text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $delete$
  SELECT p_bucket IS DISTINCT FROM 'attachments' OR (
    auth.uid() IS NOT NULL AND split_part(p_path,'/',1) = auth.uid()::text
    AND EXISTS(SELECT 1 FROM public.attachment_object_retirements
      WHERE bucket = p_bucket AND object_path = p_path AND owner_id = auth.uid())
  );
$delete$;
REVOKE ALL ON FUNCTION public.attachment_object_upload_allowed(text,text),public.attachment_object_delete_allowed(text,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.attachment_object_upload_allowed(text,text),public.attachment_object_delete_allowed(text,text) TO authenticated;

-- Restrictive predicates compose with existing owner policies; other buckets retain
-- their existing behavior. Service-role callers still must use retire-before-remove.
DROP POLICY IF EXISTS attachment_objects_insert_not_retired ON storage.objects;
CREATE POLICY attachment_objects_insert_not_retired ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (public.attachment_object_upload_allowed(bucket_id,name));
DROP POLICY IF EXISTS attachment_objects_update_not_retired ON storage.objects;
CREATE POLICY attachment_objects_update_not_retired ON storage.objects AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (public.attachment_object_upload_allowed(bucket_id,name))
  WITH CHECK (public.attachment_object_upload_allowed(bucket_id,name));
DROP POLICY IF EXISTS attachment_objects_delete_requires_retirement ON storage.objects;
CREATE POLICY attachment_objects_delete_requires_retirement ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated
  USING (public.attachment_object_delete_allowed(bucket_id,name));


-- Retention convergence: never physically delete a task before every attachment
-- incarnation has a durable retirement row and a cleanup job. This override is
-- intentionally after the retirement trigger so fresh-init and incremental replay
-- share the same fail-closed path.
CREATE OR REPLACE FUNCTION public.cleanup_old_deleted_tasks()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted_count INTEGER := 0;
  v_attachment_job_count INTEGER := 0;
  task_record RECORD;
  connection_record RECORD;
  attachment_path TEXT;
  attachment_paths TEXT[];
BEGIN
  FOR task_record IN
    SELECT tasks.id AS task_id,
      tasks.project_id,
      projects.owner_id,
      tasks.attachments
    FROM public.tasks AS tasks
    JOIN public.projects AS projects ON projects.id = tasks.project_id
    WHERE tasks.deleted_at IS NOT NULL
      AND tasks.deleted_at < NOW() - INTERVAL '30 days'
    ORDER BY tasks.deleted_at ASC, tasks.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF tasks SKIP LOCKED
  LOOP
    attachment_paths := public.attachment_object_paths(
      task_record.owner_id,
      task_record.project_id,
      task_record.task_id,
      task_record.attachments,
      false
    );

    -- Match the retirement RPC lock order before changing task metadata. If a
    -- restore/upload transaction wins the row or path lock, this transaction
    -- aborts or waits; it never proceeds with an unproven Storage deletion.
    FOR attachment_path IN
      SELECT object_path
      FROM (SELECT DISTINCT unnest(attachment_paths) AS object_path) AS ordered_paths
      ORDER BY object_path COLLATE "C"
    LOOP
      PERFORM pg_advisory_xact_lock(
        hashtextextended('nanoflow:attachment:attachments:' || attachment_path, 0)
      );
    END LOOP;

    IF cardinality(attachment_paths) > 0 THEN
      -- Clear the deleted row's metadata only while its task row is locked. The
      -- cleanup-job trigger then sees no live reference and writes permanent
      -- retirement proof before the task row can be removed.
      UPDATE public.tasks
      SET attachments = NULL
      WHERE id = task_record.task_id;

      INSERT INTO public.attachment_cleanup_jobs (
        bucket, object_path, owner_id, project_id, task_id
      )
      SELECT 'attachments', paths.object_path,
        task_record.owner_id, task_record.project_id, task_record.task_id
      FROM unnest(attachment_paths) AS paths(object_path)
      ON CONFLICT (bucket, object_path) DO NOTHING;
      v_attachment_job_count := v_attachment_job_count + cardinality(attachment_paths);
    END IF;

    INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
    VALUES (task_record.task_id, task_record.project_id, NOW(), NULL)
    ON CONFLICT (task_id) DO UPDATE SET
      project_id = EXCLUDED.project_id,
      deleted_at = EXCLUDED.deleted_at,
      deleted_by = EXCLUDED.deleted_by;

    FOR connection_record IN
      SELECT connections.id AS connection_id, connections.project_id
      FROM public.connections AS connections
      WHERE connections.project_id = task_record.project_id
        AND (connections.source_id = task_record.task_id
          OR connections.target_id = task_record.task_id)
      FOR UPDATE
    LOOP
      INSERT INTO public.connection_tombstones (
        connection_id, project_id, deleted_at, deleted_by
      )
      VALUES (connection_record.connection_id, connection_record.project_id, NOW(), NULL)
      ON CONFLICT (connection_id) DO UPDATE SET
        project_id = EXCLUDED.project_id,
        deleted_at = EXCLUDED.deleted_at,
        deleted_by = EXCLUDED.deleted_by;
      DELETE FROM public.connections WHERE id = connection_record.connection_id;
    END LOOP;

    DELETE FROM public.tasks WHERE id = task_record.task_id;
    v_deleted_count := v_deleted_count + 1;
  END LOOP;

  IF v_deleted_count > 0 THEN
    INSERT INTO public.cleanup_logs (type, details)
    VALUES ('deleted_tasks_cleanup', jsonb_build_object(
      'deleted_count', v_deleted_count,
      'attachment_job_count', v_attachment_job_count,
      'cleanup_time', NOW(),
      'mode', 'bounded_retire_attachment_jobs_then_delete'
    ));
  END IF;

  RETURN v_deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_deleted_tasks()
  FROM PUBLIC, anon, authenticated, service_role;
