-- Durable attachment restore holds. No TTL and no automatic release.
-- This forward-only migration adds a server-visible hold fence to the existing
-- attachment retirement chokepoint. It does not restore, upload, delete, or
-- rewrite any Storage object. A present Storage metadata row never proves that
-- object bytes are complete.
--
-- Client contract:
--   acquire_attachment_restore_hold(owner, run, tasks) -> held + object_present
--   read_attachment_restore_hold(owner, run?, page_size, cursor) -> bounded read
-- Release is deliberately not implemented in this migration. A hold remains
-- durable across browser/session crashes and is discoverable by owner scope.

CREATE TABLE IF NOT EXISTS public.attachment_restore_runs (
  owner_id uuid NOT NULL,
  restore_run_id uuid NOT NULL,
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'holding'
    CHECK (state IN ('holding', 'released')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  PRIMARY KEY (owner_id, restore_run_id),
  CHECK ((state = 'released') = (released_at IS NOT NULL))
);

ALTER TABLE public.attachment_restore_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_restore_runs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.attachment_restore_runs FROM PUBLIC, anon, authenticated, service_role;


CREATE INDEX IF NOT EXISTS idx_attachment_restore_runs_owner_created
  ON public.attachment_restore_runs (owner_id, created_at, restore_run_id);

CREATE TABLE IF NOT EXISTS public.attachment_object_restore_holds (
  owner_id uuid NOT NULL,
  restore_run_id uuid NOT NULL,
  bucket text NOT NULL DEFAULT 'attachments' CHECK (bucket = 'attachments'),
  object_path text NOT NULL CHECK (length(object_path) BETWEEN 1 AND 1024),
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  held_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, restore_run_id, bucket, object_path),
  FOREIGN KEY (owner_id, restore_run_id)
    REFERENCES public.attachment_restore_runs (owner_id, restore_run_id),
  CHECK (object_path LIKE owner_id::text || '/' || project_id::text || '/' || task_id::text || '/%')
);

ALTER TABLE public.attachment_object_restore_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_object_restore_holds FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.attachment_object_restore_holds FROM PUBLIC, anon, authenticated, service_role;


CREATE INDEX IF NOT EXISTS idx_attachment_object_restore_holds_path
  ON public.attachment_object_restore_holds (bucket, object_path, owner_id, restore_run_id);
CREATE INDEX IF NOT EXISTS idx_attachment_object_restore_holds_run
  ON public.attachment_object_restore_holds (owner_id, restore_run_id, object_path);
CREATE INDEX IF NOT EXISTS idx_attachment_object_restore_holds_task
  ON public.attachment_object_restore_holds (project_id, task_id);

COMMENT ON TABLE public.attachment_restore_runs IS
  'Durable owner-scoped restore runs. No TTL. A holding run is discoverable until an explicit future release receipt exists.';
COMMENT ON TABLE public.attachment_object_restore_holds IS
  'Durable path holds keyed by owner/run/path. Multiple runs may hold the same path. A run only appends holds; acquire never deletes or replaces existing holds.';

-- Private helper: derive paths with the existing resolver so source and
-- evidenced thumbnail paths share one owner/project/task identity contract.
CREATE OR REPLACE FUNCTION public.attachment_restore_hold_paths(
  p_owner_id uuid,
  p_tasks jsonb
) RETURNS TABLE(
  object_path text,
  project_id uuid,
  task_id uuid
) LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS $paths$
DECLARE
  target record;
  path text;
  paths text[];
