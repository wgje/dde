BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';

-- Repair command-domain task writes. The offline command envelope carries
-- writeIntent under intent (src/app/core/services/sync/offline-sync-command-replay-adapter.ts
-- readWriteIntent); sync_upsert_task reads it only on the task object and
-- quarantines a changed row without one. The command log stores the normalized
-- intent column and the raw envelope, so the forwarder prefers NEW.intent and
-- falls back to NEW.envelope->'intent'. This convergence accepts only the exact
-- reviewed bodies (154/6b before the receipt guard; d308/a302/771 after it) and the terminal r161
-- body (d35c14e7dbc1befe97ffdc5d5dac8f8d), validates owner/security/search_path/ACL before any
-- mutation, then installs the static terminal definition. Any other body fails
-- closed. The static body also installs the 20261206040000 receipt guard, so
-- 154/6b converge to the same terminal state. scripts/init-supabase.sql carries
-- this same terminal block statically, so applying this file after init is a
-- verified no-op.

DO $r161_write_intent_guard$
DECLARE
  v_body_hash TEXT;
  v_function_oid OID;
  v_owner OID;
  v_secdef BOOLEAN;
  v_config TEXT[];
  v_acl ACLITEM[];
  v_trigger_count INTEGER;
BEGIN
  SELECT md5(replace(p.prosrc, chr(13) || chr(10), chr(10))),
         p.oid, p.proowner, p.prosecdef, p.proconfig, p.proacl
    INTO v_body_hash, v_function_oid, v_owner, v_secdef, v_config, v_acl
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'sync_apply_command_domain_tables'
      AND p.pronargs = 0
      AND p.prorettype = 'trigger'::regtype;
  IF v_body_hash IS NULL THEN
    RAISE EXCEPTION 'r161 command domain apply function is missing';
  END IF;
  IF v_owner IS DISTINCT FROM 'postgres'::regrole::oid
     OR v_secdef IS DISTINCT FROM TRUE
     OR v_config IS DISTINCT FROM ARRAY['search_path=public, extensions, pg_temp']::text[]
     OR pg_catalog.has_function_privilege('anon', v_function_oid, 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', v_function_oid, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', v_function_oid, 'EXECUTE')
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.aclexplode(COALESCE(v_acl, pg_catalog.acldefault('f', v_owner))) a
       WHERE a.privilege_type <> 'EXECUTE'
         OR a.grantee NOT IN (v_owner, 'service_role'::regrole::oid)
         OR (a.grantee <> v_owner AND a.is_grantable)
     ) THEN
    RAISE EXCEPTION 'r161 preimage function metadata drift';
  END IF;
  SELECT count(*) INTO v_trigger_count
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE t.tgrelid = 'public.sync_command_log'::regclass
      AND NOT t.tgisinternal
      AND t.tgenabled <> 'D'
      AND n.nspname = 'public'
      AND p.proname = 'sync_apply_command_domain_tables';
  IF v_trigger_count = 0 THEN
    RAISE EXCEPTION 'r161 command domain apply trigger is missing';
  END IF;
  IF v_body_hash = 'd35c14e7dbc1befe97ffdc5d5dac8f8d' THEN
    RAISE NOTICE 'r161 command task writeIntent forwarding already present and verified';
  ELSIF v_body_hash NOT IN ('154324450286d264ddce4a52c4d2c97b',
                            '6b48a1e4fd5e022df00c82f6aa00c6ee',
                            'd308f517497e753e3240d203a7d27ce3',
                            'a302d3c48f38986a18b3a2a9ab9daf79',
                            '771ff983a7688722a7503f8ff00a04b2') THEN
    RAISE EXCEPTION 'r161 unreviewed domain apply preimage: %', v_body_hash;
  END IF;
END;
$r161_write_intent_guard$;

