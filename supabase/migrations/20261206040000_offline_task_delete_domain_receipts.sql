-- Preserve all other domain translations. Fail closed on unreviewed function bodies.
-- No historical migration replay; reviewed live preimage and fresh-init preimage only.
DO $migration$
DECLARE
  definition text;
  body_hash text;
  normalized_body text;
  baseline_replacement text;
  expected_postimage text;
  baseline_anchor text := '          ''base_updated_at'', NEW.base_updated_at,' || chr(10) || '          ''project_id'', COALESCE(';
  receipt_anchor text := '      domain_status := COALESCE(domain_result->>''status'', ''unknown'');';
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
  receipt_guard := replace(receipt_guard, chr(13) || chr(10), chr(10));
  SELECT md5(replace(p.prosrc, chr(13) || chr(10), chr(10))), replace(pg_get_functiondef(p.oid), chr(13) || chr(10), chr(10)),
    replace(p.prosrc, chr(13) || chr(10), chr(10)) INTO body_hash, definition, normalized_body
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='sync_apply_command_domain_tables'
      AND p.pronargs=0 AND p.prorettype='trigger'::regtype;
  IF body_hash IS NULL THEN RAISE EXCEPTION 'domain apply function missing'; END IF;
  -- Running this after init-supabase.sql is a supported no-op. Only the exact
  -- reviewed postimages are accepted here; never infer state from a substring.
  -- a302d... is the exact outer-LF-trimmed postimage of the reviewed 6b preimage.
  IF body_hash IN ('a6e7dfa78fe6762e8aef7f47ba5151fe','d308f517497e753e3240d203a7d27ce3','a302d3c48f38986a18b3a2a9ab9daf79') THEN
    RAISE NOTICE 'offline task delete receipt boundary already present and verified';
    RETURN;
  END IF;
  -- Two exact reviewed preimages. Both differ only in outer newline characters;
  -- their function bodies share the same compressed anchors.
  IF body_hash NOT IN ('154324450286d264ddce4a52c4d2c97b','6b48a1e4fd5e022df00c82f6aa00c6ee') THEN
    RAISE EXCEPTION 'unreviewed domain apply preimage: %',body_hash;
  END IF;
  baseline_anchor := '''base_updated_at'',NEW.base_updated_at,''project_id'',COALESCE(';
  baseline_replacement := '''base_updated_at'',NEW.base_updated_at,''base_updated_at_map'',jsonb_build_object(NEW.entity_id::text,NULLIF(NEW.base_updated_at,'''')),''project_id'',COALESCE(';
  receipt_anchor := '      domain_status:=COALESCE(domain_result->>''status'',''unknown'');';
  expected_postimage := md5(replace(replace(normalized_body, baseline_anchor, baseline_replacement), receipt_anchor, receipt_anchor || receipt_guard));
  IF (length(definition)-length(replace(definition, baseline_anchor, '')))/length(baseline_anchor) <> 1
    OR (length(definition)-length(replace(definition, receipt_anchor, '')))/length(receipt_anchor) <> 1 THEN
    RAISE EXCEPTION 'domain apply patch anchors are not unique';
  END IF;
  definition := replace(definition, baseline_anchor, baseline_replacement);
  definition := replace(definition, receipt_anchor, receipt_anchor || receipt_guard);
  EXECUTE definition;
  SELECT md5(replace(p.prosrc, chr(13) || chr(10), chr(10))) INTO body_hash
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='sync_apply_command_domain_tables'
      AND p.pronargs=0 AND p.prorettype='trigger'::regtype;
  IF body_hash IS DISTINCT FROM expected_postimage THEN
    RAISE EXCEPTION 'domain apply post-patch hash mismatch: expected %, got %',expected_postimage,body_hash;
  END IF;
END;
$migration$;

REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO service_role;