BEGIN
  IF p_owner_id IS NULL OR jsonb_typeof(p_tasks) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_tasks) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid attachment restore hold task batch' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_tasks) AS e(value)
    WHERE jsonb_typeof(value) IS DISTINCT FROM 'object'
      OR jsonb_typeof(value->'id') IS DISTINCT FROM 'string'
      OR jsonb_typeof(value->'projectId') IS DISTINCT FROM 'string'
      OR jsonb_typeof(value->'attachments') IS DISTINCT FROM 'array'
      OR (value->>'id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR (value->>'projectId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) THEN
    RAISE EXCEPTION 'invalid attachment restore hold task identity' USING ERRCODE = '22023';
  END IF;

  FOR target IN SELECT value FROM jsonb_array_elements(p_tasks) LOOP
    paths := public.attachment_object_paths(
      p_owner_id,
      (target.value->>'projectId')::uuid,
      (target.value->>'id')::uuid,
      target.value->'attachments',
      true
    );
    FOR path IN SELECT candidate.object_path
      FROM (SELECT DISTINCT unnest(paths) AS object_path) AS candidate
      ORDER BY candidate.object_path COLLATE "C"
    LOOP
      IF path IS NULL OR length(path) NOT BETWEEN 1 AND 1024
        OR split_part(path,'/',1) IS DISTINCT FROM p_owner_id::text THEN
        RAISE EXCEPTION 'derived attachment hold path owner mismatch' USING ERRCODE = '22023';
      END IF;
      object_path := path;
      project_id := (target.value->>'projectId')::uuid;
      task_id := (target.value->>'id')::uuid;
      RETURN NEXT;
    END LOOP;
  END LOOP;
