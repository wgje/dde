-- Retire two exact nonunique duplicates found in the production catalog.
-- Unique key order, collation, opclasses, predicates and expressions must match.
-- No row rewrite. The retained unique indexes continue enforcing identity.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $exact_duplicate_retirement$
DECLARE
  target record;
  old_index record;
  kept_index record;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('routine_completions','idx_routine_completions_user_routine_dk','uq_routine_completions_user_routine_date_key'),
    ('task_tombstones','idx_task_tombstones_task_id','task_tombstones_pkey')
  ) AS t(table_name,retired_name,retained_name)
  LOOP
    SELECT i.*,c.relowner,c.relam,c.relkind,pg_get_userbyid(c.relowner) AS owner_name,
      pg_get_expr(i.indpred,i.indrelid) AS predicate,pg_get_expr(i.indexprs,i.indrelid) AS expressions
      INTO kept_index FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      WHERE i.indexrelid=to_regclass('public.'||target.retained_name);
    IF NOT FOUND OR kept_index.indrelid<>to_regclass('public.'||target.table_name)
      OR kept_index.owner_name<>'postgres' OR kept_index.relkind<>'i'
      OR NOT kept_index.indisunique OR NOT kept_index.indisvalid OR NOT kept_index.indisready
      OR NOT kept_index.indislive OR kept_index.predicate IS NOT NULL OR kept_index.expressions IS NOT NULL
    THEN RAISE EXCEPTION 'retained exact-duplicate unique index source drift: %',target.retained_name; END IF;
    SELECT i.*,c.relowner,c.relam,c.relkind,pg_get_userbyid(c.relowner) AS owner_name,
      pg_get_expr(i.indpred,i.indrelid) AS predicate,pg_get_expr(i.indexprs,i.indrelid) AS expressions
      INTO old_index FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      WHERE i.indexrelid=to_regclass('public.'||target.retired_name);
    IF NOT FOUND THEN CONTINUE; END IF;
    IF old_index.indrelid<>kept_index.indrelid OR old_index.owner_name<>'postgres'
      OR old_index.relkind<>'i' OR old_index.indisunique OR old_index.indisprimary
      OR old_index.indisreplident OR old_index.indisclustered
      OR NOT old_index.indisvalid OR NOT old_index.indisready OR NOT old_index.indislive
      OR old_index.relam<>kept_index.relam OR old_index.indnkeyatts<>kept_index.indnkeyatts
      OR old_index.indnatts<>kept_index.indnatts OR old_index.indkey::text<>kept_index.indkey::text
      OR old_index.indclass::text<>kept_index.indclass::text
      OR old_index.indcollation::text<>kept_index.indcollation::text
      OR old_index.indoption::text<>kept_index.indoption::text
      OR old_index.predicate IS DISTINCT FROM kept_index.predicate
      OR old_index.expressions IS DISTINCT FROM kept_index.expressions
      OR EXISTS(SELECT 1 FROM pg_constraint WHERE conindid=old_index.indexrelid)
      OR EXISTS(SELECT 1 FROM pg_depend WHERE refclassid='pg_class'::regclass
        AND refobjid=old_index.indexrelid AND deptype NOT IN ('a','i'))
    THEN RAISE EXCEPTION 'unreviewed or depended-on exact duplicate: %',target.retired_name; END IF;
    EXECUTE format('DROP INDEX public.%I',target.retired_name);
    IF to_regclass('public.'||target.retired_name) IS NOT NULL
      OR NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=kept_index.indexrelid
        AND indisunique AND indisvalid AND indisready AND indislive)
    THEN RAISE EXCEPTION 'exact duplicate retirement postcondition failed'; END IF;
  END LOOP;
END;
$exact_duplicate_retirement$;
-- Rollback, if justified by a measured plan regression: recreate the archived
-- nonunique index definitions. Never remove the retained unique index or key.
