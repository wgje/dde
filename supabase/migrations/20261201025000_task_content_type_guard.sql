-- Strict forward content-shape guard after 016 semantics and 023 active-project fencing.
-- Do not coerce JSON null/scalars/objects into authoritative task text.
-- Missing key preserves partial updates; an explicit empty JSON string remains valid.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $task_content_type_guard$
DECLARE
  v_oid oid; v_body text; v_definition text; v_before jsonb;
  v_old text; v_new text;
BEGIN

  -- batch_upsert_tasks(jsonb[],uuid)
  v_oid:=pg_catalog.to_regprocedure('public.batch_upsert_tasks(jsonb[],uuid)');
  SELECT prosrc,to_jsonb(p.*)-'prosrc' INTO v_body,v_before FROM pg_catalog.pg_proc p WHERE p.oid=v_oid;
  IF v_oid IS NULL OR md5(v_body)<>'3d4071d53696a83ada13cb285156bccd'
    OR (SELECT proowner FROM pg_catalog.pg_proc WHERE oid=v_oid)<>'postgres'::regrole
    OR NOT(SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid=v_oid)
    OR (SELECT proconfig FROM pg_catalog.pg_proc WHERE oid=v_oid)
      IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[]
    OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p,
      LATERAL pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
      WHERE p.oid=v_oid AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION '025 exact source/owner/path/private ACL drift: batch_upsert_tasks(jsonb[],uuid), body %',md5(v_body); END IF;
  v_old:=$content_patch_0$    v_has_content := v_task ? 'content';$content_patch_0$;
  v_new:=$content_patch_0$    v_has_content := v_task ? 'content';
    IF v_has_content AND jsonb_typeof(v_task->'content') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='task_content_type_invalid',
        DETAIL='Task content must be a JSON string when supplied; missing content preserves existing text.';
    END IF;$content_patch_0$;
  IF (length(v_body)-length(replace(v_body,v_old,'')))/length(v_old)<>1 THEN
    RAISE EXCEPTION '025 source marker is not unique: batch_upsert_tasks(jsonb[],uuid)';
  END IF;
  v_body:=replace(v_body,v_old,v_new);
  IF md5(v_body)<>'435c8fcee635e006b135a4c461c983ba' THEN RAISE EXCEPTION '025 postimage mismatch: batch_upsert_tasks(jsonb[],uuid)'; END IF;
  SELECT pg_catalog.pg_get_functiondef(v_oid) INTO v_definition;
  EXECUTE replace(v_definition,(SELECT prosrc FROM pg_catalog.pg_proc WHERE oid=v_oid),v_body);
  IF (SELECT to_jsonb(p.*)-'prosrc' FROM pg_catalog.pg_proc p WHERE p.oid=v_oid) IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION '025 changed non-body function metadata: batch_upsert_tasks(jsonb[],uuid)';
  END IF;

  -- sync_upsert_task__unguarded_20260628(jsonb)
  v_oid:=pg_catalog.to_regprocedure('public.sync_upsert_task__unguarded_20260628(jsonb)');
  SELECT prosrc,to_jsonb(p.*)-'prosrc' INTO v_body,v_before FROM pg_catalog.pg_proc p WHERE p.oid=v_oid;
  IF v_oid IS NULL OR md5(v_body)<>'3f0cf3492d9676d43056af16c351894e'
    OR (SELECT proowner FROM pg_catalog.pg_proc WHERE oid=v_oid)<>'postgres'::regrole
    OR NOT(SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid=v_oid)
    OR (SELECT proconfig FROM pg_catalog.pg_proc WHERE oid=v_oid)
      IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[]
    OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p,
      LATERAL pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
      WHERE p.oid=v_oid AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION '025 exact source/owner/path/private ACL drift: sync_upsert_task__unguarded_20260628(jsonb), body %',md5(v_body); END IF;
  v_old:=$content_patch_1$  PERFORM set_config('app.operation_id', v_op_id::TEXT, true);$content_patch_1$;
  v_new:=$content_patch_1$  -- Preserve owner/protocol/LWW decisions above; malformed new writes remain unacknowledged.
  IF (v_task ? 'content') AND jsonb_typeof(v_task->'content') IS DISTINCT FROM 'string' THEN
    RETURN jsonb_build_object(
      'status','reconciliation-pending','reason','task_content_type_invalid',
      'decision','preserve-local-operation','reconciliation_required',true,
      'operation_id',v_op_id,'task_id',v_task_id,
      'payload_digest',v_payload_digest,
      'replay_payload_digest',public.sync_rpc_replay_payload_digest(payload)
    );
  END IF;

  PERFORM set_config('app.operation_id', v_op_id::TEXT, true);$content_patch_1$;
  IF (length(v_body)-length(replace(v_body,v_old,'')))/length(v_old)<>1 THEN
    RAISE EXCEPTION '025 source marker is not unique: sync_upsert_task__unguarded_20260628(jsonb)';
  END IF;
  v_body:=replace(v_body,v_old,v_new);
  IF md5(v_body)<>'a663e46d0e8fe0e3133b192c8e63ac0f' THEN RAISE EXCEPTION '025 postimage mismatch: sync_upsert_task__unguarded_20260628(jsonb)'; END IF;
  SELECT pg_catalog.pg_get_functiondef(v_oid) INTO v_definition;
  EXECUTE replace(v_definition,(SELECT prosrc FROM pg_catalog.pg_proc WHERE oid=v_oid),v_body);
  IF (SELECT to_jsonb(p.*)-'prosrc' FROM pg_catalog.pg_proc p WHERE p.oid=v_oid) IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION '025 changed non-body function metadata: sync_upsert_task__unguarded_20260628(jsonb)';
  END IF;

END;
$task_content_type_guard$;
NOTIFY pgrst, 'reload schema';
