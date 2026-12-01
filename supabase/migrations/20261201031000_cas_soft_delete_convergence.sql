-- Close the valid CAS soft-delete path without legacy percentage/50-row gates.
-- Public 100-ID/type limits, active owner, protocol, locks, baselines, replay and
-- original soft-deleted rows/content remain unchanged. No historical helper edit.
DO $cas_soft_delete$
DECLARE v_oid oid:=to_regprocedure('public.sync_delete_tasks__unguarded_20260628(jsonb)');
 v_body text; v_before jsonb; v_definition text; v_old text; v_new text;
BEGIN
 SELECT prosrc,to_jsonb(p.*)-'prosrc' INTO v_body,v_before FROM pg_proc p WHERE oid=v_oid;
 IF v_oid IS NULL OR md5(v_body)<>'d931b45f14cc122972e849dd8c0af888'
   OR NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid=v_oid AND proowner='postgres'::regrole AND prosecdef
     AND proconfig=ARRAY['search_path=public, pg_temp']::text[])
   OR EXISTS(SELECT 1 FROM pg_proc p,LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
     WHERE p.oid=v_oid AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE')
 THEN RAISE EXCEPTION 'unreviewed CAS soft-delete helper source/owner/ACL'; END IF;
 v_old:=$old_soft$    v_deleted_count := public.safe_delete_tasks(v_task_ids, v_project_id);$old_soft$;
 v_new:=$new_soft$    -- The public wrapper already bounds 100 IDs; owner, active-project and
    -- per-task finite baselines above have locked and filtered this exact set.
    -- Keep rows/content/IDs restorable and let the existing triggers cascade.
    UPDATE public.tasks AS t SET deleted_at=now()
      WHERE t.id=ANY(v_task_ids) AND t.project_id=v_project_id AND t.deleted_at IS NULL;
    GET DIAGNOSTICS v_deleted_count=ROW_COUNT;$new_soft$;
 IF (length(v_body)-length(replace(v_body,v_old,'')))/length(v_old)<>1 THEN RAISE EXCEPTION 'CAS soft-delete marker drift'; END IF;
 v_body:=replace(v_body,v_old,v_new);
 IF md5(v_body)<>'a4709f70276ceab3d954e656a552bc12' THEN RAISE EXCEPTION 'CAS soft-delete postimage drift'; END IF;
 SELECT pg_get_functiondef(v_oid) INTO v_definition;
 EXECUTE replace(v_definition,(SELECT prosrc FROM pg_proc WHERE oid=v_oid),v_body);
 IF (SELECT to_jsonb(p.*)-'prosrc' FROM pg_proc p WHERE oid=v_oid) IS DISTINCT FROM v_before THEN RAISE EXCEPTION 'CAS soft-delete changed non-body metadata'; END IF;
 PERFORM pg_notify('pgrst','reload schema');
END;
$cas_soft_delete$;
