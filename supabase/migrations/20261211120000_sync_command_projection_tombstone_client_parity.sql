-- Prepare durable restore readback while retaining the deployed trigger behavior.
-- The projection function and its trigger ordering switch together in the admission migration.
ALTER TABLE public.sync_command_projection
  ADD COLUMN IF NOT EXISTS restore_version JSONB;

DO $preflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.sync_command_projection'::regclass
      AND attname = 'restore_version' AND atttypid = 'jsonb'::regtype AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'sync_command_projection.restore_version must be jsonb';
  END IF;
END;
$preflight$;
