-- Explicit release for durable attachment restore holds.
-- A hold row is retained as evidence and is never deleted by this migration.
-- Release only transitions the run holding -> released with an owner-scoped,
-- digest-CAS receipt:
--   published: every held path must still be referenced by an active attachment
--              in the same owner/project/task; otherwise the run stays holding.
--   abandoned: the caller proved local rollback/no write; the server still
--              verifies owner, holding state and the exact cumulative digest.
--   settled:   every held path must still resolve to an attachment row on the
--              same owner/project/task even when the task, the project or the
--              attachment itself is soft-deleted, and at least one such
--              tombstoned reference must exist. Used after a successful restore
--              of trash data; it never deletes objects or bypasses retention.
-- No TTL. No automatic release. No direct table write grant.
-- This migration does not restore, upload, delete or rewrite Storage objects.

ALTER TABLE public.attachment_restore_runs
  ADD COLUMN IF NOT EXISTS released_reason text,
  ADD COLUMN IF NOT EXISTS released_by uuid;

DO $receipt_constraint$
BEGIN
  -- Replace the named check atomically so reapplying this candidate also upgrades
  -- the earlier two-mode check. Invalid historical receipts still fail closed.
  ALTER TABLE public.attachment_restore_runs
    DROP CONSTRAINT IF EXISTS attachment_restore_runs_released_receipt_check;
  ALTER TABLE public.attachment_restore_runs
    ADD CONSTRAINT attachment_restore_runs_released_receipt_check
    CHECK (
      (state = 'released') = (released_reason IS NOT NULL)
      AND (released_reason IS NULL OR released_reason IN ('published', 'abandoned', 'settled'))
    );
END;
$receipt_constraint$;

COMMENT ON COLUMN public.attachment_restore_runs.released_reason IS
  'Explicit release mode: published (active attachment proof), abandoned (proven local rollback) or settled (tombstone-retained references after a successful restore).';
COMMENT ON COLUMN public.attachment_restore_runs.released_by IS
  'Authenticated owner that released the run; null when released by service_role without a user subject.';

