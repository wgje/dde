-- Bring four active maintenance functions to bounded SKIP LOCKED batches.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $source$
DECLARE v_target record;
BEGIN
  FOR v_target IN SELECT * FROM (VALUES
    ('public.archive_old_task_change_audit(interval)','cb43b69f0bc0847035f5eae446a3fca9','808f4f552f3f1ff0670b1319618fc92d'),
    ('public.cleanup_cron_job_run_details(interval)','1f2a52c6b2da9a1b3410005091f46195','f07470769da7d138e33bb5852a1bd6a3'),
    ('public.cleanup_personal_retention_artifacts()','a97483143522c00c0b9c7e20f3fe1fbc','2c24610c57b7a5c88938a057a345bc5e'),
    ('public.purge_expired_sync_write_quarantine()','e484df66b9787b3c13924b0b0bc3f575','989e8cbe9d47d9f76c6df2e0e4c763ce')
  ) t(signature,production_md5,fresh_md5) LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid=to_regprocedure(v_target.signature) AND proowner='postgres'::regrole AND prosecdef AND md5(prosrc) IN(v_target.production_md5,v_target.fresh_md5)) THEN
      RAISE EXCEPTION 'unreviewed maintenance preimage: %',v_target.signature;
    END IF;
  END LOOP;
END;
$source$;
CREATE OR REPLACE FUNCTION public.archive_old_task_change_audit(p_retention interval DEFAULT '180 days'::interval)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_moved INTEGER := 0;
BEGIN
  IF p_retention IS NULL OR p_retention <= interval '0' THEN
    RAISE EXCEPTION 'p_retention must be a positive interval'
      USING ERRCODE = '22023';
  END IF;

  WITH candidates AS MATERIALIZED (
    SELECT audit.* FROM public.task_change_audit audit
    WHERE audit.changed_at < now()-p_retention
      AND NOT EXISTS (SELECT 1 FROM public.task_change_audit_archive existing
        WHERE existing.id=audit.id AND to_jsonb(existing) IS DISTINCT FROM to_jsonb(audit))
    ORDER BY audit.changed_at,audit.id LIMIT v_batch_size FOR UPDATE OF audit SKIP LOCKED
  ), archived AS (
    INSERT INTO public.task_change_audit_archive OVERRIDING SYSTEM VALUE
    SELECT * FROM candidates ON CONFLICT(id) DO NOTHING RETURNING id
  ), removed AS (
    DELETE FROM public.task_change_audit audit USING candidates
    WHERE audit.id=candidates.id AND (
      EXISTS(SELECT 1 FROM archived WHERE archived.id=candidates.id)
      OR EXISTS(SELECT 1 FROM public.task_change_audit_archive existing
        WHERE existing.id=candidates.id AND to_jsonb(existing)=to_jsonb(candidates)))
    RETURNING 1
  ) SELECT count(*)::integer INTO v_moved FROM removed;

  RETURN v_moved;
END;
$$
;
REVOKE ALL ON FUNCTION public.archive_old_task_change_audit(interval) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION public.cleanup_cron_job_run_details(p_max_age interval DEFAULT '7 days'::interval)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
DECLARE
  v_batch_size CONSTANT integer := 5000;
  v_deleted_count integer := 0;
BEGIN
  IF p_max_age IS NULL OR p_max_age <= interval '0' THEN
    RAISE EXCEPTION 'p_max_age must be a positive interval'
      USING ERRCODE = '22023';
  END IF;

  IF to_regclass('cron.job_run_details') IS NULL THEN
    RAISE NOTICE 'Skipping cron job_run_details cleanup; pg_cron job_run_details table is absent.';
    RETURN 0;
  END IF;

  EXECUTE $sql$
    WITH candidates AS (
      SELECT ctid
      FROM cron.job_run_details
      WHERE end_time < now() - $1
      ORDER BY end_time ASC, ctid
      LIMIT $2
      FOR UPDATE SKIP LOCKED
    ),
    deleted AS (
      DELETE FROM cron.job_run_details AS details
      USING candidates
      WHERE details.ctid = candidates.ctid
      RETURNING 1
    )
    SELECT count(*)::integer FROM deleted
  $sql$
  INTO v_deleted_count
  USING p_max_age, v_batch_size;

  RETURN v_deleted_count;