END;
$paths$;
REVOKE ALL ON FUNCTION public.attachment_restore_hold_paths(uuid,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.acquire_attachment_restore_hold(
  p_owner_id uuid,
  p_restore_run_id uuid,
  p_tasks jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $acquire$
DECLARE
  target record;
  path text;
  v_state text;
  v_project_id uuid;
  v_task_id uuid;
  v_existing_owner uuid;
  v_retired_paths text[] := ARRAY[]::text[];
  v_paths text[] := ARRAY[]::text[];
  v_unique_paths text[];
  v_objects jsonb := '[]'::jsonb;
  v_present boolean;
  v_hold_digest text;
  v_count integer;
  v_missing integer;
  v_digest text;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'attachment restore hold requires READ COMMITTED isolation' USING ERRCODE = '25000';
  END IF;
  IF p_owner_id IS NULL OR p_restore_run_id IS NULL
    OR jsonb_typeof(p_tasks) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_tasks) > 100 THEN
    RAISE EXCEPTION 'invalid attachment restore hold request' USING ERRCODE = '22023';
  END IF;
  IF auth.role() IS DISTINCT FROM 'service_role'
    AND (auth.uid() IS NULL OR auth.uid() IS DISTINCT FROM p_owner_id) THEN
    RETURN jsonb_build_object('status','unauthorized','run_id',p_restore_run_id,
      'reason','owner_auth_mismatch');
  END IF;
  IF jsonb_array_length(p_tasks) = 0 THEN
    RETURN jsonb_build_object('status','not-required','run_id',p_restore_run_id,
      'object_count',0,'missing_count',0,'objects','[]'::jsonb);
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_tasks) AS candidate(value)
    WHERE jsonb_typeof(candidate.value) IS DISTINCT FROM 'object'
      OR jsonb_typeof(candidate.value->'id') IS DISTINCT FROM 'string'
      OR jsonb_typeof(candidate.value->'projectId') IS DISTINCT FROM 'string'
      OR jsonb_typeof(candidate.value->'attachments') IS DISTINCT FROM 'array'
      OR (candidate.value->>'id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR (candidate.value->>'projectId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) THEN
    RAISE EXCEPTION 'invalid attachment restore hold task identity' USING ERRCODE = '22023';
  END IF;

  -- restore_run_id is global across owners. Serialize on the bare run id and
  -- reject a cross-owner collision before creating or reading an owner row.
  PERFORM pg_advisory_xact_lock(
    hashtext('attachment_restore_hold_run'),
    hashtext(p_restore_run_id::text)
  );
  IF EXISTS (
    SELECT 1 FROM public.attachment_restore_runs
    WHERE restore_run_id = p_restore_run_id AND owner_id IS DISTINCT FROM p_owner_id
  ) THEN
    RETURN jsonb_build_object('status','unauthorized','run_id',p_restore_run_id,
      'reason','restore_run_owner_mismatch');
  END IF;

  SELECT state INTO v_state
  FROM public.attachment_restore_runs
  WHERE owner_id = p_owner_id AND restore_run_id = p_restore_run_id;
  IF FOUND AND v_state = 'released' THEN
    RETURN jsonb_build_object('status','released','run_id',p_restore_run_id,
      'reason','restore_run_released');
  END IF;

  -- Every operation that can remove or update task attachment metadata uses
  -- the same task advisory key order. Acquire takes these before path locks.
  FOR target IN
    SELECT ordered.project_id, ordered.task_id
    FROM (
      SELECT DISTINCT
        (raw.value->>'projectId')::uuid AS project_id,
        (raw.value->>'id')::uuid AS task_id
      FROM jsonb_array_elements(p_tasks) AS raw(value)
    ) AS ordered
    ORDER BY ordered.project_id::text COLLATE "C", ordered.task_id::text COLLATE "C"
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'nanoflow:attachment:restore-task:' || target.project_id::text || ':' || target.task_id::text,
      0
    ));
  END LOOP;

  -- Validate every project/task identity before writing a run or hold. A task
  -- that exists in a foreign project is a hard identity conflict.
  FOR target IN SELECT * FROM public.attachment_restore_hold_paths(p_owner_id,p_tasks) LOOP
    path := target.object_path;
    v_project_id := target.project_id;
    v_task_id := target.task_id;
    v_paths := array_append(v_paths, path);

    SELECT p.owner_id INTO v_existing_owner
    FROM public.projects AS p WHERE p.id = v_project_id;
    IF FOUND AND v_existing_owner IS DISTINCT FROM p_owner_id THEN
      RETURN jsonb_build_object('status','unauthorized','run_id',p_restore_run_id,
        'reason','project_owner_mismatch','object_path',path);
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.tasks AS t
      WHERE t.id = v_task_id
        AND (
          t.project_id IS DISTINCT FROM v_project_id
          OR EXISTS (
            SELECT 1 FROM public.projects AS p
            WHERE p.id=t.project_id AND p.owner_id IS DISTINCT FROM p_owner_id
          )
        )
    ) THEN
      RETURN jsonb_build_object('status','unauthorized','run_id',p_restore_run_id,
        'reason','task_project_mismatch','object_path',path);
    END IF;

  END LOOP;

  SELECT coalesce(array_agg(dedup.object_path ORDER BY dedup.object_path COLLATE "C"), ARRAY[]::text[])
    INTO v_unique_paths
  FROM (
    SELECT DISTINCT unnest(v_paths) AS object_path
  ) AS dedup;
  IF cardinality(v_unique_paths) > 100 THEN
    RAISE EXCEPTION 'attachment restore hold path batch exceeds 100' USING ERRCODE = '22023';
  END IF;
  IF cardinality(v_unique_paths) = 0 THEN
    RETURN jsonb_build_object('status','not-required','run_id',p_restore_run_id,
      'object_count',0,'missing_count',0,'objects','[]'::jsonb);
  END IF;

  -- Same lock key and byte-stable order as retirement and cleanup.
  FOR path IN SELECT p FROM unnest(v_unique_paths) AS p ORDER BY p COLLATE "C" LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('nanoflow:attachment:attachments:' || path, 0));
  END LOOP;

  FOR path IN SELECT p FROM unnest(v_unique_paths) AS p ORDER BY p COLLATE "C" LOOP
    IF EXISTS (
      SELECT 1 FROM public.attachment_object_retirements AS r
      WHERE r.bucket = 'attachments' AND r.object_path = path
    ) THEN
      v_retired_paths := array_append(v_retired_paths, path);
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.attachment_object_restore_holds AS h
      WHERE h.bucket = 'attachments' AND h.object_path = path
        AND h.owner_id IS DISTINCT FROM p_owner_id
    ) THEN
      RETURN jsonb_build_object('status','unauthorized','run_id',p_restore_run_id,
        'reason','hold_owner_mismatch','object_path',path);
    END IF;
  END LOOP;

  IF cardinality(v_retired_paths) > 0 THEN
    RETURN jsonb_build_object('status','retired','run_id',p_restore_run_id,
      'retired_paths',to_jsonb(v_retired_paths));
  END IF;

  -- A held run is append-only. A different payload can add paths but can never
  -- remove or replace prior holds. This is intentionally not a "same batch
  -- digest" requirement: retries may be split into client batches.
  INSERT INTO public.attachment_restore_runs(owner_id,restore_run_id,payload_digest,state)
  SELECT p_owner_id,p_restore_run_id,encode(extensions.digest('', 'sha256'),'hex'),'holding'
  WHERE NOT EXISTS (
    SELECT 1 FROM public.attachment_restore_runs
    WHERE owner_id=p_owner_id AND restore_run_id=p_restore_run_id
  );

  INSERT INTO public.attachment_object_restore_holds(
    owner_id,restore_run_id,bucket,object_path,project_id,task_id
  )
  SELECT p_owner_id,p_restore_run_id,'attachments' ,held.e, split_part(held.e,'/',2)::uuid,split_part(held.e,'/',3)::uuid
  FROM unnest(v_unique_paths) AS held(e)
  ON CONFLICT (owner_id,restore_run_id,bucket,object_path) DO NOTHING;

  SELECT count(*),
    encode(extensions.digest(coalesce(string_agg(object_path,E'\n' ORDER BY object_path COLLATE "C"),''),'sha256'),'hex')
    INTO v_count,v_hold_digest
  FROM public.attachment_object_restore_holds
  WHERE owner_id=p_owner_id AND restore_run_id=p_restore_run_id;
  UPDATE public.attachment_restore_runs
  SET payload_digest=v_hold_digest, updated_at=now()
  WHERE owner_id=p_owner_id AND restore_run_id=p_restore_run_id;

  -- Return the whole run, not just this request batch: the run is append-only and
  -- the client must be able to compare one cumulative digest/count after retries.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'object_path', held.object_path,
      'project_id', held.project_id,
      'task_id', held.task_id,
      'object_present', EXISTS(
        SELECT 1 FROM storage.objects AS o
        WHERE o.bucket_id = 'attachments' AND o.name COLLATE "C" = held.object_path COLLATE "C"
      )
    ) ORDER BY held.object_path COLLATE "C"),'[]'::jsonb)
    INTO v_objects
  FROM public.attachment_object_restore_holds AS held
  WHERE held.owner_id=p_owner_id AND held.restore_run_id=p_restore_run_id;

  SELECT count(*) INTO v_missing
  FROM jsonb_array_elements(v_objects) AS o
  WHERE NOT coalesce((o->>'object_present')::boolean,false);

  RETURN jsonb_build_object(
    'status','held',
    'run_id',p_restore_run_id,
    'payload_digest',v_hold_digest,
    'object_count',v_count,
    'missing_count',v_missing,
    'objects',v_objects
  );
