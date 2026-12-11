-- Resolve only thumbnail objects that have durable evidence. thumbnailUrl is a signed
-- URL hint, not proof that a separate _thumb.webp object exists. Keeping the source
-- path unconditional preserves every attachment incarnation; the compatibility
-- thumbnail path is retained for exact Storage metadata, permanent retirement, or
-- pending cleanup evidence even after the physical object is removed.
CREATE OR REPLACE FUNCTION public.attachment_object_paths(
  p_owner_id uuid, p_project_id uuid, p_task_id uuid, p_attachments jsonb,
  p_active_only boolean DEFAULT false
) RETURNS text[] LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog AS $paths$
DECLARE
  a jsonb;
  candidate_paths text[] := ARRAY[]::text[];
  candidate_is_thumbnail boolean[] := ARRAY[]::boolean[];
  thumbnail_candidates text[] := ARRAY[]::text[];
  evidenced_thumbnails text[];
  object_id text;
  file_ext text;
  source_path text;
  thumbnail_path text;
BEGIN
  IF p_attachments IS NULL OR p_attachments = 'null'::jsonb THEN RETURN ARRAY[]::text[]; END IF;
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
    source_path := p_owner_id::text || '/' || p_project_id::text || '/' || p_task_id::text || '/' || object_id || '.' || file_ext;
    thumbnail_path := p_owner_id::text || '/' || p_project_id::text || '/' || p_task_id::text || '/' || object_id || '_thumb.webp';
    candidate_paths := array_append(candidate_paths, source_path);
    candidate_is_thumbnail := array_append(candidate_is_thumbnail, false);
    candidate_paths := array_append(candidate_paths, thumbnail_path);
    candidate_is_thumbnail := array_append(candidate_is_thumbnail, true);
    thumbnail_candidates := array_append(thumbnail_candidates, thumbnail_path);
  END LOOP;

  IF cardinality(thumbnail_candidates) = 0 THEN RETURN ARRAY[]::text[]; END IF;
  WITH candidates AS MATERIALIZED (
    SELECT DISTINCT candidate.path
    FROM unnest(thumbnail_candidates) AS candidate(path)
  ), object_evidence AS MATERIALIZED (
    SELECT DISTINCT candidate.path
    FROM candidates AS candidate
    JOIN storage.objects AS object
      ON object.bucket_id = 'attachments' AND object.name COLLATE "C" = candidate.path COLLATE "C"
  ), retirement_evidence AS MATERIALIZED (
    SELECT DISTINCT candidate.path
    FROM candidates AS candidate
    JOIN public.attachment_object_retirements AS retirement
      ON retirement.bucket = 'attachments' AND retirement.object_path = candidate.path
  ), cleanup_evidence AS MATERIALIZED (
    SELECT DISTINCT candidate.path
    FROM candidates AS candidate
    JOIN public.attachment_cleanup_jobs AS job
      ON job.bucket = 'attachments' AND job.object_path = candidate.path
  ), evidence AS (
    SELECT path FROM object_evidence
    UNION
    SELECT path FROM retirement_evidence
    UNION
    SELECT path FROM cleanup_evidence
  )
  SELECT COALESCE(array_agg(evidence.path ORDER BY evidence.path COLLATE "C"), ARRAY[]::text[])
    INTO evidenced_thumbnails
  FROM evidence;

  RETURN (
    SELECT COALESCE(array_agg(resolved.path ORDER BY resolved.ordinality), ARRAY[]::text[])
    FROM (
      SELECT DISTINCT ON (candidate.path) candidate.path, candidate.ordinality
      FROM unnest(candidate_paths, candidate_is_thumbnail) WITH ORDINALITY
        AS candidate(path, is_thumbnail, ordinality)
      WHERE NOT candidate.is_thumbnail
        OR candidate.path = ANY(evidenced_thumbnails)
      ORDER BY candidate.path, candidate.ordinality
    ) AS resolved
  );
END;
$paths$;
REVOKE ALL ON FUNCTION public.attachment_object_paths(uuid,uuid,uuid,jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role;