END;
$$
;
REVOKE ALL ON FUNCTION public.cleanup_cron_job_run_details(interval) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION public.cleanup_personal_retention_artifacts()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 10000;
  v_focus_sessions_deleted INTEGER := 0;
  v_transcription_usage_deleted INTEGER := 0;
  v_task_tombstones_deleted INTEGER := 0;
  v_connection_tombstones_deleted INTEGER := 0;
BEGIN
  WITH expired_focus_sessions AS MATERIALIZED (
    SELECT sessions.ctid
    FROM public.focus_sessions AS sessions
    WHERE sessions.ended_at IS NOT NULL
      AND sessions.updated_at < now() - interval '30 days'
    ORDER BY sessions.updated_at
    FOR UPDATE OF sessions SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.focus_sessions AS sessions
    WHERE sessions.ctid IN (SELECT ctid FROM expired_focus_sessions)
    RETURNING 1
  )
  SELECT count(*) INTO v_focus_sessions_deleted FROM deleted;

  WITH expired_transcription_usage AS MATERIALIZED (
    SELECT usage.ctid
    FROM public.transcription_usage AS usage
    WHERE usage.created_at < now() - interval '90 days'
    ORDER BY usage.created_at
    FOR UPDATE OF usage SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.transcription_usage AS usage
    WHERE usage.ctid IN (SELECT ctid FROM expired_transcription_usage)
    RETURNING 1
  )
  SELECT count(*) INTO v_transcription_usage_deleted FROM deleted;

  WITH expired_task_tombstones AS MATERIALIZED (
    SELECT tombstones.ctid
    FROM public.task_tombstones AS tombstones
    WHERE tombstones.deleted_at < now() - interval '30 days'
    ORDER BY tombstones.deleted_at
    FOR UPDATE OF tombstones SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.task_tombstones AS tombstones
    WHERE tombstones.ctid IN (SELECT ctid FROM expired_task_tombstones)
    RETURNING 1
  )
  SELECT count(*) INTO v_task_tombstones_deleted FROM deleted;

  WITH expired_connection_tombstones AS MATERIALIZED (
    SELECT tombstones.ctid
    FROM public.connection_tombstones AS tombstones
    WHERE tombstones.deleted_at < now() - interval '30 days'
    ORDER BY tombstones.deleted_at
    FOR UPDATE OF tombstones SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.connection_tombstones AS tombstones
    WHERE tombstones.ctid IN (SELECT ctid FROM expired_connection_tombstones)
    RETURNING 1
  )
  SELECT count(*) INTO v_connection_tombstones_deleted FROM deleted;

  IF (
    v_focus_sessions_deleted
    + v_transcription_usage_deleted
    + v_task_tombstones_deleted
    + v_connection_tombstones_deleted
  ) > 0 THEN
    INSERT INTO public.cleanup_logs (type, details)
    VALUES (
      'personal_retention_cleanup',
      jsonb_build_object(
        'focus_sessions_deleted', v_focus_sessions_deleted,
        'transcription_usage_deleted', v_transcription_usage_deleted,
        'task_tombstones_deleted', v_task_tombstones_deleted,
        'connection_tombstones_deleted', v_connection_tombstones_deleted,
        'batch_limit', v_batch_size,
        'cleanup_time', now()
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'focus_sessions_deleted', v_focus_sessions_deleted,
    'transcription_usage_deleted', v_transcription_usage_deleted,
    'task_tombstones_deleted', v_task_tombstones_deleted,
    'connection_tombstones_deleted', v_connection_tombstones_deleted,
    'batch_limit', v_batch_size
  );
END;
$$
;
REVOKE ALL ON FUNCTION public.cleanup_personal_retention_artifacts() FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION public.purge_expired_sync_write_quarantine()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted INTEGER := 0;
BEGIN
  WITH candidates AS MATERIALIZED (
    SELECT quarantine.id
    FROM public.sync_write_quarantine AS quarantine
    WHERE quarantine.expires_at < now()
      AND quarantine.reviewed_at IS NULL
    ORDER BY quarantine.expires_at ASC, quarantine.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF quarantine SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.sync_write_quarantine AS quarantine
    USING candidates
    WHERE quarantine.id = candidates.id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted FROM deleted;

  RETURN v_deleted;
END;
$$
;
REVOKE ALL ON FUNCTION public.purge_expired_sync_write_quarantine() FROM PUBLIC,anon,authenticated,service_role;
NOTIFY pgrst, 'reload schema';