END;
$acquire$;
REVOKE ALL ON FUNCTION public.acquire_attachment_restore_hold(uuid,uuid,jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acquire_attachment_restore_hold(uuid,uuid,jsonb)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.read_attachment_restore_hold(
  p_owner_id uuid,
  p_restore_run_id uuid DEFAULT NULL,
  p_page_size integer DEFAULT 100,
  p_cursor text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS $read$
DECLARE
  v_page integer := least(greatest(coalesce(p_page_size,100),1),100);
  v_offset integer := 0;
  v_rows jsonb;
  v_has_more boolean;
  v_next_cursor text;
  v_state text;
  v_digest text;
  v_count integer;
  v_missing integer;
BEGIN
  IF p_owner_id IS NULL THEN
    RAISE EXCEPTION 'attachment restore hold owner required' USING ERRCODE = '22023';
  END IF;
  IF auth.role() IS DISTINCT FROM 'service_role'
    AND (auth.uid() IS NULL OR auth.uid() IS DISTINCT FROM p_owner_id) THEN
    RETURN jsonb_build_object('status','unauthorized','reason','owner_auth_mismatch');
  END IF;
  IF p_cursor IS NOT NULL THEN
    IF p_cursor !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'invalid attachment restore hold cursor' USING ERRCODE = '22023';
    END IF;
    v_offset := p_cursor::integer;
  END IF;

  IF p_restore_run_id IS NULL THEN
    SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.created_at, r.restore_run_id::text COLLATE "C"),'[]'::jsonb)
      INTO v_rows
    FROM (
      SELECT owner_id,restore_run_id,payload_digest,state,created_at,updated_at,released_at
      FROM public.attachment_restore_runs
      WHERE owner_id=p_owner_id AND state='holding'
      ORDER BY created_at ASC, restore_run_id::text COLLATE "C"
      LIMIT v_page + 1 OFFSET v_offset
    ) AS r;
    v_has_more := jsonb_array_length(v_rows) > v_page;
    IF v_has_more THEN v_rows := v_rows - v_page; END IF;
    RETURN jsonb_build_object('status','holding','runs',v_rows,
      'has_more',v_has_more,
      'next_cursor',CASE WHEN v_has_more THEN (v_offset + v_page)::text ELSE NULL END);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.attachment_restore_runs
    WHERE restore_run_id=p_restore_run_id AND owner_id IS DISTINCT FROM p_owner_id
  ) THEN
    RETURN jsonb_build_object('status','unauthorized','run_id',p_restore_run_id,
      'reason','restore_run_owner_mismatch');
  END IF;
  SELECT state,payload_digest INTO v_state,v_digest
  FROM public.attachment_restore_runs
  WHERE owner_id=p_owner_id AND restore_run_id=p_restore_run_id;
  IF NOT FOUND THEN
    IF EXISTS (
      SELECT 1 FROM public.attachment_restore_runs
      WHERE restore_run_id=p_restore_run_id AND owner_id IS DISTINCT FROM p_owner_id
    ) THEN
      RETURN jsonb_build_object('status','unauthorized','run_id',p_restore_run_id,
        'reason','restore_run_owner_mismatch');
    END IF;
    RETURN jsonb_build_object('status','missing','run_id',p_restore_run_id);
  END IF;

  SELECT count(*) INTO v_count
  FROM public.attachment_object_restore_holds
  WHERE owner_id=p_owner_id AND restore_run_id=p_restore_run_id;
  SELECT count(*) INTO v_missing
  FROM public.attachment_object_restore_holds AS h
  WHERE h.owner_id=p_owner_id AND h.restore_run_id=p_restore_run_id
    AND NOT EXISTS (
      SELECT 1 FROM storage.objects AS o
      WHERE o.bucket_id='attachments' AND o.name COLLATE "C" = h.object_path COLLATE "C"
    );

  SELECT coalesce(jsonb_agg(to_jsonb(h) ORDER BY h.object_path COLLATE "C",h.bucket COLLATE "C"),'[]'::jsonb)
    INTO v_rows
  FROM (
    SELECT h.owner_id,h.restore_run_id,h.bucket,h.object_path,h.project_id,h.task_id,h.held_at,
      EXISTS(
        SELECT 1 FROM storage.objects AS o
        WHERE o.bucket_id='attachments' AND o.name COLLATE "C" = h.object_path COLLATE "C"
      ) AS object_present
    FROM public.attachment_object_restore_holds AS h
    WHERE h.owner_id=p_owner_id AND h.restore_run_id=p_restore_run_id
    ORDER BY h.object_path COLLATE "C",h.bucket COLLATE "C"
    LIMIT v_page + 1 OFFSET v_offset
  ) AS h;
  v_has_more := jsonb_array_length(v_rows) > v_page;
  IF v_has_more THEN v_rows := v_rows - v_page; END IF;

  RETURN jsonb_build_object('status',v_state,'run_id',p_restore_run_id,
    'payload_digest',v_digest,'object_count',v_count,'missing_count',v_missing,
    'objects',v_rows,'has_more',v_has_more,
    'next_cursor',CASE WHEN v_has_more THEN (v_offset + v_page)::text ELSE NULL END);
