-- Task mutation semantic convergence: field/intent support and helper/batch
-- timestamp handoff are one change. Preserve production owner/protocol/LWW/
-- tombstone/replay boundaries and private ACLs. Do not apply a whole fresh body.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $task_semantic_convergence$
DECLARE
  v_oid oid; v_body text; v_definition text; v_before_owner oid;
  v_before_acl aclitem[]; v_before_config text[];
  v_old text; v_new text; v_count integer;
BEGIN
  -- batch_upsert_tasks(jsonb[],uuid)
  v_oid:=pg_catalog.to_regprocedure('public.batch_upsert_tasks(jsonb[],uuid)');
  SELECT prosrc,proowner,proacl,proconfig INTO v_body,v_before_owner,v_before_acl,v_before_config
    FROM pg_catalog.pg_proc WHERE oid=v_oid;
  IF v_oid IS NULL OR md5(v_body)<>'b25e9f533a078a817e0846bb40b3acd8'
    OR v_before_owner<>'postgres'::regrole
    OR NOT(SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid=v_oid)
    OR v_before_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[]
    OR EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(v_before_acl,pg_catalog.acldefault('f',v_before_owner))) a
      WHERE a.grantee<>v_before_owner AND a.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION 'task semantic source/owner/path/private ACL drift: batch_upsert_tasks(jsonb[],uuid), body %',md5(v_body); END IF;
  -- declare field presence and typed optional fields
  v_old:=$patch_1_1$  v_has_content boolean;$patch_1_1$;
  v_new:=$patch_1_1$  v_has_content boolean;
  v_has_attachments boolean;
  v_has_tags boolean;
  v_priority text;
  v_due_date timestamptz;
  v_completed_at timestamptz;$patch_1_1$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.1 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- capture attachments/tags presence
  v_old:=$patch_1_2$    v_has_content := v_task ? 'content';$patch_1_2$;
  v_new:=$patch_1_2$    v_has_content := v_task ? 'content';
    v_has_attachments := v_task ? 'attachments';
    v_has_tags := v_task ? 'tags';$patch_1_2$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.2 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- accept dedicated attachment intent
  v_old:=$patch_1_3$    IF v_write_intent NOT IN ('task_full_upsert', 'task_text_update', 'task_structure_update', 'task_soft_delete') THEN$patch_1_3$;
  v_new:=$patch_1_3$    IF v_write_intent NOT IN ('task_full_upsert', 'task_text_update', 'task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN$patch_1_3$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.3 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- parse full-upsert optional fields
  v_old:=$patch_1_4$    v_cognitive := NULLIF(COALESCE(v_task->>'cognitiveLoad', v_task->>'cognitive_load'), '');$patch_1_4$;
  v_new:=$patch_1_4$    v_cognitive := NULLIF(COALESCE(v_task->>'cognitiveLoad', v_task->>'cognitive_load'), '');
    v_priority := NULLIF(v_task->>'priority', '');
    v_due_date := NULLIF(COALESCE(v_task->>'dueDate', v_task->>'due_date'), '')::timestamptz;
    v_completed_at := NULLIF(COALESCE(v_task->>'completedAt', v_task->>'completed_at'), '')::timestamptz;$patch_1_4$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.4 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- decline timestamp-less existing writes at batch boundary
  v_old:=$patch_1_5$    IF v_is_stale THEN$patch_1_5$;
  v_new:=$patch_1_5$    IF v_existing_exists AND v_payload_updated IS NULL THEN
      CONTINUE;
    END IF;

    IF v_is_stale THEN$patch_1_5$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.5 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- insert all supported fields
  v_old:=$patch_1_6$      attachments, expected_minutes, cognitive_load, wait_minutes, parking_meta, attention_meta$patch_1_6$;
  v_new:=$patch_1_6$      attachments, tags, priority, due_date, completed_at,
      expected_minutes, cognitive_load, wait_minutes, parking_meta, attention_meta$patch_1_6$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.6 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- use supplied attachments/tags and typed fields on insert
  v_old:=$patch_1_7$      '[]'::jsonb,
      v_expected,$patch_1_7$;
  v_new:=$patch_1_7$      CASE WHEN v_has_attachments THEN COALESCE(v_task->'attachments', '[]'::jsonb) ELSE '[]'::jsonb END,
      CASE WHEN v_has_tags THEN COALESCE(v_task->'tags', '[]'::jsonb) ELSE '[]'::jsonb END,
      v_priority,
      v_due_date,
      v_completed_at,
      v_expected,$patch_1_7$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.7 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves title
  v_old:=$patch_1_8$      title = CASE WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete') THEN existing.title ELSE EXCLUDED.title END,$patch_1_8$;
  v_new:=$patch_1_8$      title = CASE WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.title ELSE EXCLUDED.title END,$patch_1_8$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.8 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves content
  v_old:=$patch_1_9$        WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete') THEN existing.content$patch_1_9$;
  v_new:=$patch_1_9$        WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.content$patch_1_9$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.9 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves stage
  v_old:=$patch_1_10$      stage = CASE WHEN v_write_intent IN ('task_text_update', 'task_soft_delete') THEN existing.stage ELSE EXCLUDED.stage END,$patch_1_10$;
  v_new:=$patch_1_10$      stage = CASE WHEN v_write_intent IN ('task_text_update', 'task_soft_delete', 'task_attachment_update') THEN existing.stage ELSE EXCLUDED.stage END,$patch_1_10$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.10 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves parent_id
  v_old:=$patch_1_11$      parent_id = CASE WHEN v_write_intent IN ('task_text_update', 'task_soft_delete') THEN existing.parent_id ELSE EXCLUDED.parent_id END,$patch_1_11$;
  v_new:=$patch_1_11$      parent_id = CASE WHEN v_write_intent IN ('task_text_update', 'task_soft_delete', 'task_attachment_update') THEN existing.parent_id ELSE EXCLUDED.parent_id END,$patch_1_11$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.11 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves deletion state
  v_old:=$patch_1_12$        WHEN v_write_intent IN ('task_text_update', 'task_structure_update') THEN existing.deleted_at$patch_1_12$;
  v_new:=$patch_1_12$        WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.deleted_at$patch_1_12$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.12 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves "order"
  v_old:=$patch_1_13$      "order" = CASE WHEN v_write_intent = 'task_text_update' THEN existing."order" ELSE EXCLUDED."order" END,$patch_1_13$;
  v_new:=$patch_1_13$      "order" = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing."order" ELSE EXCLUDED."order" END,$patch_1_13$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.13 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves rank
  v_old:=$patch_1_14$      rank = CASE WHEN v_write_intent = 'task_text_update' THEN existing.rank ELSE EXCLUDED.rank END,$patch_1_14$;
  v_new:=$patch_1_14$      rank = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing.rank ELSE EXCLUDED.rank END,$patch_1_14$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.14 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves x
  v_old:=$patch_1_15$      x = CASE WHEN v_write_intent = 'task_text_update' THEN existing.x ELSE EXCLUDED.x END,$patch_1_15$;
  v_new:=$patch_1_15$      x = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing.x ELSE EXCLUDED.x END,$patch_1_15$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.15 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves y
  v_old:=$patch_1_16$      y = CASE WHEN v_write_intent = 'task_text_update' THEN existing.y ELSE EXCLUDED.y END,$patch_1_16$;
  v_new:=$patch_1_16$      y = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing.y ELSE EXCLUDED.y END,$patch_1_16$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.16 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves status
  v_old:=$patch_1_17$      status = CASE WHEN v_write_intent = 'task_structure_update' THEN existing.status ELSE EXCLUDED.status END,$patch_1_17$;
  v_new:=$patch_1_17$      status = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.status ELSE EXCLUDED.status END,$patch_1_17$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.17 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves short id
  v_old:=$patch_1_18$      short_id = EXCLUDED.short_id,$patch_1_18$;
  v_new:=$patch_1_18$      short_id = CASE WHEN v_write_intent = 'task_attachment_update' THEN existing.short_id ELSE EXCLUDED.short_id END,$patch_1_18$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.18 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- persist full/attachment fields without resetting unrelated intent fields
  v_old:=$patch_1_19$      attachments = COALESCE(existing.attachments, '[]'::jsonb),$patch_1_19$;
  v_new:=$patch_1_19$      attachments = CASE
        WHEN NOT v_has_attachments THEN existing.attachments
        WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_soft_delete') THEN existing.attachments
        ELSE EXCLUDED.attachments
      END,
      tags = CASE
        WHEN NOT v_has_tags THEN existing.tags
        WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.tags
        ELSE EXCLUDED.tags
      END,
      priority = CASE WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.priority ELSE EXCLUDED.priority END,
      due_date = CASE WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.due_date ELSE EXCLUDED.due_date END,
      completed_at = CASE WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.completed_at ELSE EXCLUDED.completed_at END,$patch_1_19$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.19 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves expected_minutes
  v_old:=$patch_1_20$      expected_minutes = CASE WHEN v_write_intent = 'task_structure_update' THEN existing.expected_minutes ELSE EXCLUDED.expected_minutes END,$patch_1_20$;
  v_new:=$patch_1_20$      expected_minutes = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.expected_minutes ELSE EXCLUDED.expected_minutes END,$patch_1_20$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.20 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves cognitive_load
  v_old:=$patch_1_21$      cognitive_load = CASE WHEN v_write_intent = 'task_structure_update' THEN existing.cognitive_load ELSE EXCLUDED.cognitive_load END,$patch_1_21$;
  v_new:=$patch_1_21$      cognitive_load = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.cognitive_load ELSE EXCLUDED.cognitive_load END,$patch_1_21$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.21 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves wait_minutes
  v_old:=$patch_1_22$      wait_minutes = CASE WHEN v_write_intent = 'task_structure_update' THEN existing.wait_minutes ELSE EXCLUDED.wait_minutes END,$patch_1_22$;
  v_new:=$patch_1_22$      wait_minutes = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.wait_minutes ELSE EXCLUDED.wait_minutes END,$patch_1_22$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.22 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves parking_meta
  v_old:=$patch_1_23$      parking_meta = CASE WHEN v_write_intent = 'task_structure_update' THEN existing.parking_meta ELSE EXCLUDED.parking_meta END,$patch_1_23$;
  v_new:=$patch_1_23$      parking_meta = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.parking_meta ELSE EXCLUDED.parking_meta END,$patch_1_23$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.23 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- attachment preserves attention metadata
  v_old:=$patch_1_24$        WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete') THEN existing.attention_meta$patch_1_24$;
  v_new:=$patch_1_24$        WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.attention_meta$patch_1_24$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 1.24 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  IF md5(v_body)<>'3d4071d53696a83ada13cb285156bccd' THEN RAISE EXCEPTION 'task semantic patch postimage mismatch: batch_upsert_tasks(jsonb[],uuid)'; END IF;
  SELECT pg_catalog.pg_get_functiondef(v_oid) INTO v_definition;
  EXECUTE replace(v_definition,(SELECT prosrc FROM pg_catalog.pg_proc WHERE oid=v_oid),v_body);
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_proc WHERE oid=v_oid AND
    (proowner IS DISTINCT FROM v_before_owner OR proacl IS DISTINCT FROM v_before_acl OR proconfig IS DISTINCT FROM v_before_config))
  THEN RAISE EXCEPTION 'task semantic mutation changed owner/ACL/search_path: batch_upsert_tasks(jsonb[],uuid)'; END IF;
  -- sync_upsert_task__unguarded_20260628(jsonb)
  v_oid:=pg_catalog.to_regprocedure('public.sync_upsert_task__unguarded_20260628(jsonb)');
  SELECT prosrc,proowner,proacl,proconfig INTO v_body,v_before_owner,v_before_acl,v_before_config
    FROM pg_catalog.pg_proc WHERE oid=v_oid;
  IF v_oid IS NULL OR md5(v_body)<>'062a87f0447431ebd5ce929ee528da2f'
    OR v_before_owner<>'postgres'::regrole
    OR NOT(SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid=v_oid)
    OR v_before_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[]
    OR EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(v_before_acl,pg_catalog.acldefault('f',v_before_owner))) a
      WHERE a.grantee<>v_before_owner AND a.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION 'task semantic source/owner/path/private ACL drift: sync_upsert_task__unguarded_20260628(jsonb), body %',md5(v_body); END IF;
  -- normalize the same accepted task aliases before validation
  v_old:=$patch_2_1$  v_payload_stage := (v_task->>'stage')::INTEGER;
  v_payload_parent := (v_task->>'parent_id')::UUID;
  v_payload_deleted := (v_task->>'deleted_at')::TIMESTAMPTZ;$patch_2_1$;
  v_new:=$patch_2_1$  v_payload_stage := NULLIF(v_task->>'stage', '')::INTEGER;
  v_payload_parent := NULLIF(COALESCE(v_task->>'parentId', v_task->>'parent_id'), '')::UUID;
  v_payload_deleted := NULLIF(COALESCE(v_task->>'deletedAt', v_task->>'deleted_at'), '')::TIMESTAMPTZ;$patch_2_1$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 2.1 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- pair batch timestamp fence with validated fallback and authoritative changed-fields helper
  v_old:=$patch_2_2$  IF v_existing_project_id IS NULL THEN
    v_changed_fields := jsonb_build_array('insert');
  ELSE
    IF v_existing_stage IS DISTINCT FROM v_payload_stage THEN
      v_changed_fields := v_changed_fields || jsonb_build_array('stage');
    END IF;
    IF v_existing_parent IS DISTINCT FROM v_payload_parent THEN
      v_changed_fields := v_changed_fields || jsonb_build_array('parent_id');
    END IF;
    IF (v_task ? 'content') AND v_existing_content IS DISTINCT FROM (v_task->>'content') THEN
      v_changed_fields := v_changed_fields || jsonb_build_array('content');
    END IF;
    IF v_existing_title IS DISTINCT FROM (v_task->>'title') THEN
      v_changed_fields := v_changed_fields || jsonb_build_array('title');
    END IF;
    IF v_existing_deleted IS DISTINCT FROM v_payload_deleted THEN
      v_changed_fields := v_changed_fields || jsonb_build_array('deleted_at');
    END IF;
    IF v_existing_attention_meta IS DISTINCT FROM (v_task->'attention_meta') THEN
      v_changed_fields := v_changed_fields || jsonb_build_array('attention_meta');
    END IF;
  END IF;

  v_task_for_write := v_task;$patch_2_2$;
  v_new:=$patch_2_2$  v_task_for_write := v_task;
  -- The helper already validated sync_extract_local_updated, which may come
  -- from base_updated_at. Carry that exact baseline into the batch boundary.
  IF v_local_updated IS NOT NULL
    AND NOT (v_task_for_write ? 'updated_at')
    AND NOT (v_task_for_write ? 'updatedAt')
  THEN
    v_task_for_write := jsonb_set(v_task_for_write, '{updated_at}', to_jsonb(v_local_updated::TEXT), true);
  END IF;

  v_changed_fields := public.sync_task_changed_fields(v_task_id, v_task);
  IF v_changed_fields IS NULL THEN
    v_changed_fields := jsonb_build_array('insert');
  END IF;$patch_2_2$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 2.2 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- quarantine result agrees with stored decision for missing timestamp
  v_old:=$patch_2_3$      'status', 'remote-newer',
      'decision', CASE WHEN v_quarantine_id IS NULL THEN 'rejected' ELSE 'quarantined' END,$patch_2_3$;
  v_new:=$patch_2_3$      'status', CASE WHEN v_quarantine_id IS NULL THEN 'remote-newer' ELSE 'quarantined' END,
      'decision', CASE WHEN v_quarantine_id IS NULL THEN 'rejected' ELSE 'quarantined' END,$patch_2_3$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 2.3 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  -- quarantine mode reports its actual nonapplied state
  v_old:=$patch_2_4$      'status', 'remote-newer',
      'decision', 'quarantined',
      'reason', 'sync_quarantine',$patch_2_4$;
  v_new:=$patch_2_4$      'status', 'quarantined',
      'decision', 'quarantined',
      'reason', 'sync_quarantine',$patch_2_4$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 2.4 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  IF md5(v_body)<>'aa2ebc9f6eb29bf37be44970cbc36c71' THEN RAISE EXCEPTION 'task semantic patch postimage mismatch: sync_upsert_task__unguarded_20260628(jsonb)'; END IF;
  SELECT pg_catalog.pg_get_functiondef(v_oid) INTO v_definition;
  EXECUTE replace(v_definition,(SELECT prosrc FROM pg_catalog.pg_proc WHERE oid=v_oid),v_body);
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_proc WHERE oid=v_oid AND
    (proowner IS DISTINCT FROM v_before_owner OR proacl IS DISTINCT FROM v_before_acl OR proconfig IS DISTINCT FROM v_before_config))
  THEN RAISE EXCEPTION 'task semantic mutation changed owner/ACL/search_path: sync_upsert_task__unguarded_20260628(jsonb)'; END IF;
  -- sync_delete_tasks__unguarded_20260628(jsonb)
  v_oid:=pg_catalog.to_regprocedure('public.sync_delete_tasks__unguarded_20260628(jsonb)');
  SELECT prosrc,proowner,proacl,proconfig INTO v_body,v_before_owner,v_before_acl,v_before_config
    FROM pg_catalog.pg_proc WHERE oid=v_oid;
  IF v_oid IS NULL OR md5(v_body)<>'4a0e498aaf7c9e31954be15ad4f46666'
    OR v_before_owner<>'postgres'::regrole
    OR NOT(SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid=v_oid)
    OR v_before_config IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
    OR EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(v_before_acl,pg_catalog.acldefault('f',v_before_owner))) a
      WHERE a.grantee<>v_before_owner AND a.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION 'task semantic source/owner/path/private ACL drift: sync_delete_tasks__unguarded_20260628(jsonb), body %',md5(v_body); END IF;
  -- evaluate purge side effects once and correlate count with attachment paths
  v_old:=$patch_3_1$    SELECT (public.purge_tasks_v3(v_project_id, v_task_ids)).*
      INTO v_deleted_count, v_attachment_paths;$patch_3_1$;
  v_new:=$patch_3_1$    SELECT purged.purged_count, purged.attachment_paths
      INTO v_deleted_count, v_attachment_paths
      FROM public.purge_tasks_v3(v_project_id, v_task_ids) AS purged;$patch_3_1$;
  v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
  IF v_count<>1 THEN RAISE EXCEPTION 'task semantic patch 3.1 expected 1 exact source occurrence, got %',v_count; END IF;
  v_body:=replace(v_body,v_old,v_new);
  IF md5(v_body)<>'1946c374de14cf2d6089faafea0f5d53' THEN RAISE EXCEPTION 'task semantic patch postimage mismatch: sync_delete_tasks__unguarded_20260628(jsonb)'; END IF;
  SELECT pg_catalog.pg_get_functiondef(v_oid) INTO v_definition;
  EXECUTE replace(v_definition,(SELECT prosrc FROM pg_catalog.pg_proc WHERE oid=v_oid),v_body);
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_proc WHERE oid=v_oid AND
    (proowner IS DISTINCT FROM v_before_owner OR proacl IS DISTINCT FROM v_before_acl OR proconfig IS DISTINCT FROM v_before_config))
  THEN RAISE EXCEPTION 'task semantic mutation changed owner/ACL/search_path: sync_delete_tasks__unguarded_20260628(jsonb)'; END IF;
END;
$task_semantic_convergence$;
COMMENT ON FUNCTION public.batch_upsert_tasks(jsonb[],uuid) IS
  'Owner-scoped bounded task batch, complete supported fields and attachment-only intent; existing writes require a task timestamp.';
COMMENT ON FUNCTION public.sync_upsert_task__unguarded_20260628(jsonb) IS
  'Private task mutation body; carries validated local/base timestamp into the batch and records consistent quarantine status.';
COMMENT ON FUNCTION public.sync_delete_tasks__unguarded_20260628(jsonb) IS
  'Private owner/finite-baseline delete body; purge count and paths come from one side-effecting function evaluation.';
NOTIFY pgrst,'reload schema';
