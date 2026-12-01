-- Preserve postgres-owned cron access while closing unused service-role mutation RPCs.
-- No runtime caller exists for these seven scheduled-only maintenance functions.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $maintenance_owner$
DECLARE v_signature text;
BEGIN
  FOREACH v_signature IN ARRAY ARRAY[
    'public.cleanup_old_deleted_tasks()',
    'public.cleanup_old_deleted_connections()',
    'public.cleanup_old_logs()',
    'public.cleanup_personal_retention_artifacts()',
    'public.cleanup_cron_job_run_details(interval)',
    'public.purge_expired_sync_write_quarantine()',
    'public.archive_old_task_change_audit(interval)'
  ] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid=to_regprocedure(v_signature)
      AND proowner='postgres'::regrole AND prosecdef) THEN
      RAISE EXCEPTION 'scheduled maintenance owner/source contract drift: %',v_signature;
    END IF;
  END LOOP;
END;
$maintenance_owner$;
REVOKE ALL ON FUNCTION public.cleanup_old_deleted_tasks()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_old_deleted_connections() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_old_logs() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_personal_retention_artifacts() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_cron_job_run_details(interval) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_expired_sync_write_quarantine() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.archive_old_task_change_audit(interval) FROM PUBLIC, anon, authenticated, service_role;
NOTIFY pgrst, 'reload schema';
