BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog;

-- Record provider acceptance in the same update that settles each durable attempt.
ALTER TABLE public.widget_notify_events ADD COLUMN IF NOT EXISTS accepted_device_bindings text[]
  CHECK (cardinality(accepted_device_bindings) <= 600);

COMMIT;
