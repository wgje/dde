-- Revert the verified production preimage: nullable clock, no NULL-insert trigger.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog;

LOCK TABLE public.black_box_entries IN ACCESS EXCLUSIVE MODE;

DO $rollback$
DECLARE
  v_table CONSTANT regclass := 'public.black_box_entries'::regclass;
  v_expected CONSTANT text := 'CREATE TRIGGER black_box_entries_stamp_null_insert_updated_at BEFORE INSERT ON public.black_box_entries FOR EACH ROW WHEN ((new.updated_at IS NULL)) EXECUTE FUNCTION public.update_updated_at_column()';
  v_trigger record;
BEGIN
  SELECT tgenabled, pg_get_triggerdef(oid) AS ddl INTO v_trigger
  FROM pg_trigger WHERE tgrelid = v_table AND tgname = 'black_box_entries_stamp_null_insert_updated_at';
  IF NOT FOUND OR v_trigger.tgenabled <> 'O' OR v_trigger.ddl IS DISTINCT FROM v_expected OR NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = v_table AND attname = 'updated_at' AND attnotnull AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'black_box_updated_at_rollback_unexpected_postimage';
  END IF;

  DROP TRIGGER black_box_entries_stamp_null_insert_updated_at ON public.black_box_entries;
  ALTER TABLE public.black_box_entries ALTER COLUMN updated_at DROP NOT NULL;
END;
$rollback$;

COMMIT;
