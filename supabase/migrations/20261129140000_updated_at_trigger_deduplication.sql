-- Remove duplicate updated_at triggers without changing row data or timestamp semantics.
-- Canonical per-table update_updated_at_column triggers remain installed. The legacy helper
-- functions are retained temporarily so rollback can restore the duplicate bindings if needed.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $preflight$
DECLARE
  target RECORD;
  v_canonical_body TEXT;
  v_canonical_count INTEGER;
BEGIN
  SELECT pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.lower(function_row.prosrc), E'\\s+', ' ', 'g'))
  INTO v_canonical_body
  FROM pg_catalog.pg_proc AS function_row
  WHERE function_row.oid = pg_catalog.to_regprocedure('public.update_updated_at_column()');
  IF v_canonical_body IS DISTINCT FROM 'begin new.updated_at = now(); return new; end;' THEN
    RAISE EXCEPTION 'canonical update_updated_at_column body differs from reviewed timestamp-only semantics';
  END IF;

  SELECT pg_catalog.count(*)::INTEGER INTO v_canonical_count
  FROM pg_catalog.pg_trigger AS trigger_row
  JOIN pg_catalog.pg_class AS table_row ON table_row.oid = trigger_row.tgrelid
  JOIN pg_catalog.pg_namespace AS table_schema ON table_schema.oid = table_row.relnamespace
  JOIN pg_catalog.pg_proc AS function_row ON function_row.oid = trigger_row.tgfoid
  WHERE table_schema.nspname = 'public' AND NOT trigger_row.tgisinternal
    AND function_row.proname = 'update_updated_at_column'
    AND (table_row.relname, trigger_row.tgname) IN (
      ('projects','update_projects_updated_at'),
      ('tasks','update_tasks_updated_at'),
      ('connections','update_connections_updated_at'),
      ('user_preferences','update_user_preferences_updated_at'),
      ('black_box_entries','update_black_box_entries_updated_at')
    );
  IF v_canonical_count <> 5 THEN
    RAISE EXCEPTION 'expected five canonical updated_at triggers, found %', v_canonical_count;
  END IF;

  FOR target IN
    SELECT * FROM (VALUES
      ('projects', 'set_updated_at', 'trigger_set_updated_at'),
      ('tasks', 'set_updated_at', 'trigger_set_updated_at'),
      ('connections', 'set_updated_at', 'trigger_set_updated_at'),
      ('user_preferences', 'set_updated_at', 'trigger_set_updated_at'),
      ('black_box_entries', 'trigger_black_box_updated_at', 'update_black_box_updated_at')
    ) AS expected(table_name, trigger_name, function_name)
  LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_trigger AS trigger_row
      JOIN pg_catalog.pg_class AS table_row ON table_row.oid = trigger_row.tgrelid
      JOIN pg_catalog.pg_namespace AS table_schema ON table_schema.oid = table_row.relnamespace
      JOIN pg_catalog.pg_proc AS function_row ON function_row.oid = trigger_row.tgfoid
      JOIN pg_catalog.pg_namespace AS function_schema ON function_schema.oid = function_row.pronamespace
      WHERE table_schema.nspname = 'public'
        AND table_row.relname = target.table_name
        AND trigger_row.tgname = target.trigger_name
        AND NOT trigger_row.tgisinternal
        AND (function_schema.nspname <> 'public'
          OR function_row.proname <> target.function_name
          OR pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.lower(function_row.prosrc), E'\\s+', ' ', 'g'))
            <> 'begin new.updated_at = now(); return new; end;')
    ) THEN
      RAISE EXCEPTION 'unexpected trigger implementation for public.%.%', target.table_name, target.trigger_name;
    END IF;
  END LOOP;
END
$preflight$;

DROP TRIGGER IF EXISTS set_updated_at ON public.projects;
DROP TRIGGER IF EXISTS set_updated_at ON public.tasks;
DROP TRIGGER IF EXISTS set_updated_at ON public.connections;
DROP TRIGGER IF EXISTS set_updated_at ON public.user_preferences;
DROP TRIGGER IF EXISTS trigger_black_box_updated_at ON public.black_box_entries;

DO $verify$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS trigger_row
    JOIN pg_catalog.pg_class AS table_row ON table_row.oid = trigger_row.tgrelid
    JOIN pg_catalog.pg_namespace AS table_schema ON table_schema.oid = table_row.relnamespace
    WHERE table_schema.nspname = 'public' AND NOT trigger_row.tgisinternal
      AND ((table_row.relname IN ('projects','tasks','connections','user_preferences')
            AND trigger_row.tgname = 'set_updated_at')
        OR (table_row.relname = 'black_box_entries' AND trigger_row.tgname = 'trigger_black_box_updated_at'))
  ) THEN
    RAISE EXCEPTION 'duplicate updated_at trigger remains after deduplication';
  END IF;
END
$verify$;
COMMIT;
