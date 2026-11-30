-- Bound the widget black-box action receipt table, which currently has an
-- expires_at column but no retention job. This mirrors the focus receipt
-- cleanup: 5000 rows per invocation, SKIP LOCKED, postgres-owned cron only.

CREATE OR REPLACE FUNCTION public.cleanup_widget_black_box_action_receipts(
  p_batch_size integer DEFAULT 5000
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'black-box receipt batch size must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;

  WITH expired AS MATERIALIZED (
    SELECT receipts.ctid
    FROM public.widget_black_box_action_receipts AS receipts
    WHERE receipts.expires_at <= pg_catalog.clock_timestamp()
    ORDER BY receipts.expires_at, receipts.operation_id
    FOR UPDATE OF receipts SKIP LOCKED
    LIMIT p_batch_size
  ),
  deleted AS (
    DELETE FROM public.widget_black_box_action_receipts AS receipts
    WHERE receipts.ctid IN (SELECT ctid FROM expired)
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted FROM deleted;

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_widget_black_box_action_receipts(integer)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.cleanup_widget_black_box_action_receipts(integer) IS
  'Deletes at most the requested batch of expired black-box action receipts.';

DO $schedule$
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'pg_cron unavailable; black-box receipt cleanup schedule skipped';
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'nanoflow-cleanup-widget-black-box-receipts') THEN
    PERFORM cron.unschedule('nanoflow-cleanup-widget-black-box-receipts');
  END IF;
  PERFORM cron.schedule(
    'nanoflow-cleanup-widget-black-box-receipts',
    '55 3 * * *',
    'SELECT public.cleanup_widget_black_box_action_receipts();'
  );
END;
$schedule$;
