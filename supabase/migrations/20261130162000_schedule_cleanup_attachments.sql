-- Make the retirement-aware attachment cleanup worker reachable on a schedule.
-- The job command stores only a function name; the bearer is read from Vault at
-- execution time and is never embedded in cron.job or a migration file.

CREATE OR REPLACE FUNCTION public.invoke_cleanup_attachments_worker()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, vault, net
AS $$
DECLARE
  v_base_url TEXT := rtrim(public.get_vault_secret('widget_notify_base_url'), '/');
  v_bearer TEXT := public.get_vault_secret('cleanup_attachments_bearer');
  v_request_id BIGINT;
BEGIN
  IF to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') IS NULL THEN
    RAISE EXCEPTION 'pg_net http_post is unavailable; cleanup-attachments cannot be scheduled';
  END IF;
  IF COALESCE(v_base_url, '') = '' OR COALESCE(v_bearer, '') = '' THEN
    RAISE EXCEPTION 'cleanup-attachments scheduler secrets are missing';
  END IF;

  SELECT net.http_post(
    url := v_base_url || '/functions/v1/cleanup-attachments',
    body := '{}'::JSONB,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_bearer
    ),
    timeout_milliseconds := 30000
  ) INTO v_request_id;

  RETURN v_request_id;
END;
$$;

REVOKE ALL ON FUNCTION public.invoke_cleanup_attachments_worker()
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.invoke_cleanup_attachments_worker() IS
  'Enqueues one cleanup-attachments Edge Function invocation using Vault-held URL/bearer.';

DO $schedule$
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'pg_cron unavailable; cleanup-attachments schedule skipped';
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'nanoflow-cleanup-attachments') THEN
    PERFORM cron.unschedule('nanoflow-cleanup-attachments');
  END IF;
  PERFORM cron.schedule(
    'nanoflow-cleanup-attachments',
    '50 3 * * *',
    'SELECT public.invoke_cleanup_attachments_worker();'
  );
END;
$schedule$;
