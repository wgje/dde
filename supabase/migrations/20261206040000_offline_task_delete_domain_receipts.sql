-- Preserve all other domain translations. Fail closed on unreviewed function bodies.
-- No historical migration replay; reviewed live preimage and fresh-init preimage only.
DO $migration$
DECLARE
  definition text;
  body_hash text;
  original_body text;
  baseline_replacement text;
  baseline_anchor text := E'          ''base_updated_at'', NEW.base_updated_at,\n          ''project_id'', COALESCE(';
  receipt_anchor text := E'      domain_status := COALESCE(domain_result->>''status'', ''unknown'');';
  receipt_guard text := $guard$
      IF NEW.entity_type = 'task' AND NEW.command IN ('task.delete', 'task.permanently_delete')
        AND domain_status IN ('applied', 'idempotent-replay')
        AND (
          jsonb_typeof(domain_result->'skipped_ids') IS DISTINCT FROM 'array'
          OR domain_result->'skipped_ids' IS DISTINCT FROM '[]'::jsonb
          OR jsonb_typeof(domain_result->'deleted_count') IS DISTINCT FROM 'number'
          OR COALESCE(domain_result->>'deleted_count', '') !~ '^[0-9]+$'
        )
      THEN
        domain_result := jsonb_build_object(
          'status', 'reconciliation-pending',
          'reason', 'task-delete-not-confirmed',
          'entityType', NEW.entity_type, 'entityId', NEW.entity_id,
          'rawRpcResult', domain_result
        );
        domain_status := 'reconciliation-pending';
      END IF;
$guard$;
BEGIN
  receipt_guard := replace(receipt_guard, E'\r\n', E'\n');
  SELECT md5(replace(p.prosrc, E'\r\n', E'\n')), replace(pg_get_functiondef(p.oid), E'\r\n', E'\n'),
    replace(p.prosrc, E'\r\n', E'\n') INTO body_hash, definition, original_body
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='sync_apply_command_domain_tables'
      AND p.pronargs=0 AND p.prorettype='trigger'::regtype;
  IF body_hash IS NULL THEN RAISE EXCEPTION 'domain apply function missing'; END IF;
  -- The reviewed production body is compact; fresh-init uses formatted source.
  -- Select exact anchors without reformatting or replacing unrelated RPC logic.
  IF position('domain_status:=COALESCE(domain_result' IN original_body)>0 THEN
    baseline_anchor := '''base_updated_at'',NEW.base_updated_at,''project_id'',COALESCE(';
    receipt_anchor := '      domain_status:=COALESCE(domain_result->>''status'',''unknown'');';
  END IF;
  baseline_replacement := E'          ''base_updated_at'', NEW.base_updated_at,\n          ''base_updated_at_map'', jsonb_build_object(NEW.entity_id::text, NULLIF(NEW.base_updated_at, '''')),\n          ''project_id'', COALESCE(';
  IF position('domain_status:=COALESCE(domain_result' IN original_body)>0 THEN
    baseline_replacement := '''base_updated_at'',NEW.base_updated_at,''base_updated_at_map'',jsonb_build_object(NEW.entity_id::text,NULLIF(NEW.base_updated_at,'''')),''project_id'',COALESCE(';
  END IF;
  IF position('task-delete-not-confirmed' IN original_body)>0 THEN
    IF md5(replace(replace(original_body, baseline_replacement, baseline_anchor), receipt_guard, ''))
      NOT IN ('154324450286d264ddce4a52c4d2c97b', 'a6e7dfa78fe6762e8aef7f47ba5151fe') THEN
      RAISE EXCEPTION 'unreviewed domain apply postimage: %', body_hash;
    END IF;
    RAISE NOTICE 'offline task delete receipt boundary already present and verified';
    RETURN;
  END IF;
  IF body_hash NOT IN ('154324450286d264ddce4a52c4d2c97b', 'a6e7dfa78fe6762e8aef7f47ba5151fe') THEN
    RAISE EXCEPTION 'unreviewed domain apply preimage: %', body_hash;
  END IF;
  IF (length(definition)-length(replace(definition, baseline_anchor, '')))/length(baseline_anchor) <> 1
    OR (length(definition)-length(replace(definition, receipt_anchor, '')))/length(receipt_anchor) <> 1 THEN
    RAISE EXCEPTION 'domain apply patch anchors are not unique';
  END IF;
  definition := replace(definition, baseline_anchor, baseline_replacement);
  definition := replace(definition, receipt_anchor, receipt_anchor || receipt_guard);
  EXECUTE definition;
END;
$migration$;

REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO service_role;
