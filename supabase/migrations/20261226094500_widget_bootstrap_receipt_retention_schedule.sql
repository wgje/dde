BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog;

DO $bootstrap_receipt_schedule$
DECLARE
  job_name CONSTANT text := 'nanoflow-widget-bootstrap-ticket-receipt-retention';
  job_schedule CONSTANT text := '20,50 * * * *';
  job_command CONSTANT text := 'SELECT public.cleanup_widget_bootstrap_ticket_receipts(1000);';
  existing_count integer;
  existing_matches boolean;
BEGIN
  IF pg_catalog.to_regprocedure('public.cleanup_widget_bootstrap_ticket_receipts(integer)') IS NULL THEN
    RAISE EXCEPTION 'Widget bootstrap receipt retention function is missing';
  END IF;

  IF pg_catalog.to_regclass('cron.job') IS NULL OR
     pg_catalog.to_regprocedure('cron.schedule(text,text,text)') IS NULL THEN
    RAISE NOTICE 'pg_cron is unavailable; widget bootstrap receipt retention was not scheduled';
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM cron.job AS job
    WHERE job.database = current_database()
      AND job.active
      AND position('cleanup_widget_bootstrap_ticket_receipts' IN lower(job.command)) > 0
      AND job.jobname IS DISTINCT FROM job_name
  ) THEN
    RAISE EXCEPTION 'A different active job already schedules widget bootstrap receipt retention';
  END IF;

  SELECT count(*)::integer, bool_and(
    job.database = current_database() AND job.username = current_user AND
    job.schedule = job_schedule AND job.command = job_command
  )
  INTO existing_count, existing_matches
  FROM cron.job AS job
  WHERE job.jobname = job_name;

  IF existing_count > 0 THEN
    IF existing_count <> 1 OR existing_matches IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Existing widget bootstrap receipt retention job differs from the reviewed schedule';
    END IF;

    -- Preserve an operator's choice to disable an otherwise matching job.
    RETURN;
  END IF;

  PERFORM cron.schedule(job_name, job_schedule, job_command);
END;
$bootstrap_receipt_schedule$;

COMMENT ON FUNCTION public.cleanup_widget_bootstrap_ticket_receipts(integer) IS
  'Deletes at most 1000 bootstrap receipts whose ticket expired more than seven days ago. pg_cron scheduling is configured separately.';

COMMIT;
