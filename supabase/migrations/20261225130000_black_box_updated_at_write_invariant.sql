-- Keep every newly written Black Box entry reachable by the existing keyset.
-- Paired rollback: scripts/release-manifests/20261225-black-box-updated-at-write-invariant.rollback.sql
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog;

LOCK TABLE public.black_box_entries IN ACCESS EXCLUSIVE MODE;

DO $black_box_updated_at_preflight$
DECLARE
  v_table CONSTANT regclass := 'public.black_box_entries'::regclass;
  v_clock CONSTANT regprocedure := to_regprocedure('public.update_updated_at_column()');
  v_insert_ddl CONSTANT text := 'CREATE TRIGGER black_box_entries_stamp_null_insert_updated_at BEFORE INSERT ON public.black_box_entries FOR EACH ROW WHEN ((new.updated_at IS NULL)) EXECUTE FUNCTION public.update_updated_at_column()';
  v_insert_trigger record;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
    WHERE p.oid = v_clock AND p.prorettype = 'trigger'::regtype AND l.lanname = 'plpgsql'
      AND NOT p.prosecdef
      AND regexp_replace(lower(p.prosrc), '[[:space:]]+', '', 'g') = 'beginnew.updated_at=now();returnnew;end;'
  ) THEN
    RAISE EXCEPTION 'black_box_updated_at_unexpected_clock_function';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = v_table AND tgname = 'update_black_box_entries_updated_at' AND tgenabled = 'O'
      AND tgfoid = v_clock AND tgtype = 19 AND tgqual IS NULL AND tgattr = ''::int2vector
      AND tgnargs = 0 AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'black_box_updated_at_unexpected_update_trigger';
  END IF;

  SELECT tgenabled, pg_get_triggerdef(oid) AS ddl INTO v_insert_trigger
  FROM pg_trigger WHERE tgrelid = v_table AND tgname = 'black_box_entries_stamp_null_insert_updated_at';
  IF FOUND THEN
    IF v_insert_trigger.tgenabled <> 'O' OR v_insert_trigger.ddl IS DISTINCT FROM v_insert_ddl THEN
      RAISE EXCEPTION 'black_box_updated_at_unexpected_insert_trigger';
    END IF;
  ELSE
    -- Explicit NULL in a legacy full-row restore bypasses the column default.
    CREATE TRIGGER black_box_entries_stamp_null_insert_updated_at
      BEFORE INSERT ON public.black_box_entries
      FOR EACH ROW WHEN (NEW.updated_at IS NULL)
      EXECUTE FUNCTION public.update_updated_at_column();
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = v_table AND attname = 'updated_at' AND attnotnull AND NOT attisdropped
  ) THEN
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM public.black_box_entries WHERE updated_at IS NULL) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23502',
      MESSAGE = 'black_box_updated_at_historical_recovery_required',
      HINT = 'Preserve the original rows and reconcile them before enforcing the sync clock.';
  END IF;
  ALTER TABLE public.black_box_entries ALTER COLUMN updated_at SET NOT NULL;
END;
$black_box_updated_at_preflight$;

COMMIT;
