BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- Reassert the full task-only restore witness checks after the initial candidate
-- migration. This is idempotent and keeps the operation terminal/owner-bound.
CREATE OR REPLACE FUNCTION public.sync_restore_task_only_v1(payload JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_project_id UUID := NULLIF(payload->>'project_id', '')::UUID;
  v_deleted_task_id UUID := NULLIF(payload->>'deleted_task_id', '')::UUID;
  v_expected_deleted_at TIMESTAMPTZ;
  v_expected_deleted_ms BIGINT;
  v_declared_digest TEXT := NULLIF(payload->>'manifest_digest', '');
  v_restore_operation_id UUID := NULLIF(payload->>'restore_operation_id', '')::UUID;
  v_manifest public.task_structure_operation_manifests%ROWTYPE;
  v_receipt public.task_structure_task_only_restore_receipts%ROWTYPE;
  v_member public.task_structure_operation_members%ROWTYPE;
  v_root public.tasks%ROWTYPE;
  v_member_count INTEGER;
  v_deleted_member_count INTEGER;
  v_restored_revision BIGINT;
  v_restore_digest TEXT;
  v_changed INTEGER;
BEGIN
  IF v_owner IS NULL OR v_operation_id IS NULL OR v_project_id IS NULL OR v_deleted_task_id IS NULL OR v_restore_operation_id IS NULL OR NULLIF(payload->>'expected_deleted_at', '') IS NULL THEN
    RETURN jsonb_build_object('status','unauthorized','reason','missing required fields');
  END IF;
  BEGIN
    v_expected_deleted_at := (payload->>'expected_deleted_at')::TIMESTAMPTZ;
    v_expected_deleted_ms := floor(extract(epoch FROM v_expected_deleted_at)*1000)::BIGINT;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
    RETURN jsonb_build_object('status','rejected','reason','invalid_expected_deleted_at');
  END;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_operation_id::TEXT,0));
  SELECT * INTO v_manifest FROM public.task_structure_operation_manifests m WHERE m.operation_id=v_operation_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','rejected','reason','manifest_not_found'); END IF;
  IF v_manifest.owner_id<>v_owner OR v_manifest.kind<>'keep-children' THEN RETURN jsonb_build_object('status','rejected','reason','manifest_not_owned'); END IF;
  IF v_manifest.project_id<>v_project_id THEN RETURN jsonb_build_object('status','rejected','reason','manifest_project_mismatch'); END IF;
  PERFORM 1 FROM public.projects p WHERE p.id=v_project_id AND p.owner_id=v_owner AND p.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','rejected','reason','project_not_owned_or_deleted'); END IF;
  IF payload ? 'manifest_digest' AND v_declared_digest IS DISTINCT FROM v_manifest.manifest_digest THEN RETURN jsonb_build_object('status','rejected','reason','manifest_digest_mismatch'); END IF;
  v_restore_digest := public.task_structure_manifest_digest(v_owner,v_project_id,v_restore_operation_id,'task-only-restore',jsonb_build_object('source_operation_id',v_operation_id,'deleted_task_id',v_deleted_task_id,'expected_deleted_at_ms',v_expected_deleted_ms,'manifest_digest',v_manifest.manifest_digest));
  SELECT * INTO v_receipt FROM public.task_structure_task_only_restore_receipts r WHERE r.operation_id=v_operation_id FOR UPDATE;
  IF FOUND THEN
    IF v_receipt.owner_id<>v_owner OR v_receipt.project_id<>v_project_id OR v_receipt.deleted_task_id<>v_deleted_task_id OR v_receipt.manifest_digest<>v_manifest.manifest_digest THEN RETURN jsonb_build_object('status','rejected','reason','receipt_identity_mismatch'); END IF;
    IF v_receipt.restore_operation_id=v_restore_operation_id THEN
      IF v_receipt.request_digest=v_restore_digest AND floor(extract(epoch FROM v_receipt.expected_deleted_at)*1000)::BIGINT=v_expected_deleted_ms THEN
        RETURN jsonb_build_object('status','idempotent-replay','operation_id',v_operation_id,'restore_operation_id',v_restore_operation_id,'project_id',v_project_id,'deleted_task_id',v_deleted_task_id,'expected_deleted_at',v_expected_deleted_at,'manifest_digest',v_manifest.manifest_digest,'request_digest',v_receipt.request_digest,'restored_revision',v_receipt.restored_revision::TEXT,'restored_count',1,'connection_count',0,'restored_connection_count',0);
      END IF;
      RETURN jsonb_build_object('status','rejected','reason','restore_request_mismatch');
    END IF;
    RETURN jsonb_build_object('status','rejected','reason','task_only_already_restored','operation_id',v_operation_id,'restore_operation_id',v_receipt.restore_operation_id,'project_id',v_receipt.project_id,'deleted_task_id',v_receipt.deleted_task_id,'expected_deleted_at',v_receipt.expected_deleted_at,'manifest_digest',v_receipt.manifest_digest);
  END IF;
  IF v_manifest.status='restored' THEN RETURN jsonb_build_object('status','rejected','reason','operation_already_restored'); END IF;
  IF v_manifest.status<>'applied' THEN RETURN jsonb_build_object('status','rejected','reason','operation_not_applied'); END IF;
  SELECT count(*) INTO v_member_count FROM public.task_structure_operation_members m WHERE m.operation_id=v_operation_id;
  IF v_member_count<>v_manifest.member_count OR v_member_count<1 THEN RETURN jsonb_build_object('status','rejected','reason','member_count_mismatch'); END IF;
  SELECT count(*) INTO v_deleted_member_count FROM public.task_structure_operation_members m WHERE m.operation_id=v_operation_id AND m.pre_deleted_at IS NULL AND m.post_deleted_at IS NOT NULL;
  IF v_deleted_member_count<>1 THEN RETURN jsonb_build_object('status','rejected','reason','deleted_parent_identity_mismatch'); END IF;
  SELECT * INTO v_member FROM public.task_structure_operation_members m WHERE m.operation_id=v_operation_id AND m.task_id=v_deleted_task_id AND m.pre_deleted_at IS NULL AND m.post_deleted_at IS NOT NULL;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','rejected','reason','deleted_task_identity_mismatch'); END IF;
  IF floor(extract(epoch FROM v_member.post_deleted_at)*1000)::BIGINT IS DISTINCT FROM v_expected_deleted_ms THEN RETURN jsonb_build_object('status','rejected','reason','deletion_time_mismatch'); END IF;
  IF v_member.post_parent_id IS DISTINCT FROM v_member.pre_parent_id OR v_member.post_stage IS NOT NULL OR v_member.post_order IS DISTINCT FROM v_member.pre_order OR v_member.post_rank IS DISTINCT FROM v_member.pre_rank OR v_member.post_x IS DISTINCT FROM v_member.pre_x OR v_member.post_y IS DISTINCT FROM v_member.pre_y OR v_member.post_short_id IS DISTINCT FROM v_member.pre_short_id OR v_member.post_parking_meta IS NOT NULL THEN RETURN jsonb_build_object('status','rejected','reason','malformed_manifest_root_postimage'); END IF;
  SELECT * INTO v_root FROM public.tasks t WHERE t.id=v_deleted_task_id AND t.project_id=v_project_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','rejected','reason','member_missing'); END IF;
  IF EXISTS (SELECT 1 FROM public.task_tombstones tt WHERE tt.task_id=v_deleted_task_id AND tt.project_id=v_project_id) THEN RETURN jsonb_build_object('status','rejected','reason','task_tombstoned'); END IF;
  IF v_root.deleted_at IS NULL THEN RETURN jsonb_build_object('status','rejected','reason','root_not_deleted'); END IF;
  IF v_root.deleted_at IS DISTINCT FROM v_member.post_deleted_at OR v_root.structure_revision IS DISTINCT FROM v_member.post_structure_revision OR v_root.parent_id IS DISTINCT FROM v_member.post_parent_id OR v_root.stage IS DISTINCT FROM v_member.post_stage OR v_root."order" IS DISTINCT FROM v_member.post_order OR v_root.rank IS DISTINCT FROM v_member.post_rank OR v_root.x IS DISTINCT FROM v_member.post_x OR v_root.y IS DISTINCT FROM v_member.post_y OR v_root.short_id IS DISTINCT FROM v_member.post_short_id OR v_root.parking_meta IS DISTINCT FROM v_member.post_parking_meta THEN RETURN jsonb_build_object('status','rejected','reason','root_postimage_mismatch'); END IF;
  PERFORM 1 FROM public.tasks t WHERE t.project_id=v_project_id AND t.parent_id=v_deleted_task_id ORDER BY t.id FOR UPDATE;
  PERFORM 1 FROM public.connections c WHERE c.project_id=v_project_id AND (c.source_id=v_deleted_task_id OR c.target_id=v_deleted_task_id) ORDER BY c.id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.tasks t WHERE t.project_id=v_project_id AND t.parent_id=v_deleted_task_id AND t.deleted_at IS NULL) THEN RETURN jsonb_build_object('status','rejected','reason','live_child_exists'); END IF;
  IF EXISTS (SELECT 1 FROM public.connections c WHERE c.project_id=v_project_id AND c.deleted_at IS NULL AND (c.source_id=v_deleted_task_id OR c.target_id=v_deleted_task_id)) THEN RETURN jsonb_build_object('status','rejected','reason','active_connection_exists'); END IF;
  UPDATE public.tasks t SET parent_id=NULL,stage=NULL,parking_meta=NULL,deleted_at=NULL,updated_at=now() WHERE t.id=v_deleted_task_id AND t.project_id=v_project_id AND t.deleted_at=v_expected_deleted_at AND t.structure_revision=v_member.post_structure_revision RETURNING t.structure_revision INTO v_restored_revision;
  GET DIAGNOSTICS v_changed=ROW_COUNT;
  IF v_changed<>1 OR v_restored_revision IS DISTINCT FROM v_member.post_structure_revision+1 THEN RAISE EXCEPTION 'task-only restore postcondition mismatch' USING ERRCODE='P0001'; END IF;
  INSERT INTO public.task_structure_task_only_restore_receipts(operation_id,owner_id,project_id,deleted_task_id,expected_deleted_at,restore_operation_id,request_digest,manifest_digest,restored_revision) VALUES(v_operation_id,v_owner,v_project_id,v_deleted_task_id,v_expected_deleted_at,v_restore_operation_id,v_restore_digest,v_manifest.manifest_digest,v_restored_revision);
  RETURN jsonb_build_object('status','applied','operation_id',v_operation_id,'restore_operation_id',v_restore_operation_id,'project_id',v_project_id,'deleted_task_id',v_deleted_task_id,'expected_deleted_at',v_expected_deleted_at,'manifest_digest',v_manifest.manifest_digest,'request_digest',v_restore_digest,'restored_revision',v_restored_revision::TEXT,'restored_count',1,'connection_count',0,'restored_connection_count',0);
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_restore_task_only_v1(JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_restore_task_only_v1(JSONB) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
