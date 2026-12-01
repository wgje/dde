-- Full child-key prefixes for the validated same-project graph foreign keys.
-- Parent and target single-key indexes are superseded, not duplicated.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
DECLARE v_name text; v_old oid;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['idx_tasks_parent_project','idx_connections_source_project','idx_connections_target_project'] LOOP
    IF to_regclass('public.'||v_name) IS NOT NULL THEN
      RAISE EXCEPTION 'unreviewed graph lookup index already exists: %',v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['idx_tasks_parent_id','idx_connections_target_id'] LOOP
    v_old:=to_regclass('public.'||v_name);
    IF v_old IS NULL OR NOT EXISTS(SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_am a ON a.oid=c.relam JOIN pg_attribute p ON p.attrelid=i.indrelid AND p.attnum=i.indkey[0]
      WHERE i.indexrelid=v_old AND i.indisvalid AND i.indisready AND i.indislive AND NOT i.indisunique
        AND NOT i.indisprimary AND NOT i.indisexclusion AND NOT i.indisreplident AND NOT i.indisclustered
        AND i.indnkeyatts=1 AND i.indnatts=1 AND i.indpred IS NULL AND i.indexprs IS NULL AND a.amname='btree'
        AND ((v_name='idx_tasks_parent_id' AND i.indrelid='public.tasks'::regclass AND p.attname='parent_id')
          OR(v_name='idx_connections_target_id' AND i.indrelid='public.connections'::regclass AND p.attname='target_id')))
      OR EXISTS(SELECT 1 FROM pg_constraint WHERE conindid=v_old)
      OR EXISTS(SELECT 1 FROM pg_depend WHERE refclassid='pg_class'::regclass AND refobjid=v_old) THEN
      RAISE EXCEPTION 'old graph lookup index definition/dependency drift: %',v_name;
    END IF;
  END LOOP;
END;
$preflight$;
CREATE INDEX idx_tasks_parent_project ON public.tasks(parent_id,project_id);
CREATE INDEX idx_connections_source_project ON public.connections(source_id,project_id);
CREATE INDEX idx_connections_target_project ON public.connections(target_id,project_id);
DROP INDEX public.idx_tasks_parent_id;
DROP INDEX public.idx_connections_target_id;
COMMENT ON INDEX public.idx_connections_source_project IS
  'Covers same-project source FK checks; source_target separately serves ordered endpoint-pair lookup.';
-- Revert only by recreating both reviewed old single-key indexes before retiring
-- these three new indexes; do not revert the graph FKs or delete entity records.
