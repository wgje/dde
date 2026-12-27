-- Retire only the exact index added for Focus session pagination.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog;

DO $focus_open_index$
DECLARE
  index_oid oid := to_regclass('public.idx_focus_sessions_open_owner_id');
BEGIN
  IF index_oid IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS index_meta
    WHERE index_meta.indexrelid = index_oid
      AND index_meta.indrelid = 'public.focus_sessions'::regclass
      AND pg_get_indexdef(index_meta.indexrelid) =
        'CREATE INDEX idx_focus_sessions_open_owner_id ON public.focus_sessions USING btree (user_id, id) WHERE (ended_at IS NULL)'
  ) THEN
    RAISE EXCEPTION 'Refusing to remove a different Focus open-session index';
  END IF;
END
$focus_open_index$;

DROP INDEX IF EXISTS public.idx_focus_sessions_open_owner_id;
COMMIT;
