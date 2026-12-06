-- Forward convergence for the current checkout and reviewed live task-helper body.
-- Legacy fresh-init service_role ACL is preserved, never granted on production.
-- Durable task-delete replay boundary.
-- Forward-only body convergence for the private task upsert helper. The public
-- wrapper, owner/protocol/LWW ordering, ACLs and operation identity stay
-- unchanged. A purged/tombstoned task returns a durable remote-newer receipt
-- instead of resurrecting content or raising an unclassifiable Task project
-- mismatch. The boundary also:
--   * classifies a tombstone by task id (its primary key), never by the payload
--     project, and fails closed when the tombstone belongs to another owner;
--   * recovers deletion evidence from the owner-scoped DELETE audit when a
--     legacy purge left no tombstone;
--   * allows only an explicit restore (task_soft_delete + deletedAt NULL) to
--     write over a soft-deleted row, so partial writes stay stale no-ops.
-- Idempotent: a database whose helper already has the postimage body is left
-- unchanged, so running this after init-supabase.sql is safe.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $task_delete_boundary$
DECLARE
  v_oid oid:=pg_catalog.to_regprocedure('public.sync_upsert_task__unguarded_20260628(jsonb)');
  v_body text; v_definition text; v_old text; v_new text; v_count integer;
  v_before_owner oid; v_before_acl aclitem[]; v_before_config text[];
  v_already_converged boolean:=false;
  v_legacy_init boolean:=false;
  v_expected_postimage text;
  v_expected_strict_postimage text;
