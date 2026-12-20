-- Forward-only convergence for SiYuan block-id constraints.
-- Existing uppercase or otherwise invalid pointers are never rewritten; the
-- migration aborts before changing constraints when any such row exists.
--
-- Emergency rollback (restores the older permissive patterns):
--   ALTER TABLE public.external_source_links
--     DROP CONSTRAINT IF EXISTS external_source_links_target_id_check;
--   ALTER TABLE public.external_source_links
--     ADD CONSTRAINT external_source_links_target_id_check
--     CHECK (target_id ~ '^\d{14}-[A-Za-z0-9]{7}$');
--   ALTER TABLE public.external_source_links
--     DROP CONSTRAINT IF EXISTS external_source_links_uri_check;
--   ALTER TABLE public.external_source_links
--     ADD CONSTRAINT external_source_links_uri_check
--     CHECK (uri ~ '^siyuan://blocks/\d{14}-[A-Za-z0-9]{7}\?focus=1$');
-- Rollback is not a data migration and must not be used to admit uppercase ids.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The preflight and constraint swap must observe one stable table snapshot.
LOCK TABLE public.external_source_links IN ACCESS EXCLUSIVE MODE;

DO $external_source_links_lowercase_preflight$
DECLARE
  invalid_target_count BIGINT;
  invalid_uri_count BIGINT;
BEGIN
  SELECT count(*) INTO invalid_target_count
  FROM public.external_source_links
  WHERE target_id !~ '^\d{14}-[a-z0-9]{7}$';

  SELECT count(*) INTO invalid_uri_count
  FROM public.external_source_links
  WHERE uri !~ '^siyuan://blocks/\d{14}-[a-z0-9]{7}\?focus=1$';

  IF invalid_target_count > 0 OR invalid_uri_count > 0 THEN
    RAISE EXCEPTION 'external_source_links contains non-lowercase SiYuan block ids'
      USING ERRCODE = '23514',
            DETAIL = format(
              'target_id invalid rows: %s; uri invalid rows: %s',
              invalid_target_count,
              invalid_uri_count
            );
  END IF;
END
$external_source_links_lowercase_preflight$;

-- Install the stricter constraints alongside the old ones, validate them,
-- and only then remove the old names. The final names stay stable for callers
-- and fresh-init parity.
ALTER TABLE public.external_source_links
  DROP CONSTRAINT IF EXISTS external_source_links_target_id_lowercase_check;

ALTER TABLE public.external_source_links
  ADD CONSTRAINT external_source_links_target_id_lowercase_check
  CHECK (target_id ~ '^\d{14}-[a-z0-9]{7}$') NOT VALID;

ALTER TABLE public.external_source_links
  VALIDATE CONSTRAINT external_source_links_target_id_lowercase_check;

ALTER TABLE public.external_source_links
  DROP CONSTRAINT IF EXISTS external_source_links_uri_lowercase_check;

ALTER TABLE public.external_source_links
  ADD CONSTRAINT external_source_links_uri_lowercase_check
  CHECK (uri ~ '^siyuan://blocks/\d{14}-[a-z0-9]{7}\?focus=1$') NOT VALID;

ALTER TABLE public.external_source_links
  VALIDATE CONSTRAINT external_source_links_uri_lowercase_check;

ALTER TABLE public.external_source_links
  DROP CONSTRAINT IF EXISTS external_source_links_target_id_check;

ALTER TABLE public.external_source_links
  DROP CONSTRAINT IF EXISTS external_source_links_uri_check;

ALTER TABLE public.external_source_links
  RENAME CONSTRAINT external_source_links_target_id_lowercase_check
  TO external_source_links_target_id_check;

ALTER TABLE public.external_source_links
  RENAME CONSTRAINT external_source_links_uri_lowercase_check
  TO external_source_links_uri_check;