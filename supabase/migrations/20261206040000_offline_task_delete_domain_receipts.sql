-- Preserve all other domain translations. Fail closed on unreviewed function bodies.
-- No historical migration replay; reviewed live preimage and fresh-init preimage only.
DO $migration$
DECLARE
  definition text;
  body_hash text;
  function_metadata record;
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
  SELECT md5(replace(p.prosrc, chr(13) || chr(10), chr(10))), replace(pg_get_functiondef(p.oid), chr(13) || chr(10), chr(10))
    INTO body_hash, definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='sync_apply_command_domain_tables'
      AND p.pronargs=0 AND p.prorettype='trigger'::regtype;
  IF body_hash IS NULL THEN RAISE EXCEPTION 'domain apply function missing'; END IF;
  SELECT p.oid,p.proowner,p.prosecdef,p.proconfig,p.proacl INTO function_metadata
    FROM pg_catalog.pg_proc p
    WHERE p.oid=pg_catalog.to_regprocedure('public.sync_apply_command_domain_tables()');
  IF function_metadata.proowner IS DISTINCT FROM 'postgres'::regrole
    OR function_metadata.prosecdef IS DISTINCT FROM TRUE
    OR function_metadata.proconfig IS DISTINCT FROM ARRAY['search_path=public, extensions, pg_temp']::text[]
    OR pg_catalog.has_function_privilege('anon',function_metadata.oid,'EXECUTE')
    OR pg_catalog.has_function_privilege('authenticated',function_metadata.oid,'EXECUTE')
    OR NOT pg_catalog.has_function_privilege('service_role',function_metadata.oid,'EXECUTE')
    OR EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(function_metadata.proacl,
      pg_catalog.acldefault('f',function_metadata.proowner))) a
      WHERE a.privilege_type <> 'EXECUTE'
        OR a.grantee NOT IN(function_metadata.proowner,'service_role'::regrole::oid)
        OR (a.grantee <> function_metadata.proowner AND a.is_grantable))
  THEN RAISE EXCEPTION 'domain apply function metadata drift'; END IF;
  -- Running this after init-supabase.sql is a supported no-op. Only the exact
  -- reviewed postimages are accepted here; never infer state from a substring.
  -- a302d... is the exact outer-LF-trimmed postimage of the reviewed 6b preimage.
  IF body_hash IN ('d308f517497e753e3240d203a7d27ce3','a302d3c48f38986a18b3a2a9ab9daf79','771ff983a7688722a7503f8ff00a04b2') THEN
    RAISE NOTICE 'offline task delete receipt boundary already present and verified';
    RETURN;
  END IF;
  -- Three exact reviewed preimages: the formatted fresh-init body (a6e7),
  -- and the two compact production bodies (154/6b).
  IF body_hash NOT IN ('a6e7dfa78fe6762e8aef7f47ba5151fe','154324450286d264ddce4a52c4d2c97b','6b48a1e4fd5e022df00c82f6aa00c6ee') THEN
    RAISE EXCEPTION 'unreviewed domain apply preimage: %',body_hash;
  END IF;
  IF body_hash = 'a6e7dfa78fe6762e8aef7f47ba5151fe' THEN
    baseline_replacement := '          ''base_updated_at'', NEW.base_updated_at,' || chr(10)
      || '          ''base_updated_at_map'', jsonb_build_object(NEW.entity_id::text, NULLIF(NEW.base_updated_at, '''')),' || chr(10)
      || '          ''project_id'', COALESCE(';
    expected_postimage := '771ff983a7688722a7503f8ff00a04b2';
  ELSIF body_hash = '154324450286d264ddce4a52c4d2c97b' THEN
    baseline_anchor := '''base_updated_at'',NEW.base_updated_at,''project_id'',COALESCE(';
    baseline_replacement := '''base_updated_at'',NEW.base_updated_at,''base_updated_at_map'',jsonb_build_object(NEW.entity_id::text,NULLIF(NEW.base_updated_at,'''')),''project_id'',COALESCE(';
    receipt_anchor := '      domain_status:=COALESCE(domain_result->>''status'',''unknown'');';
    expected_postimage := 'd308f517497e753e3240d203a7d27ce3';
  ELSIF body_hash = '6b48a1e4fd5e022df00c82f6aa00c6ee' THEN
    baseline_anchor := '''base_updated_at'',NEW.base_updated_at,''project_id'',COALESCE(';
    baseline_replacement := '''base_updated_at'',NEW.base_updated_at,''base_updated_at_map'',jsonb_build_object(NEW.entity_id::text,NULLIF(NEW.base_updated_at,'''')),''project_id'',COALESCE(';
    receipt_anchor := '      domain_status:=COALESCE(domain_result->>''status'',''unknown'');';
    expected_postimage := 'a302d3c48f38986a18b3a2a9ab9daf79';
  END IF;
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