CREATE OR REPLACE FUNCTION public.release_attachment_restore_hold(
  p_owner_id uuid,
  p_restore_run_id uuid,
  p_expected_digest text,
  p_mode text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $release$
DECLARE
  v_state text;
  v_digest text;
  v_released_at timestamptz;
  v_released_reason text;
  v_released_by uuid;
  v_object_count integer;
  v_unreferenced integer := 0;
  v_unreferenced_paths jsonb := '[]'::jsonb;
  v_active_count integer := 0;
  v_deleted_count integer := 0;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'attachment restore hold release requires READ COMMITTED isolation' USING ERRCODE = '25000';
  END IF;
  IF p_owner_id IS NULL OR p_restore_run_id IS NULL
    OR p_expected_digest IS NULL OR p_expected_digest !~ '^[0-9a-f]{64}$'
    OR p_mode IS NULL OR p_mode NOT IN ('published', 'abandoned', 'settled') THEN
    RAISE EXCEPTION 'invalid attachment restore hold release request' USING ERRCODE = '22023';
  END IF;
  IF auth.role() IS DISTINCT FROM 'service_role'
    AND (auth.uid() IS NULL OR auth.uid() IS DISTINCT FROM p_owner_id) THEN
    RETURN jsonb_build_object('status','unauthorized','run_id',p_restore_run_id,
      'reason','owner_auth_mismatch');
  END IF;

  -- Same run key as acquire: append and release serialize on the bare run id.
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

  SELECT state, payload_digest, released_at, released_reason, released_by
    INTO v_state, v_digest, v_released_at, v_released_reason, v_released_by
  FROM public.attachment_restore_runs
  WHERE owner_id = p_owner_id AND restore_run_id = p_restore_run_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status','missing','run_id',p_restore_run_id);
  END IF;

  SELECT count(*) INTO v_object_count
  FROM public.attachment_object_restore_holds
  WHERE owner_id = p_owner_id AND restore_run_id = p_restore_run_id;

  IF v_state = 'released' THEN
    IF v_digest IS DISTINCT FROM p_expected_digest THEN
      RETURN jsonb_build_object('status','stale','run_id',p_restore_run_id,
        'reason','released_digest_mismatch','payload_digest',v_digest,
        'expected_digest',p_expected_digest);
    END IF;
    RETURN jsonb_build_object('status','already-released','run_id',p_restore_run_id,
      'payload_digest',v_digest,'object_count',v_object_count,
      'released_at',v_released_at,'mode',v_released_reason,'released_by',v_released_by);
  END IF;

  IF v_digest IS DISTINCT FROM p_expected_digest THEN
    RETURN jsonb_build_object('status','stale','run_id',p_restore_run_id,
      'reason','digest_mismatch','payload_digest',v_digest,
      'expected_digest',p_expected_digest);
  END IF;

  IF p_mode = 'published' THEN
    -- Set-based: one scan of this run's holds, one path resolution per distinct
    -- owner/project/task. No per-path advisory lock here; retirement re-checks
    -- "referenced" inside its own path lock, so a concurrent user delete after
    -- release is the normal post-publish case, not data loss.
    WITH held AS MATERIALIZED (
      SELECT h.object_path, h.project_id, h.task_id
      FROM public.attachment_object_restore_holds AS h
      WHERE h.owner_id = p_owner_id AND h.restore_run_id = p_restore_run_id
    ), task_paths AS MATERIALIZED (
      SELECT t.id AS task_id, t.project_id,
        public.attachment_object_paths(p_owner_id, t.project_id, t.id, t.attachments, true) AS paths
      FROM public.tasks AS t
      JOIN public.projects AS p ON p.id = t.project_id
      WHERE p.owner_id = p_owner_id
        AND t.deleted_at IS NULL AND p.deleted_at IS NULL
        AND (t.project_id, t.id) IN (SELECT DISTINCT h.project_id, h.task_id FROM held AS h)
    )
    SELECT count(*) FILTER (WHERE tp.paths IS NULL OR NOT (h.object_path = ANY(tp.paths))),
      coalesce(jsonb_agg(h.object_path ORDER BY h.object_path COLLATE "C")
        FILTER (WHERE tp.paths IS NULL OR NOT (h.object_path = ANY(tp.paths))), '[]'::jsonb)
      INTO v_unreferenced, v_unreferenced_paths
    FROM held AS h
    LEFT JOIN task_paths AS tp
      ON tp.task_id = h.task_id AND tp.project_id = h.project_id;

    IF v_unreferenced > 0 THEN
      IF jsonb_array_length(v_unreferenced_paths) > 20 THEN
        SELECT coalesce(jsonb_agg(value ORDER BY value), '[]'::jsonb)
          INTO v_unreferenced_paths
        FROM (SELECT jsonb_array_elements_text(v_unreferenced_paths) AS value LIMIT 20) AS bounded;
      END IF;
      RETURN jsonb_build_object('status','not-ready','run_id',p_restore_run_id,
        'reason','unreferenced_hold_paths',
        'unreferenced_count',v_unreferenced,
        'unreferenced_paths',v_unreferenced_paths);
    END IF;
  END IF;

  IF p_mode = 'settled' THEN
    -- Tombstone-aware reconciliation: every held path must still resolve to an
    -- attachment row on the same owner/project/task even when the task, the
    -- project or the attachment itself is soft-deleted. Missing references are
    -- never treated as deletion evidence, so they stay not-ready. At least one
    -- tombstoned reference is required; otherwise the caller must use published.
    WITH held AS MATERIALIZED (
      SELECT h.object_path, h.project_id, h.task_id
      FROM public.attachment_object_restore_holds AS h
      WHERE h.owner_id = p_owner_id AND h.restore_run_id = p_restore_run_id
    ), classified AS MATERIALIZED (
      SELECT h.object_path,
        coalesce(bool_or(CASE WHEN t.id IS NULL OR p.id IS NULL THEN false ELSE
          h.object_path = ANY(public.attachment_object_paths(
            p_owner_id, t.project_id, t.id, t.attachments, false))
        END), false) AS retained,
        coalesce(bool_or(CASE WHEN t.id IS NULL OR p.id IS NULL THEN false ELSE
          t.deleted_at IS NULL AND p.deleted_at IS NULL
          AND h.object_path = ANY(public.attachment_object_paths(
            p_owner_id, t.project_id, t.id, t.attachments, true))
        END), false) AS active
      FROM held AS h
      LEFT JOIN public.tasks AS t
        ON t.id = h.task_id AND t.project_id = h.project_id
      LEFT JOIN public.projects AS p
        ON p.id = h.project_id AND p.owner_id = p_owner_id
      GROUP BY h.object_path
    )
    SELECT count(*) FILTER (WHERE active),
      count(*) FILTER (WHERE retained AND NOT active),
      count(*) FILTER (WHERE NOT retained),
      coalesce(jsonb_agg(object_path ORDER BY object_path COLLATE "C")
        FILTER (WHERE NOT retained), '[]'::jsonb)
      INTO v_active_count, v_deleted_count, v_unreferenced, v_unreferenced_paths
    FROM classified;

    IF v_unreferenced > 0 THEN
      IF jsonb_array_length(v_unreferenced_paths) > 20 THEN
        SELECT coalesce(jsonb_agg(value ORDER BY value), '[]'::jsonb)
          INTO v_unreferenced_paths
        FROM (SELECT jsonb_array_elements_text(v_unreferenced_paths) AS value LIMIT 20) AS bounded;
      END IF;
      RETURN jsonb_build_object('status','not-ready','run_id',p_restore_run_id,
        'reason','unreferenced_hold_paths',
        'active_count',v_active_count,
        'deleted_count',v_deleted_count,
        'unreferenced_count',v_unreferenced,
        'unreferenced_paths',v_unreferenced_paths);
    END IF;

    IF v_deleted_count = 0 THEN
      RETURN jsonb_build_object('status','not-ready','run_id',p_restore_run_id,
        'reason','no_deleted_reference',
        'active_count',v_active_count,
        'deleted_count',0,
        'unreferenced_count',0);
    END IF;
  END IF;

  UPDATE public.attachment_restore_runs
  SET state = 'released',
      released_at = now(),
      released_reason = p_mode,
      released_by = auth.uid(),
      updated_at = now()
  WHERE owner_id = p_owner_id
    AND restore_run_id = p_restore_run_id
    AND state = 'holding'
    AND payload_digest = p_expected_digest
  RETURNING released_at, released_by INTO v_released_at, v_released_by;

  IF v_released_at IS NULL THEN
    -- The row lock makes this a defensive path only. Re-read to report the
    -- exact state instead of guessing success.
    SELECT state, payload_digest, released_at, released_reason, released_by
      INTO v_state, v_digest, v_released_at, v_released_reason, v_released_by
    FROM public.attachment_restore_runs
    WHERE owner_id = p_owner_id AND restore_run_id = p_restore_run_id;
    IF v_state = 'released' AND v_digest = p_expected_digest THEN
      RETURN jsonb_build_object('status','already-released','run_id',p_restore_run_id,
        'payload_digest',v_digest,'object_count',v_object_count,
        'released_at',v_released_at,'mode',v_released_reason,'released_by',v_released_by);
    END IF;
    RETURN jsonb_build_object('status','stale','run_id',p_restore_run_id,
      'reason','release_race','payload_digest',v_digest,
      'expected_digest',p_expected_digest);
  END IF;

  RETURN jsonb_build_object('status','released','run_id',p_restore_run_id,
    'payload_digest',v_digest,'object_count',v_object_count,
    'released_at',v_released_at,'mode',p_mode,'released_by',v_released_by);
END;
$release$;
REVOKE ALL ON FUNCTION public.release_attachment_restore_hold(uuid,uuid,text,text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_attachment_restore_hold(uuid,uuid,text,text)
  TO authenticated, service_role;
COMMENT ON FUNCTION public.release_attachment_restore_hold(uuid,uuid,text,text) IS
  'Owner-scoped, digest-CAS release of a durable attachment restore hold. Hold rows stay as evidence.';

-- Read released runs by id for explainability: the list mode still shows only
-- holding runs, while a released run remains readable with its receipt.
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
  v_state text;
  v_digest text;
  v_count integer;
  v_missing integer;
  v_released_at timestamptz;
  v_released_reason text;
  v_released_by uuid;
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
      SELECT owner_id,restore_run_id,payload_digest,state,created_at,updated_at,released_at,
        released_reason,released_by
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
  SELECT state,payload_digest,released_at,released_reason,released_by
    INTO v_state,v_digest,v_released_at,v_released_reason,v_released_by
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
    'next_cursor',CASE WHEN v_has_more THEN (v_offset + v_page)::text ELSE NULL END,
    'released_at',v_released_at,'released_reason',v_released_reason,'released_by',v_released_by);
END;
$read$;
REVOKE ALL ON FUNCTION public.read_attachment_restore_hold(uuid,uuid,integer,text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.read_attachment_restore_hold(uuid,uuid,integer,text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Fence convergence: only a run still in state 'holding' shields objects.
-- Released runs keep their hold rows as evidence but no longer block retirement,
-- cleanup or claim. Eight fence points below are the complete set from the
-- durable-hold migration; no other fence exists in source.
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
      JOIN public.attachment_restore_runs AS r
        ON r.owner_id = h.owner_id AND r.restore_run_id = h.restore_run_id
      WHERE h.bucket = 'attachments' AND h.object_path = path
        AND r.state = 'holding'
        AND h.owner_id IS DISTINCT FROM p_owner_id) THEN
      RETURN jsonb_build_object('status','unauthorized','reason','hold_owner_mismatch','path',path);
    END IF;
    IF EXISTS (SELECT 1 FROM public.attachment_object_retirements AS r
      WHERE r.bucket = 'attachments' AND r.object_path = path) THEN
      existing_paths := array_append(existing_paths, path);
      CONTINUE;
    END IF;
    IF EXISTS (SELECT 1 FROM public.attachment_object_restore_holds AS h
      JOIN public.attachment_restore_runs AS r
        ON r.owner_id = h.owner_id AND r.restore_run_id = h.restore_run_id
      WHERE h.bucket = 'attachments' AND h.object_path = path
        AND r.state = 'holding') THEN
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
      AND NOT public.task_structure_has_retention_claim(tasks.project_id, tasks.id)
      AND NOT EXISTS (
        SELECT 1 FROM public.attachment_object_restore_holds AS h
        JOIN public.attachment_restore_runs AS r
          ON r.owner_id = h.owner_id AND r.restore_run_id = h.restore_run_id
        WHERE h.project_id = tasks.project_id
          AND h.task_id = tasks.id
          AND r.state = 'holding'
      )
    ORDER BY tasks.deleted_at ASC, tasks.id ASC
    LIMIT v_batch_size
  LOOP
    IF NOT nanoflow_internal.try_task_structure_project_shared_lock(task_record.project_id) THEN
      CONTINUE;
    END IF;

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
        JOIN public.attachment_restore_runs AS r
          ON r.owner_id = h.owner_id AND r.restore_run_id = h.restore_run_id
        WHERE h.project_id = tasks.project_id
          AND h.task_id = tasks.id
          AND r.state = 'holding'
      )
    FOR UPDATE OF tasks SKIP LOCKED;

    IF NOT FOUND OR public.task_structure_has_retention_claim(task_record.project_id, task_record.task_id) THEN
      CONTINUE;
    END IF;

    -- Close the selection/acquire window. The task identity was locked above,
    -- so a hold added after candidate selection is visible here.
    IF EXISTS (
      SELECT 1 FROM public.attachment_object_restore_holds AS h
      JOIN public.attachment_restore_runs AS r
        ON r.owner_id = h.owner_id AND r.restore_run_id = h.restore_run_id
      WHERE h.project_id = task_record.project_id
        AND h.task_id = task_record.task_id
        AND r.state = 'holding'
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
      JOIN public.attachment_restore_runs AS r
        ON r.owner_id = h.owner_id AND r.restore_run_id = h.restore_run_id
      WHERE h.bucket = 'attachments'
        AND h.object_path = ANY(attachment_paths)
        AND r.state = 'holding'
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
    JOIN public.attachment_restore_runs AS r
      ON r.owner_id = h.owner_id AND r.restore_run_id = h.restore_run_id
    WHERE h.project_id = p_project_id
      AND h.task_id = p_task_id
      AND r.state = 'holding'
  ) OR EXISTS (
    SELECT 1 FROM public.attachment_object_restore_holds AS h
    JOIN public.attachment_restore_runs AS r
      ON r.owner_id = h.owner_id AND r.restore_run_id = h.restore_run_id
    WHERE h.bucket = 'attachments'
      AND h.object_path IN (
        SELECT job.object_path
        FROM jsonb_to_recordset(p_jobs) AS job(
          bucket TEXT, object_path TEXT, owner_id UUID, project_id UUID, task_id UUID
        )
      )
      AND r.state = 'holding'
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