END;
$read$;
REVOKE ALL ON FUNCTION public.read_attachment_restore_hold(uuid,uuid,integer,text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.read_attachment_restore_hold(uuid,uuid,integer,text)
  TO authenticated, service_role;
-- ---------------------------------------------------------------------------
-- Retirement fence: a durable hold blocks every path retirement before any
-- permanent retirement row can be inserted. Existing referenced/owner checks
-- and existing retirement receipts keep their prior fail-closed meaning.
-- ---------------------------------------------------------------------------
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
  FOR path IN SELECT object_path FROM (
    SELECT DISTINCT value->>'object_path' AS object_path
    FROM jsonb_array_elements(p_objects)
  ) AS ordered_paths ORDER BY object_path COLLATE "C" LOOP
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
    IF EXISTS (SELECT 1 FROM public.attachment_object_restore_holds AS h
      WHERE h.bucket = 'attachments' AND h.object_path = path
        AND h.owner_id IS DISTINCT FROM p_owner_id) THEN
      RETURN jsonb_build_object('status','unauthorized','reason','hold_owner_mismatch','path',path);
    END IF;
    IF EXISTS (SELECT 1 FROM public.attachment_object_retirements AS r
      WHERE r.bucket = 'attachments' AND r.object_path = path) THEN
      existing_paths := array_append(existing_paths, path);
      CONTINUE;
    END IF;
    IF EXISTS (SELECT 1 FROM public.attachment_object_restore_holds AS h
      WHERE h.bucket = 'attachments' AND h.object_path = path) THEN
      RETURN jsonb_build_object('status','shielded','path',path);
    END IF;
  END LOOP;
  INSERT INTO public.attachment_object_retirements(bucket,object_path,owner_id,project_id,task_id,operation_id,reason)
    SELECT 'attachments',value->>'object_path',p_owner_id,
      split_part(value->>'object_path','/',2)::uuid,split_part(value->>'object_path','/',3)::uuid,
      value->>'operation_id',p_reason
    FROM jsonb_array_elements(p_objects)
    ON CONFLICT (bucket,object_path) DO NOTHING;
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
REVOKE ALL ON FUNCTION public.retire_attachment_objects_internal(uuid,jsonb,text)
  FROM PUBLIC, anon, authenticated, service_role;

-- Distinguish a durable hold from a live reference in the cleanup-job trigger
-- while preserving its fail-closed transaction semantics.
CREATE OR REPLACE FUNCTION public.retire_attachment_cleanup_job_path()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $outbox$
DECLARE outcome jsonb;
BEGIN
  outcome := public.retire_attachment_objects_internal(NEW.owner_id,
    jsonb_build_array(jsonb_build_object('object_path',NEW.object_path,
      'operation_id','cloud-cleanup:' || md5(NEW.bucket || ':' || NEW.object_path))), 'cloud-cleanup');
  IF outcome->>'status' = 'shielded' THEN
    RAISE EXCEPTION 'attachment cleanup refused: durable restore hold' USING ERRCODE = '23514';
  END IF;
  IF outcome->>'status' NOT IN ('retired', 'already-retired') THEN
    RAISE EXCEPTION 'attachment cleanup refused: object remains referenced' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$outbox$;
REVOKE ALL ON FUNCTION public.retire_attachment_cleanup_job_path()
  FROM PUBLIC, anon, authenticated, service_role;

-- The 5000-row maintenance loop skips one held task without aborting the batch.
CREATE OR REPLACE FUNCTION public.cleanup_old_deleted_tasks()
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted_count INTEGER := 0;
  v_attachment_job_count INTEGER := 0;
  task_record RECORD;
  connection_record RECORD;
  attachment_path TEXT;
  attachment_paths TEXT[];
  v_attachments JSONB;
  v_has_hold BOOLEAN;
BEGIN
  FOR task_record IN
    SELECT tasks.id AS task_id,
      tasks.project_id,
      projects.owner_id
    FROM public.tasks AS tasks
    JOIN public.projects AS projects ON projects.id = tasks.project_id
    WHERE tasks.deleted_at IS NOT NULL
      AND tasks.deleted_at < NOW() - INTERVAL '30 days'
      AND NOT EXISTS (
        SELECT 1 FROM public.attachment_object_restore_holds AS h
        WHERE h.project_id = tasks.project_id
          AND h.task_id = tasks.id
      )
    ORDER BY tasks.deleted_at ASC, tasks.id ASC
    LIMIT v_batch_size
  LOOP
    -- Never block on task advisory while holding a task row. A concurrent
    -- acquire/claim owns the task key; skip this candidate and revisit later.
    IF NOT pg_try_advisory_xact_lock(hashtextextended(
      'nanoflow:attachment:restore-task:' || task_record.project_id::text || ':' || task_record.task_id::text,
      0
    )) THEN
      CONTINUE;
    END IF;

    SELECT tasks.attachments
      INTO v_attachments
    FROM public.tasks AS tasks
    JOIN public.projects AS projects ON projects.id = tasks.project_id
    WHERE tasks.id = task_record.task_id
      AND tasks.project_id = task_record.project_id
      AND projects.owner_id = task_record.owner_id
      AND tasks.deleted_at IS NOT NULL
      AND tasks.deleted_at < NOW() - INTERVAL '30 days'
      AND NOT EXISTS (
        SELECT 1 FROM public.attachment_object_restore_holds AS h
        WHERE h.project_id = tasks.project_id
          AND h.task_id = tasks.id
      )
    FOR UPDATE OF tasks SKIP LOCKED;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    -- Close the selection/acquire window. The task identity was locked above,
    -- so a hold added after candidate selection is visible here.
    IF EXISTS (
      SELECT 1 FROM public.attachment_object_restore_holds AS h
      WHERE h.project_id = task_record.project_id
        AND h.task_id = task_record.task_id
    ) THEN
      CONTINUE;
    END IF;

    attachment_paths := public.attachment_object_paths(
      task_record.owner_id,
      task_record.project_id,
      task_record.task_id,
      v_attachments,
      false
    );
    FOR attachment_path IN
      SELECT object_path
      FROM (SELECT DISTINCT unnest(attachment_paths) AS object_path) AS ordered_paths
      ORDER BY object_path COLLATE "C"
    LOOP
      PERFORM pg_advisory_xact_lock(
        hashtextextended('nanoflow:attachment:attachments:' || attachment_path, 0)
      );
    END LOOP;

    SELECT EXISTS(
      SELECT 1 FROM public.attachment_object_restore_holds AS h
      WHERE h.bucket = 'attachments'
        AND h.object_path = ANY(attachment_paths)
    ) INTO v_has_hold;
    IF v_has_hold THEN
      CONTINUE;
    END IF;

    IF cardinality(attachment_paths) > 0 THEN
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

-- A cloud cleanup claim must not clear task attachments while any path is
-- held. Return false before the CAS update so the durable job remains and the
-- caller can retry after an explicit future release.
CREATE OR REPLACE FUNCTION public.claim_task_attachment_cleanup(
  p_task_id UUID,
  p_project_id UUID,
  p_expected_updated_at TIMESTAMPTZ,
  p_remaining_attachments JSONB,
  p_jobs JSONB
)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_updated BOOLEAN := false;
  v_path TEXT;
BEGIN
  IF p_expected_updated_at IS NULL THEN
    RETURN false;
  END IF;
  IF p_remaining_attachments IS NOT NULL
    AND jsonb_typeof(p_remaining_attachments) <> 'array' THEN
    RAISE EXCEPTION 'remaining attachments must be a JSON array or null';
  END IF;
  IF p_jobs IS NULL OR jsonb_typeof(p_jobs) <> 'array' THEN
    RAISE EXCEPTION 'attachment cleanup jobs must be a JSON array';
  END IF;
  IF jsonb_array_length(p_jobs) = 0 THEN
    RAISE EXCEPTION 'attachment cleanup jobs must not be empty';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_jobs) AS job(
      bucket TEXT, object_path TEXT, owner_id UUID, project_id UUID, task_id UUID
    )
    WHERE job.bucket IS DISTINCT FROM 'attachments'
      OR job.object_path IS NULL
      OR job.owner_id IS NULL
      OR job.project_id IS DISTINCT FROM p_project_id
      OR job.task_id IS DISTINCT FROM p_task_id
  ) THEN
    RAISE EXCEPTION 'attachment cleanup job ownership does not match the task claim';
  END IF;

  -- Task advisory -> target task row -> path. The row lock is required before
  -- any path lock because ordinary task upsert takes the row first and then
  -- evaluates attachment path triggers; path-before-row would deadlock it.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'nanoflow:attachment:restore-task:' || p_project_id::text || ':' || p_task_id::text,
    0
  ));

  PERFORM 1
  FROM public.tasks AS task
  WHERE task.id = p_task_id
    AND task.project_id = p_project_id
    AND task.updated_at = p_expected_updated_at
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  FOR v_path IN
    SELECT object_path FROM (
      SELECT DISTINCT job.object_path
      FROM jsonb_to_recordset(p_jobs) AS job(
        bucket TEXT, object_path TEXT, owner_id UUID, project_id UUID, task_id UUID
      )
    ) AS ordered_paths
    ORDER BY object_path COLLATE "C"
  LOOP
    PERFORM pg_advisory_xact_lock(
      hashtextextended('nanoflow:attachment:attachments:' || v_path, 0)
    );
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM public.attachment_object_restore_holds AS h
    WHERE h.project_id = p_project_id
      AND h.task_id = p_task_id
  ) OR EXISTS (
    SELECT 1 FROM public.attachment_object_restore_holds AS h
    WHERE h.bucket = 'attachments'
      AND h.object_path IN (
        SELECT job.object_path
        FROM jsonb_to_recordset(p_jobs) AS job(
          bucket TEXT, object_path TEXT, owner_id UUID, project_id UUID, task_id UUID
        )
      )
  ) THEN
    RETURN false;
  END IF;

  UPDATE public.tasks AS task
  SET attachments = CASE
    WHEN p_remaining_attachments IS NULL
      OR jsonb_array_length(p_remaining_attachments) = 0
      THEN NULL
    ELSE p_remaining_attachments
  END
  WHERE task.id = p_task_id
    AND task.project_id = p_project_id
    AND task.updated_at = p_expected_updated_at
  RETURNING true INTO v_updated;

  IF NOT COALESCE(v_updated, false) THEN
    RETURN false;
  END IF;

  INSERT INTO public.attachment_cleanup_jobs (
    bucket, object_path, owner_id, project_id, task_id
  )
  SELECT job.bucket, job.object_path, job.owner_id, job.project_id, job.task_id
  FROM jsonb_to_recordset(p_jobs) AS job(
    bucket TEXT, object_path TEXT, owner_id UUID, project_id UUID, task_id UUID
  )
  ON CONFLICT (bucket, object_path) DO NOTHING;

  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_task_attachment_cleanup(uuid,uuid,timestamptz,jsonb,jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_task_attachment_cleanup(uuid,uuid,timestamptz,jsonb,jsonb)
  TO service_role;

NOTIFY pgrst, 'reload schema';












