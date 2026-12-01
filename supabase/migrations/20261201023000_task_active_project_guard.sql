-- Align task upsert/delete with active-owner REST policy without changing IDs,
-- LWW, finite delete baselines, replay receipts, purge or background retention.
-- Project SHARE NOWAIT prevents a deletion race; OF t avoids lock upgrade cycles.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $task_project$
DECLARE v_oid oid; v_body text; v_definition text; v_before jsonb;
BEGIN
  v_oid:=to_regprocedure('public.sync_upsert_task__unguarded_20260628(jsonb)');
  SELECT prosrc,to_jsonb(p.*)-'prosrc' INTO v_body,v_before FROM pg_proc p WHERE p.oid=v_oid;
  IF v_oid IS NULL OR md5(v_body)<>'aa2ebc9f6eb29bf37be44970cbc36c71' OR NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid=v_oid AND proowner='postgres'::regrole AND prosecdef AND proconfig=ARRAY['search_path=pg_catalog, pg_temp']::text[])
    OR EXISTS(SELECT 1 FROM pg_proc p,LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=v_oid AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE') THEN
    RAISE EXCEPTION 'task active-project source/metadata drift: sync_upsert_task__unguarded_20260628';
  END IF;
  IF (length(v_body)-length(replace(v_body,$old_0_0$  SELECT p.owner_id INTO v_existing_owner FROM public.projects p WHERE p.id = v_project_id;$old_0_0$,'')))/length($old_0_0$  SELECT p.owner_id INTO v_existing_owner FROM public.projects p WHERE p.id = v_project_id;$old_0_0$)<>1 THEN RAISE EXCEPTION 'task project patch marker not unique 0/0'; END IF;
  v_body:=replace(v_body,$old_0_0$  SELECT p.owner_id INTO v_existing_owner FROM public.projects p WHERE p.id = v_project_id;$old_0_0$,$new_0_0$  SELECT p.owner_id INTO v_existing_owner FROM public.projects p
    WHERE p.id = v_project_id AND p.deleted_at IS NULL
    FOR SHARE NOWAIT;$new_0_0$);
  IF (length(v_body)-length(replace(v_body,$old_0_1$    WHERE t.id = v_task_id
    FOR UPDATE;$old_0_1$,'')))/length($old_0_1$    WHERE t.id = v_task_id
    FOR UPDATE;$old_0_1$)<>1 THEN RAISE EXCEPTION 'task project patch marker not unique 0/1'; END IF;
  v_body:=replace(v_body,$old_0_1$    WHERE t.id = v_task_id
    FOR UPDATE;$old_0_1$,$new_0_1$    WHERE t.id = v_task_id
    FOR UPDATE OF t;$new_0_1$);
  IF md5(v_body)<>'3f0cf3492d9676d43056af16c351894e' THEN RAISE EXCEPTION 'task active-project postimage mismatch: sync_upsert_task__unguarded_20260628'; END IF;
  SELECT pg_get_functiondef(v_oid) INTO v_definition;
  EXECUTE replace(v_definition,(SELECT prosrc FROM pg_proc WHERE oid=v_oid),v_body);
  IF (SELECT to_jsonb(p.*)-'prosrc' FROM pg_proc p WHERE p.oid=v_oid) IS DISTINCT FROM v_before THEN RAISE EXCEPTION 'task project patch changed metadata: sync_upsert_task__unguarded_20260628'; END IF;
  v_oid:=to_regprocedure('public.sync_delete_tasks__unguarded_20260628(jsonb)');
  SELECT prosrc,to_jsonb(p.*)-'prosrc' INTO v_body,v_before FROM pg_proc p WHERE p.oid=v_oid;
  IF v_oid IS NULL OR md5(v_body)<>'1946c374de14cf2d6089faafea0f5d53' OR NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid=v_oid AND proowner='postgres'::regrole AND prosecdef AND proconfig=ARRAY['search_path=public, pg_temp']::text[])
    OR EXISTS(SELECT 1 FROM pg_proc p,LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=v_oid AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE') THEN
    RAISE EXCEPTION 'task active-project source/metadata drift: sync_delete_tasks__unguarded_20260628';
  END IF;
  IF (length(v_body)-length(replace(v_body,$old_1_0$    WHERE id = v_project_id
      AND owner_id = v_user;$old_1_0$,'')))/length($old_1_0$    WHERE id = v_project_id
      AND owner_id = v_user;$old_1_0$)<>1 THEN RAISE EXCEPTION 'task project patch marker not unique 1/0'; END IF;
  v_body:=replace(v_body,$old_1_0$    WHERE id = v_project_id
      AND owner_id = v_user;$old_1_0$,$new_1_0$    WHERE id = v_project_id
      AND owner_id = v_user
      AND deleted_at IS NULL
    FOR SHARE NOWAIT;$new_1_0$);
  IF md5(v_body)<>'d931b45f14cc122972e849dd8c0af888' THEN RAISE EXCEPTION 'task active-project postimage mismatch: sync_delete_tasks__unguarded_20260628'; END IF;
  SELECT pg_get_functiondef(v_oid) INTO v_definition;
  EXECUTE replace(v_definition,(SELECT prosrc FROM pg_proc WHERE oid=v_oid),v_body);
  IF (SELECT to_jsonb(p.*)-'prosrc' FROM pg_proc p WHERE p.oid=v_oid) IS DISTINCT FROM v_before THEN RAISE EXCEPTION 'task project patch changed metadata: sync_delete_tasks__unguarded_20260628'; END IF;
END;
$task_project$;
NOTIFY pgrst, 'reload schema';
