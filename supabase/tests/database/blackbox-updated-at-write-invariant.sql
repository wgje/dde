-- Synthetic local Supabase regression. Execute as a standalone SQL file.
BEGIN;
SET LOCAL statement_timeout = '30s';

DO $local_profile$
BEGIN
  IF current_database() <> 'sandbox' OR inet_server_addr() IS NOT NULL OR to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION 'local Supabase sandbox required';
  END IF;
END;
$local_profile$;

INSERT INTO auth.users(id) VALUES
  ('b1acb010-0000-4000-8000-000000000001'),
  ('b1acb010-0000-4000-8000-000000000002');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'b1acb010-0000-4000-8000-000000000001', true);

INSERT INTO public.black_box_entries(id, user_id, content)
VALUES ('b1acb010-0000-4000-8000-000000000010', auth.uid(), 'ordinary entry');

INSERT INTO public.black_box_entries(id, user_id, content, updated_at)
VALUES ('b1acb010-0000-4000-8000-000000000011', auth.uid(), 'explicit legacy clock',
        TIMESTAMPTZ '2024-01-03 01:02:03.123456+00');

INSERT INTO public.black_box_entries(id, user_id, content, updated_at, deleted_at)
SELECT id, user_id, content, updated_at, deleted_at
FROM jsonb_populate_record(
  NULL::public.black_box_entries,
  '{"id":"b1acb010-0000-4000-8000-000000000012","user_id":"b1acb010-0000-4000-8000-000000000001","content":"restored tombstone","updated_at":null,"deleted_at":"2024-01-03T01:00:00Z"}'::jsonb
);

UPDATE public.black_box_entries
SET updated_at = NULL
WHERE id = 'b1acb010-0000-4000-8000-000000000010';

DO $verify_owner$
DECLARE
  snapshot public.black_box_entries;
BEGIN
  SELECT * INTO STRICT snapshot
  FROM public.black_box_entries
  WHERE id = 'b1acb010-0000-4000-8000-000000000012';

  IF snapshot.updated_at IS DISTINCT FROM transaction_timestamp() THEN
    RAISE EXCEPTION 'explicit NULL restore did not become visible at the server sync clock';
  END IF;

  IF snapshot.user_id IS DISTINCT FROM auth.uid() OR snapshot.content IS DISTINCT FROM 'restored tombstone'
      OR snapshot.deleted_at IS DISTINCT FROM TIMESTAMPTZ '2024-01-03 01:00:00+00' THEN
    RAISE EXCEPTION 'restoring a timestamp-less tombstone altered the exported identity or payload';
  END IF;

  IF (SELECT updated_at FROM public.black_box_entries WHERE id = 'b1acb010-0000-4000-8000-000000000010')
      IS DISTINCT FROM transaction_timestamp() THEN
    RAISE EXCEPTION 'ordinary update bypassed the existing server sync clock';
  END IF;

  IF (SELECT updated_at FROM public.black_box_entries WHERE id = 'b1acb010-0000-4000-8000-000000000011')
      IS DISTINCT FROM TIMESTAMPTZ '2024-01-03 01:02:03.123456+00' THEN
    RAISE EXCEPTION 'explicit non-NULL insert timestamp was overwritten';
  END IF;

  IF public.get_black_box_sync_watermark() IS DISTINCT FROM transaction_timestamp() OR NOT EXISTS (
    SELECT 1 FROM public.black_box_entries
    WHERE user_id = auth.uid() AND updated_at > TIMESTAMPTZ '2025-01-01 00:00:00+00'
      AND id = snapshot.id AND deleted_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'restored tombstone did not reach the owner incremental pull';
  END IF;
END;
$verify_owner$;

SELECT set_config('request.jwt.claim.sub', 'b1acb010-0000-4000-8000-000000000002', true);
DO $verify_foreign$
BEGIN
  IF EXISTS (SELECT 1 FROM public.black_box_entries WHERE id = 'b1acb010-0000-4000-8000-000000000012')
      OR public.get_black_box_sync_watermark() IS NOT NULL THEN
    RAISE EXCEPTION 'timestamp normalization exposed an entry across owners';
  END IF;
END;
$verify_foreign$;

RESET ROLE;
DO $verify_catalog$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.black_box_entries'::regclass AND attname = 'updated_at'
      AND attnotnull AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'black_box_entries.updated_at is still nullable';
  END IF;
END;
$verify_catalog$;

SELECT 'black box timestamp invariant and owner recovery' AS passed;
ROLLBACK;

