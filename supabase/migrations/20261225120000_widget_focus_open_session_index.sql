-- Bounded cursor scans for the Android Focus session picker and ambiguity check.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog;

CREATE INDEX IF NOT EXISTS idx_focus_sessions_open_owner_id
  ON public.focus_sessions USING btree (user_id, id)
  WHERE ended_at IS NULL;

DO $focus_open_index$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS index_meta
    WHERE index_meta.indexrelid = to_regclass('public.idx_focus_sessions_open_owner_id')
      AND index_meta.indrelid = 'public.focus_sessions'::regclass
      AND index_meta.indisvalid AND index_meta.indisready AND index_meta.indislive
      AND NOT index_meta.indisunique
      AND pg_get_indexdef(index_meta.indexrelid) =
        'CREATE INDEX idx_focus_sessions_open_owner_id ON public.focus_sessions USING btree (user_id, id) WHERE (ended_at IS NULL)'
  ) THEN
    RAISE EXCEPTION 'Focus open-session index is missing, invalid, or has a different definition';
  END IF;
END
$focus_open_index$;

COMMIT;