BEGIN
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'task delete boundary requires the reviewed private task helper';
  END IF;
  SELECT replace(prosrc,chr(13) || chr(10),chr(10)),proowner,proacl,proconfig
    INTO v_body,v_before_owner,v_before_acl,v_before_config
    FROM pg_catalog.pg_proc WHERE oid=v_oid;
  IF v_body IS NULL
    OR md5(v_body) NOT IN ('a663e46d0e8fe0e3133b192c8e63ac0f','2206f1ab8265adf005e3694d47d73fb0',
      '69fb05bd991722d9bab94181f1f6af0d','8068cbd99b5973320690e3d57587a604',
      '4a90099fceb08c61544af6879785656a','632be2fd651f817eeaabf0f862c7bad0')
    OR v_before_owner<>'postgres'::regrole
    OR NOT(SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid=v_oid)
    OR v_before_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[]
    OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p,
      LATERAL pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
      WHERE p.oid=v_oid AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE'
        AND NOT(md5(v_body) IN ('69fb05bd991722d9bab94181f1f6af0d','8068cbd99b5973320690e3d57587a604','632be2fd651f817eeaabf0f862c7bad0')
          AND a.grantee='service_role'::regrole))
  THEN
    RAISE EXCEPTION 'task delete boundary source/owner/path/private ACL drift: body %',md5(v_body);
  END IF;

  v_legacy_init:=md5(v_body) IN ('69fb05bd991722d9bab94181f1f6af0d','8068cbd99b5973320690e3d57587a604','632be2fd651f817eeaabf0f862c7bad0');
  v_expected_postimage:=CASE WHEN v_legacy_init THEN '8068cbd99b5973320690e3d57587a604'
    ELSE '2206f1ab8265adf005e3694d47d73fb0' END;
  v_expected_strict_postimage:=CASE WHEN v_legacy_init THEN '632be2fd651f817eeaabf0f862c7bad0' ELSE '4a90099fceb08c61544af6879785656a' END;
  IF md5(v_body) IN (v_expected_postimage,v_expected_strict_postimage) THEN
    v_already_converged:=true;
  END IF;

  IF NOT v_already_converged THEN
    v_old:=$declaration$  v_audit_id BIGINT;$declaration$;
    v_new:=$declaration$  v_audit_id BIGINT;
  v_tombstone_deleted TIMESTAMPTZ;
  v_tombstone_owner UUID;
  v_deleted_evidence TIMESTAMPTZ;$declaration$;
    v_old:=replace(v_old,chr(13) || chr(10),chr(10));
    v_new:=replace(v_new,chr(13) || chr(10),chr(10));
    v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
    IF v_count<>1 THEN
      RAISE EXCEPTION 'task delete boundary declaration marker count %',v_count;
    END IF;
    v_body:=replace(v_body,v_old,v_new);

    v_old:=$terminal$  IF v_existing_project_id IS NOT NULL
    AND v_local_updated IS NOT NULL
    AND v_existing_updated IS NOT NULL
    AND v_existing_updated > v_local_updated + v_skew_grace
  THEN$terminal$;
    v_new:=$terminal$  -- task_tombstones is keyed by task_id alone, so classify the tombstone by
  -- task id (not by the payload project) and by its owning project.
  SELECT tt.deleted_at,p.owner_id INTO v_tombstone_deleted,v_tombstone_owner
    FROM public.task_tombstones tt
    LEFT JOIN public.projects p ON p.id=tt.project_id
    WHERE tt.task_id=v_task_id;

  IF v_tombstone_deleted IS NOT NULL AND v_tombstone_owner IS DISTINCT FROM v_user THEN
    v_result:=jsonb_build_object('status','unauthorized','decision','rejected','reason','task_not_owned');
    INSERT INTO public.sync_operation_log (operation_id,user_id,entity_type,entity_id,
      status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,
      payload_digest,result_payload)
    VALUES (v_op_id,v_user,'task',v_task_id,'unauthorized',
      'task_not_owned',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,
      v_payload_digest,v_result);
    RETURN v_result;
  END IF;

  -- A legacy purge that lost its tombstone still leaves an owner-scoped DELETE
  -- audit row; treat that as deletion evidence so stale snapshots cannot
  -- resurrect the row.
  IF v_tombstone_deleted IS NULL AND v_existing_project_id IS NULL THEN
    SELECT max(deleted.changed_at) INTO v_deleted_evidence
    FROM (
      SELECT a.changed_at FROM public.task_change_audit a
      WHERE a.task_id=v_task_id AND a.op='DELETE' AND a.owner_id=v_user
      UNION ALL
      SELECT ar.changed_at FROM public.task_change_audit_archive ar
      WHERE ar.task_id=v_task_id AND ar.op='DELETE' AND ar.owner_id=v_user
    ) AS deleted;
  END IF;

  IF v_tombstone_deleted IS NOT NULL OR v_deleted_evidence IS NOT NULL THEN
    v_result:=jsonb_build_object(
      'status','remote-newer','decision','rejected','reason','remote-tombstone',
      'operation_id',v_op_id,'task_id',v_task_id,
      'remote_updated_at',COALESCE(v_existing_updated,v_tombstone_deleted,v_deleted_evidence),
      'changed_fields',v_changed_fields
    );
    INSERT INTO public.sync_operation_log (
      operation_id,user_id,entity_type,entity_id,status,reject_reason,
      protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,
      payload_digest,result_payload
    ) VALUES (
      v_op_id,v_user,'task',v_task_id,'remote-newer','remote-tombstone',
      v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,
      v_payload_digest,v_result
    );
    RETURN v_result;
  END IF;

  -- Only an explicit restore (task_soft_delete with deletedAt NULL) may write
  -- over a soft-deleted row; any other intent is a stale partial write.
  IF v_existing_project_id IS NOT NULL AND v_existing_deleted IS NOT NULL
    AND COALESCE(NULLIF(v_task->>'write_intent',''),NULLIF(v_task->>'writeIntent',''),'task_full_upsert')
      IN ('task_full_upsert','task_text_update','task_structure_update','task_attachment_update')
  THEN
    v_result:=jsonb_build_object(
      'status','remote-newer','decision','rejected','reason','task_deleted',
      'operation_id',v_op_id,'task_id',v_task_id,
      'remote_updated_at',v_existing_updated,
      'changed_fields',v_changed_fields
    );
    INSERT INTO public.sync_operation_log (
      operation_id,user_id,entity_type,entity_id,status,reject_reason,
      protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,
      payload_digest,result_payload
    ) VALUES (
      v_op_id,v_user,'task',v_task_id,'remote-newer','task_deleted',
      v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,
      v_payload_digest,v_result
    );
    RETURN v_result;
  END IF;

  IF v_existing_project_id IS NOT NULL
    AND v_local_updated IS NOT NULL
    AND v_existing_updated IS NOT NULL
    AND v_existing_updated > v_local_updated + v_skew_grace
  THEN$terminal$;
    v_old:=replace(v_old,chr(13) || chr(10),chr(10));
    v_new:=replace(v_new,chr(13) || chr(10),chr(10));
    v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
    IF v_count<>1 THEN
      RAISE EXCEPTION 'task delete boundary terminal marker count %',v_count;
    END IF;
    v_body:=replace(v_body,v_old,v_new);

    IF md5(v_body)<>v_expected_postimage THEN
      RAISE EXCEPTION 'task delete boundary postimage mismatch: %',md5(v_body);
    END IF;

    SELECT replace(pg_catalog.pg_get_functiondef(v_oid),chr(13) || chr(10),chr(10)) INTO v_definition;
    EXECUTE replace(v_definition,(SELECT replace(prosrc,chr(13) || chr(10),chr(10)) FROM pg_catalog.pg_proc WHERE oid=v_oid),v_body);
  END IF;

  -- A write-intent label without an explicit deletion field is not a restore.
  IF md5(v_body)<>v_expected_strict_postimage THEN
    v_old:=$explicit_restore$    AND COALESCE(NULLIF(v_task->>'write_intent',''),NULLIF(v_task->>'writeIntent',''),'task_full_upsert')
      IN ('task_full_upsert','task_text_update','task_structure_update','task_attachment_update')$explicit_restore$;
    v_new:=$explicit_restore$    AND (
      COALESCE(NULLIF(v_task->>'write_intent',''),NULLIF(v_task->>'writeIntent',''),'task_full_upsert')
        IS DISTINCT FROM 'task_soft_delete'
      OR (v_payload_deleted IS NULL
        AND COALESCE(v_task->'deletedAt',v_task->'deleted_at') IS DISTINCT FROM 'null'::jsonb)
      OR (v_task ? 'deletedAt' AND v_task ? 'deleted_at'
        AND v_task->'deletedAt' IS DISTINCT FROM v_task->'deleted_at')
    )$explicit_restore$;
    v_old:=replace(v_old,chr(13) || chr(10),chr(10));
    v_new:=replace(v_new,chr(13) || chr(10),chr(10));
    v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
    IF v_count<>1 THEN RAISE EXCEPTION 'task explicit restore marker count %',v_count; END IF;
    v_body:=replace(v_body,v_old,v_new);
    IF md5(v_body)<>v_expected_strict_postimage THEN
      RAISE EXCEPTION 'task explicit restore postimage mismatch: %',md5(v_body);
    END IF;
    SELECT replace(pg_catalog.pg_get_functiondef(v_oid),chr(13) || chr(10),chr(10)) INTO v_definition;
    EXECUTE replace(v_definition,(SELECT replace(prosrc,chr(13) || chr(10),chr(10)) FROM pg_catalog.pg_proc WHERE oid=v_oid),v_body);
  END IF;

  IF EXISTS(SELECT 1 FROM pg_catalog.pg_proc WHERE oid=v_oid AND (
      proowner IS DISTINCT FROM v_before_owner
      OR proacl IS DISTINCT FROM v_before_acl
      OR proconfig IS DISTINCT FROM v_before_config
      OR prosecdef IS DISTINCT FROM true
    ))
  THEN
    RAISE EXCEPTION 'task delete boundary changed non-body function metadata';
  END IF;
END;
$task_delete_boundary$;
COMMENT ON FUNCTION public.sync_upsert_task__unguarded_20260628(jsonb) IS
  'Owner/protocol/LWW task upsert; tombstone, delete-audit and soft-delete replay return a durable remote-newer receipt without mutating task data.';
NOTIFY pgrst,'reload schema';