-- Tested sync_apply_command_domain_tables source postimage (blank-line whitespace
-- normalized on emission); body MD5 d35c14e7dbc1befe97ffdc5d5dac8f8d.
CREATE OR REPLACE FUNCTION public.sync_apply_command_domain_tables()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_capabilities JSONB;
  domain_result JSONB;
  domain_status TEXT := 'skipped-capability-disabled';
  v_supported BOOLEAN := false;
  v_write_intent TEXT;
  v_previous public.sync_command_domain_apply_log%ROWTYPE;
  v_history JSONB := '[]'::jsonb;
  v_sqlstate TEXT;
  v_retryable BOOLEAN := false;
  v_attempt INTEGER := NEW.domain_retry_generation + 1;
  v_prior_identity_context TEXT := COALESCE(current_setting('app.replay_identity_context',true),'');
  v_prior_payload_digest TEXT := COALESCE(current_setting('app.payload_digest',true),'');
  v_prior_replay_digest TEXT := COALESCE(current_setting('app.replay_payload_digest',true),'');
BEGIN
  SELECT * INTO v_previous FROM public.sync_command_domain_apply_log
    WHERE operation_id = NEW.operation_id AND user_id = NEW.user_id FOR UPDATE;
  IF FOUND THEN
    IF v_previous.status IN ('applied', 'idempotent-replay') THEN RETURN NEW; END IF;
    v_history := v_previous.attempt_history;
    IF jsonb_array_length(v_history) = 0 THEN
      v_history := jsonb_build_array(jsonb_build_object('attempt', 1,
        'status', v_previous.status, 'result', v_previous.result,
        'recordedAt', v_previous.created_at, 'legacyReceipt', true));
    END IF;
  END IF;
  SELECT s.capabilities INTO v_capabilities FROM public.sync_protocol_state s WHERE s.scope='global';
  IF NOT (COALESCE(v_capabilities,'[]'::jsonb) @> '["domain-apply-v1"]'::jsonb) THEN RETURN NEW; END IF;
  v_supported := CASE NEW.entity_type
    WHEN 'project' THEN NEW.command IN ('project.create','project.update','project.delete','project.restore')
    WHEN 'task' THEN NEW.command IN ('task.create','task.update','task.delete','task.permanently_delete','task.restore','task.move','task.reorder','task.detach','task.assign','task.tags.update','task.parking_meta.update','task.attention_items.update','task.todo.update')
    WHEN 'connection' THEN NEW.command IN ('connection.create','connection.update','connection.restore','connection.reorder')
    WHEN 'black_box_entry' THEN NEW.command IN ('black_box_entry.create','black_box_entry.update')
    WHEN 'preference' THEN NEW.command IN ('preference.create','preference.update')
    WHEN 'focus_session' THEN NEW.command IN ('focus_session.create','focus_session.update')
    WHEN 'routine_task' THEN NEW.command IN ('routine_task.create','routine_task.update')
    WHEN 'routine_completion' THEN NEW.command='routine_completion.create'
    ELSE false END;
  IF NOT v_supported THEN
    domain_result:=jsonb_build_object('status','unsupported-domain-command','command',NEW.command,'entityType',NEW.entity_type);
    domain_status:='unsupported-domain-command';
  ELSE
    BEGIN
      -- Nested stable RPCs own their context; restore the caller's frame on exit.
      PERFORM set_config('app.replay_identity_context','',true);
      PERFORM set_config('app.payload_digest','',true);
      PERFORM set_config('app.replay_payload_digest','',true);
      IF NEW.entity_type='project' AND NEW.command='project.delete' THEN
        domain_result:=public.sync_delete_project(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'project_id',NEW.entity_id,'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='task' AND NEW.command IN ('task.delete','task.permanently_delete') THEN
        domain_result:=public.sync_delete_tasks(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'base_updated_at_map',jsonb_build_object(NEW.entity_id::text,NULLIF(NEW.base_updated_at,'')),'project_id',COALESCE(NEW.normalized_result_patch->>'project_id',NEW.normalized_result_patch->>'projectId',NEW.normalized_result_patch->'task'->>'project_id',NEW.normalized_result_patch->'task'->>'projectId',NEW.envelope->>'projectId',NEW.envelope->>'project_id'),'task_ids',jsonb_build_array(NEW.entity_id),'delete_mode',CASE WHEN NEW.command='task.permanently_delete' THEN 'purge' ELSE 'soft' END,'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='task' THEN
        v_write_intent:=NULLIF(btrim(COALESCE(NEW.intent->>'writeIntent',NEW.envelope->'intent'->>'writeIntent','')),'');
        IF v_write_intent IS NOT NULL THEN
          IF jsonb_typeof(NEW.normalized_result_patch->'task') = 'object' THEN
            NEW.normalized_result_patch:=jsonb_set(NEW.normalized_result_patch,'{task,write_intent}',to_jsonb(v_write_intent),true);
          ELSE
            NEW.normalized_result_patch:=jsonb_set(NEW.normalized_result_patch,'{write_intent}',to_jsonb(v_write_intent),true);
          END IF;
        END IF;
        domain_result:=public.sync_upsert_task(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'task',COALESCE(NEW.normalized_result_patch->'task',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='project' THEN
        domain_result:=public.sync_upsert_project(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'project',COALESCE(NEW.normalized_result_patch->'project',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='connection' THEN
        domain_result:=public.sync_upsert_connection(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'connection',COALESCE(NEW.normalized_result_patch->'connection',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='black_box_entry' THEN
        domain_result:=public.sync_upsert_blackbox_entry(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'entry',COALESCE(NEW.normalized_result_patch->'entry',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='preference' THEN
        domain_result:=public.sync_upsert_user_preferences(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'user_id',NEW.user_id,'preferences',COALESCE(NEW.normalized_result_patch->'preferences',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='focus_session' THEN
        domain_result:=public.sync_upsert_focus_session(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'focus_session',COALESCE(NEW.normalized_result_patch->'focus_session',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='routine_task' THEN
        domain_result:=public.sync_upsert_routine_task(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'user_id',NEW.user_id,'routine_task',COALESCE(NEW.normalized_result_patch->'routine_task',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='routine_completion' THEN
        domain_result:=public.sync_increment_routine_completion(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'user_id',NEW.user_id,'routine_completion',COALESCE(NEW.normalized_result_patch->'routine_completion',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      END IF;
      domain_status:=COALESCE(domain_result->>'status','unknown');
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

      IF domain_status='reconciliation-pending'
        AND domain_result->>'reason'='operation_in_progress'
        AND domain_result->>'operation_id'=NEW.operation_id::TEXT THEN
        -- The resolver did not obtain the operation lock and executed no domain write.
        domain_result:=domain_result || jsonb_build_object('retryable',v_attempt<8,
          'retryScope','operation-lock-not-acquired');
      END IF;
      IF NEW.entity_type='connection' AND COALESCE(domain_result->>'stale_payload','false')='true' AND domain_status IN ('applied','idempotent-replay') THEN
        domain_result:=jsonb_build_object('status','stale-payload','reason','legacy-rpc-reported-stale-payload','entityType',NEW.entity_type,'entityId',NEW.entity_id,'rawRpcResult',domain_result);
        domain_status:='stale-payload';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
      v_retryable := v_sqlstate IN ('40P01', '40001', '55P03');
      domain_result:=jsonb_build_object('status','domain-apply-error','message',SQLERRM,
        'sqlState',v_sqlstate,'retryable',v_retryable AND v_attempt < 8);
      domain_status:='domain-apply-error';
    END;
  END IF;
  PERFORM set_config('app.replay_identity_context',v_prior_identity_context,true);
  PERFORM set_config('app.payload_digest',v_prior_payload_digest,true);
  PERFORM set_config('app.replay_payload_digest',v_prior_replay_digest,true);
  v_history := v_history || jsonb_build_array(jsonb_build_object(
    'attempt', v_attempt, 'status', domain_status, 'result', domain_result,
    'recordedAt', clock_timestamp(), 'commandDigest', NEW.command_digest));
  INSERT INTO public.sync_command_domain_apply_log(
    operation_id,user_id,entity_type,entity_id,status,result,attempt_count,attempt_history)
    VALUES (NEW.operation_id,NEW.user_id,NEW.entity_type,NEW.entity_id,
      domain_status,domain_result,v_attempt,v_history)
    ON CONFLICT (operation_id) DO UPDATE SET status=EXCLUDED.status,result=EXCLUDED.result,
      attempt_count=EXCLUDED.attempt_count,attempt_history=EXCLUDED.attempt_history
    WHERE sync_command_domain_apply_log.user_id = EXCLUDED.user_id;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.sync_apply_command_domain_tables() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO service_role;

DO $r161_write_intent_verify$
DECLARE
  v_body_hash TEXT;
  v_body TEXT;
  v_function_oid OID;
  v_owner OID;
  v_secdef BOOLEAN;
  v_config TEXT[];
  v_acl ACLITEM[];
  v_trigger_count INTEGER;
BEGIN
  SELECT md5(replace(p.prosrc, chr(13) || chr(10), chr(10))), p.prosrc,
         p.oid, p.proowner, p.prosecdef, p.proconfig, p.proacl
    INTO v_body_hash, v_body, v_function_oid, v_owner, v_secdef, v_config, v_acl
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'sync_apply_command_domain_tables'
      AND p.pronargs = 0
      AND p.prorettype = 'trigger'::regtype;
  IF v_body_hash IS DISTINCT FROM 'd35c14e7dbc1befe97ffdc5d5dac8f8d' THEN
    RAISE EXCEPTION 'r161 postimage hash mismatch: %', v_body_hash;
  END IF;
  IF position('v_write_intent' IN v_body) = 0
     OR position('{task,write_intent}' IN v_body) = 0
     OR position('{write_intent}' IN v_body) = 0
     OR position('NEW.intent->>''writeIntent''' IN v_body) = 0
     OR position('NEW.envelope->''intent''->>''writeIntent''' IN v_body) = 0 THEN
    RAISE EXCEPTION 'r161 postimage forwarding validation failed';
  END IF;
  IF v_owner IS DISTINCT FROM 'postgres'::regrole::oid
     OR v_secdef IS DISTINCT FROM TRUE
     OR v_config IS DISTINCT FROM ARRAY['search_path=public, extensions, pg_temp']::text[]
     OR pg_catalog.has_function_privilege('anon', v_function_oid, 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', v_function_oid, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', v_function_oid, 'EXECUTE')
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.aclexplode(COALESCE(v_acl, pg_catalog.acldefault('f', v_owner))) a
       WHERE a.privilege_type <> 'EXECUTE'
         OR a.grantee NOT IN (v_owner, 'service_role'::regrole::oid)
         OR (a.grantee <> v_owner AND a.is_grantable)
     ) THEN
    RAISE EXCEPTION 'r161 postimage function metadata drift';
  END IF;
  SELECT count(*) INTO v_trigger_count
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE t.tgrelid = 'public.sync_command_log'::regclass
      AND NOT t.tgisinternal
      AND t.tgenabled <> 'D'
      AND n.nspname = 'public'
      AND p.proname = 'sync_apply_command_domain_tables';
  IF v_trigger_count = 0 THEN
    RAISE EXCEPTION 'r161 command domain apply trigger is missing';
  END IF;
END;
$r161_write_intent_verify$;

COMMENT ON FUNCTION public.sync_apply_command_domain_tables() IS
  'Owner-scoped command domain apply. Task writes forward envelope intent.writeIntent in both flat and nested task payloads before the write-intent guard; task deletes retain exact receipt checks.';

COMMIT;
