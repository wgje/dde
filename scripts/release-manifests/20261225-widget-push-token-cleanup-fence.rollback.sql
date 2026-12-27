-- Roll back the matching widget-notify Edge handler before this script.
-- Retired registrations will be replaced by normal device registration.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

DO $guard$
DECLARE
  v_cleanup_id oid := to_regprocedure('public.clear_widget_push_tokens_if_current(uuid,jsonb)');
BEGIN
  IF v_cleanup_id IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid = v_cleanup_id
      AND prokind = 'f'
      AND prorettype = 'integer'::regtype
      AND NOT prosecdef
      AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']
      AND md5(prosrc) = 'a84a3d95eea194937561b5e6e768227a'
  ) THEN
    RAISE EXCEPTION 'Unexpected widget push token cleanup rollback definition';
  END IF;
END;
$guard$;

DROP FUNCTION IF EXISTS public.clear_widget_push_tokens_if_current(uuid, jsonb) RESTRICT;
COMMIT;

