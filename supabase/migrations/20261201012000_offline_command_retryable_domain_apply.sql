-- Retry accepted domain errors without reinserting/reprojecting the command.
-- Caught domain mutations and nested RPC receipts roll back together; durable
-- attempt history records at most eight attempts, including the original.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Bind replacement to reviewed production and fresh-init sources; drift aborts atomically.
DO $preimage$
DECLARE v_source RECORD;
BEGIN
  FOR v_source IN SELECT * FROM (VALUES
    ('sync_apply_command_domain_tables','',ARRAY['57a692b7e8639f7aef91a0cc03150571','a6e7dfa78fe6762e8aef7f47ba5151fe','f6c25734d082261aef96009a6175ae57','68fb1a70d30c1aca4495230feccb50fe']),
    ('sync_apply_offline_command','jsonb',ARRAY['aba5dc9e20471a2892592123c9ef9852','480d17b95fa2f96f172f91a4ceff97cb']),
    ('sync_get_offline_command_status','jsonb',ARRAY['858902a0c4e78f2168ef8e586dea0103','2d026f5496d1a921661dc5ebac67dc45'])
  ) AS sources(function_name,argument_types,allowed_md5) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
        WHERE p.oid=pg_catalog.to_regprocedure(format('public.%I(%s)',v_source.function_name,v_source.argument_types))
          AND md5(p.prosrc)=ANY(v_source.allowed_md5)) THEN
      RAISE EXCEPTION 'offline command retry source drift: public.%',v_source.function_name;
    END IF;
  END LOOP;
END;
$preimage$;

ALTER TABLE public.sync_command_log ADD COLUMN IF NOT EXISTS domain_retry_generation SMALLINT NOT NULL DEFAULT 0
  CHECK (domain_retry_generation BETWEEN 0 AND 7);
ALTER TABLE public.sync_command_domain_apply_log
  ADD COLUMN IF NOT EXISTS attempt_count SMALLINT NOT NULL DEFAULT 1 CHECK (attempt_count BETWEEN 1 AND 8),
  ADD COLUMN IF NOT EXISTS attempt_history JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(attempt_history) = 'array' AND jsonb_array_length(attempt_history) <= 8);

CREATE OR REPLACE FUNCTION public.sync_apply_command_domain_tables()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_capabilities JSONB;
  domain_result JSONB;
  domain_status TEXT := 'skipped-capability-disabled';
  v_supported BOOLEAN := false;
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
        domain_result:=public.sync_delete_tasks(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'project_id',COALESCE(NEW.normalized_result_patch->>'project_id',NEW.normalized_result_patch->>'projectId',NEW.normalized_result_patch->'task'->>'project_id',NEW.normalized_result_patch->'task'->>'projectId',NEW.envelope->>'projectId',NEW.envelope->>'project_id'),'task_ids',jsonb_build_array(NEW.entity_id),'delete_mode',CASE WHEN NEW.command='task.permanently_delete' THEN 'purge' ELSE 'soft' END,'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='task' THEN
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
REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO service_role;

DROP TRIGGER IF EXISTS zzz_sync_command_domain_apply ON public.sync_command_log;
CREATE TRIGGER zzz_sync_command_domain_apply
AFTER INSERT OR UPDATE OF domain_retry_generation ON public.sync_command_log
FOR EACH ROW EXECUTE FUNCTION public.sync_apply_command_domain_tables();

CREATE OR REPLACE FUNCTION public.sync_get_offline_command_status(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
-- VOLATILE readback observes domain retry writes made earlier in this RPC.
SECURITY INVOKER
VOLATILE
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_operation_id UUID;
  v_command_status TEXT;
  v_entity_type TEXT;
  v_entity_id UUID;
  v_domain_status TEXT;
  v_domain_result JSONB;
  v_command_identity JSONB;
  v_command_digest TEXT;
  v_attempt_count INTEGER;
  v_attempt_history JSONB;
  v_retryable BOOLEAN;
  v_identity_source TEXT;
  v_not_executed_busy BOOLEAN;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'auth_required');
  END IF;
  IF jsonb_typeof(payload) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-payload');
  END IF;
  BEGIN
    v_operation_id := NULLIF(COALESCE(payload->>'operationId', payload->>'operation_id'), '')::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-operation-id');
  END;
  IF v_operation_id IS NULL THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'missing-operation-id');
  END IF;

  SELECT c.status, c.entity_type, c.entity_id, d.status, d.result,
      CASE WHEN c.command_digest IS NOT NULL OR d.status = 'domain-apply-error'
        THEN public.sync_offline_command_identity(c.envelope, c.user_id) ELSE NULL END,
      COALESCE(c.command_digest, CASE WHEN d.status = 'domain-apply-error' THEN
        encode(extensions.digest(public.sync_offline_command_identity(c.envelope,c.user_id)::TEXT,'sha256'),'hex') ELSE NULL END),
      d.attempt_count, d.attempt_history,
      CASE WHEN c.command_digest IS NOT NULL THEN 'stored-command-digest'
        WHEN d.status = 'domain-apply-error' THEN 'retained-envelope-domain-error' ELSE 'unverified' END
    INTO v_command_status, v_entity_type, v_entity_id, v_domain_status, v_domain_result, v_command_identity, v_command_digest, v_attempt_count, v_attempt_history, v_identity_source
    FROM public.sync_command_log AS c
    LEFT JOIN public.sync_command_domain_apply_log AS d
      ON d.operation_id = c.operation_id AND d.user_id = c.user_id
    WHERE c.operation_id = v_operation_id AND c.user_id = v_user;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'offline-command-not-found', 'operationId', v_operation_id);
  END IF;

  v_not_executed_busy := COALESCE(v_domain_status='reconciliation-pending'
    AND v_domain_result->>'reason'='operation_in_progress'
    AND v_domain_result->>'operation_id'=v_operation_id::TEXT,false);
  v_retryable := v_attempt_count < 8 AND (v_not_executed_busy
    OR (v_domain_status='domain-apply-error'
      AND COALESCE(v_domain_result->>'sqlState','40P01') IN ('40P01','40001','55P03')));

  RETURN jsonb_build_object(
    'status', CASE WHEN v_command_identity IS NULL OR v_command_digest IS NULL THEN 'reconciliation-pending'
      WHEN v_domain_status IN ('applied', 'idempotent-replay') THEN v_domain_status
      WHEN v_not_executed_busy AND NOT v_retryable THEN 'rejected'
      WHEN v_retryable OR v_domain_status IS NULL OR v_domain_status IN ('unknown','reconciliation-pending') THEN 'reconciliation-pending'
      ELSE 'rejected' END,
    'reason', CASE WHEN v_retryable THEN 'domain-apply-retryable'
      WHEN v_domain_status='domain-apply-error' OR v_not_executed_busy THEN 'domain-apply-terminal'
      WHEN v_domain_status='reconciliation-pending' THEN 'domain-apply-result-unverified' ELSE NULL END,
    'operationId', v_operation_id,
    'commandStatus', v_command_status,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'commandIdentity', v_command_identity,
    'commandDigest', v_command_digest,
    'commandIdentitySource', v_identity_source,
    'domainApplyStatus', COALESCE(v_domain_status, 'missing'),
    'domainApplyResult', v_domain_result,
    'domainAttemptCount', COALESCE(v_attempt_count, 0),
    'domainAttemptHistory', COALESCE(v_attempt_history, '[]'::jsonb),
    'domainRetryable', COALESCE(v_retryable, false),
    'domainRetryLimit', 8,
    'appliedToDomainTables', v_command_identity IS NOT NULL AND v_command_digest IS NOT NULL
      AND v_domain_status IN ('applied', 'idempotent-replay')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_get_offline_command_status(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_get_offline_command_status(JSONB) TO authenticated;
COMMENT ON FUNCTION public.sync_get_offline_command_status(JSONB) IS
  'Owner-scoped readback includes the exact command identity and digest; unbound historical receipts cannot acknowledge a pending command.';
-- Internal entry point; the owner and complete retained command bind every attempt.
CREATE OR REPLACE FUNCTION public.sync_retry_offline_command_domain(
  p_operation_id UUID, p_identity JSONB, p_digest TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $retry$
DECLARE
  v_command public.sync_command_log%ROWTYPE;
  v_domain public.sync_command_domain_apply_log%ROWTYPE;
  v_projection public.sync_command_projection%ROWTYPE;
  v_identity JSONB;
  v_version JSONB;
  v_response JSONB;
BEGIN
  SELECT * INTO v_command FROM public.sync_command_log
    WHERE operation_id = p_operation_id FOR UPDATE;
  IF NOT FOUND OR auth.uid() IS NULL OR v_command.user_id IS DISTINCT FROM auth.uid() THEN
    RETURN jsonb_build_object('status','unauthorized','reason','operation_id_owned_by_other_user');
  END IF;
  v_identity := public.sync_offline_command_identity(v_command.envelope, v_command.user_id);
  IF v_identity IS DISTINCT FROM p_identity
    OR encode(extensions.digest(v_identity::TEXT, 'sha256'), 'hex') IS DISTINCT FROM p_digest
    OR (v_command.command_digest IS NOT NULL AND v_command.command_digest IS DISTINCT FROM p_digest) THEN
    RETURN jsonb_build_object('status','rejected','reason','operation_id_command_mismatch','operationId',p_operation_id);
  END IF;
  SELECT * INTO v_domain FROM public.sync_command_domain_apply_log
    WHERE operation_id = p_operation_id AND user_id = v_command.user_id FOR UPDATE;
  -- Only captured rollback errors and owner/operation-bound lock misses are
  -- proven not executed. Unknown and legacy unproven results remain held.
  IF NOT FOUND THEN
    RETURN public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id));
  END IF;
  IF v_domain.attempt_count >= 8 OR NOT COALESCE(
    (v_domain.status='domain-apply-error'
      AND COALESCE(v_domain.result->>'sqlState','40P01') IN ('40P01','40001','55P03'))
    OR (v_domain.status='reconciliation-pending'
      AND v_domain.result->>'reason'='operation_in_progress'
      AND v_domain.result->>'operation_id'=p_operation_id::TEXT),false) THEN
    RETURN public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sync_protocol_state WHERE scope='global'
      AND capabilities @> '["domain-apply-v1"]'::jsonb) THEN
    RETURN public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id))
      || jsonb_build_object('status','reconciliation-pending','reason','domain-capability-disabled');
  END IF;
  -- Only a rolled-back domain error may upgrade a historical, unbound receipt.
  IF v_command.command_digest IS NULL AND v_domain.status IS DISTINCT FROM 'domain-apply-error' THEN
    RETURN public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id));
  END IF;
  IF v_command.command_digest IS NULL THEN
    UPDATE public.sync_command_log SET command_digest = p_digest WHERE operation_id = p_operation_id;
    v_command.command_digest := p_digest;
  END IF;
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_command.user_id AND entity_type = v_command.entity_type
      AND entity_id = v_command.entity_id FOR UPDATE;
  v_version := jsonb_build_object('physicalMs',v_command.logical_clock_physical_ms,
    'logical',v_command.logical_clock_logical,'deviceId',v_command.device_id,'operationId',v_command.operation_id);
  IF EXISTS (SELECT 1 FROM jsonb_each(COALESCE(v_projection.field_versions,'{}'::jsonb)) AS versions
      WHERE public.sync_compare_command_version(versions.value,v_version) < 0)
    OR (v_projection.tombstone IS NOT NULL AND public.sync_compare_command_version(v_projection.tombstone,v_version) < 0) THEN
    UPDATE public.sync_command_domain_apply_log SET
      status = 'domain-retry-superseded',
      result = jsonb_build_object('status','domain-retry-superseded','retryable',false,
        'reason','newer-command-projection-present','previousResult',v_domain.result)
      WHERE operation_id = p_operation_id AND user_id = v_command.user_id;
    RETURN public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id));
  END IF;
  -- Only this column fires domain retry; INSERT-only LWW projection runs once.
  UPDATE public.sync_command_log SET domain_retry_generation = domain_retry_generation + 1
    WHERE operation_id = p_operation_id AND user_id = v_command.user_id;
  v_response := public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id));
  IF v_response->>'status' = 'applied' THEN
    v_response := jsonb_set(v_response,'{status}','"idempotent-replay"'::jsonb);
  END IF;
  RETURN v_response;
END;
$retry$;
REVOKE ALL ON FUNCTION public.sync_retry_offline_command_domain(UUID,JSONB,TEXT) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sync_retry_offline_command_domain(UUID,JSONB,TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.sync_apply_offline_command(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_operation_id UUID;
  v_entity_id UUID;
  v_operation_text TEXT := NULLIF(COALESCE(payload->>'operationId', payload->>'operation_id'), '');
  v_entity_type TEXT := NULLIF(payload->>'entityType', '');
  v_entity_id_text TEXT := NULLIF(payload->>'entityId', '');
  v_command TEXT := NULLIF(payload->>'command', '');
  v_installation_id TEXT := NULLIF(COALESCE(payload->>'installationId', payload->>'installation_id'), '');
  v_device_id TEXT := NULLIF(payload->>'deviceId', '');
  v_clock JSONB := COALESCE(payload->'logicalClock', '{}'::jsonb);
  v_physical_ms BIGINT;
  v_logical BIGINT;
  v_existing public.sync_command_log%ROWTYPE;
  v_capabilities JSONB;
  v_capability_enabled BOOLEAN := false;
  v_reason TEXT;
  v_supported_command BOOLEAN := false;
  v_command_identity JSONB;
  v_command_digest TEXT;
  v_existing_identity JSONB;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'auth_required');
  END IF;

  IF jsonb_typeof(payload) <> 'object' OR v_operation_text IS NULL THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-command-envelope');
  END IF;

  BEGIN
    v_operation_id := v_operation_text::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-operation-id');
  END;

  IF v_entity_type IS NULL OR v_entity_id_text IS NULL OR v_command IS NULL
     OR v_installation_id IS NULL OR v_device_id IS NULL
     OR jsonb_typeof(v_clock) IS DISTINCT FROM 'object'
     OR jsonb_typeof(payload->'normalizedResultPatch') IS DISTINCT FROM 'object'
     OR jsonb_typeof(COALESCE(payload->'dependencyOperationIds', '[]'::jsonb)) IS DISTINCT FROM 'array'
     THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-command-envelope');
  END IF;

  IF payload ? 'fieldVersions' AND jsonb_typeof(payload->'fieldVersions') IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-field-versions');
  END IF;

  IF jsonb_typeof(v_clock->'physicalMs') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_clock->'logical') IS DISTINCT FROM 'number'
     OR (payload ? 'baseVersion' AND NULLIF(payload->>'baseVersion', '') IS NOT NULL
       AND NULLIF(payload->>'baseVersion', '') !~ '^-?[0-9]+$')
     OR (payload ? 'fieldVersions' AND EXISTS (
       SELECT 1 FROM jsonb_each(payload->'fieldVersions') AS field_entry
       WHERE jsonb_typeof(field_entry.value) IS DISTINCT FROM 'object'
          OR jsonb_typeof(field_entry.value->'physicalMs') IS DISTINCT FROM 'number'
          OR jsonb_typeof(field_entry.value->'logical') IS DISTINCT FROM 'number'
          OR jsonb_typeof(field_entry.value->'deviceId') IS DISTINCT FROM 'string'
          OR jsonb_typeof(field_entry.value->'operationId') IS DISTINCT FROM 'string'
     )) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-logical-clock');
  END IF;

  IF v_entity_type NOT IN ('task', 'project', 'connection', 'black_box_entry', 'preference', 'focus_session', 'routine_task', 'routine_completion')
     OR split_part(v_command, '.', 1) <> v_entity_type THEN
    v_reason := 'unsupported-command-entity';
  ELSE
    v_supported_command := CASE v_entity_type
      WHEN 'project' THEN v_command IN ('project.create', 'project.update', 'project.delete', 'project.restore')
      WHEN 'task' THEN v_command IN (
        'task.create', 'task.update', 'task.delete', 'task.permanently_delete', 'task.restore',
        'task.move', 'task.reorder', 'task.detach', 'task.assign', 'task.tags.update',
        'task.parking_meta.update', 'task.attention_items.update', 'task.todo.update'
      )
      WHEN 'connection' THEN v_command IN ('connection.create', 'connection.update', 'connection.restore', 'connection.reorder')
      WHEN 'black_box_entry' THEN v_command IN ('black_box_entry.create', 'black_box_entry.update')
      WHEN 'preference' THEN v_command IN ('preference.create', 'preference.update')
      WHEN 'focus_session' THEN v_command IN ('focus_session.create', 'focus_session.update')
      WHEN 'routine_task' THEN v_command IN ('routine_task.create', 'routine_task.update')
      WHEN 'routine_completion' THEN v_command = 'routine_completion.create'
      ELSE false
    END;

    IF NOT v_supported_command THEN
      v_reason := 'unsupported-domain-command';
    ELSIF jsonb_typeof(payload->'fieldVersions') IS NOT NULL
          AND jsonb_typeof(payload->'fieldVersions') <> 'object' THEN
      v_reason := 'invalid-field-versions';
    END IF;
  END IF;

  BEGIN
    v_entity_id := v_entity_id_text::UUID;
    v_physical_ms := (v_clock->>'physicalMs')::BIGINT;
    v_logical := (v_clock->>'logical')::BIGINT;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-identity-or-logical-clock');
  END;

  IF v_physical_ms < 0 OR v_logical < 0 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-logical-clock');
  END IF;

  SELECT capabilities
    INTO v_capabilities
    FROM public.sync_protocol_state
    WHERE scope = 'global';
  v_capability_enabled := COALESCE(v_capabilities, '[]'::jsonb) @> '["command-envelope-v1"]'::jsonb;

  IF NOT v_capability_enabled THEN
    v_reason := COALESCE(v_reason, 'command-capability-disabled');
  END IF;

  IF v_reason IS NOT NULL THEN
    PERFORM public.record_sync_write_quarantine(
      v_operation_id,
      v_user,
      COALESCE(v_entity_type, 'offline-command'),
      v_entity_id,
      NULL,
      NULL,
      v_reason,
      payload
    );
    RETURN jsonb_build_object('status', 'quarantined', 'reason', v_reason, 'operationId', v_operation_id);
  END IF;

  IF payload->>'ownerUserId' IS DISTINCT FROM v_user::TEXT THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'command-owner-mismatch');
  END IF;
  v_command_identity := public.sync_offline_command_identity(payload, v_user);
  v_command_digest := encode(extensions.digest(v_command_identity::TEXT, 'sha256'), 'hex');

  -- Serialize retries and new commands for the same owner/entity before projection.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_user::TEXT || ':' || v_entity_type || ':' || v_entity_id::TEXT, 401201));

  SELECT * INTO v_existing
    FROM public.sync_command_log
    WHERE operation_id = v_operation_id FOR UPDATE;
  IF FOUND THEN
    IF v_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id_owned_by_other_user');
    END IF;
    IF v_existing.command_digest IS NULL THEN
      RETURN public.sync_retry_offline_command_domain(v_operation_id, v_command_identity, v_command_digest);
    END IF;
    v_existing_identity := public.sync_offline_command_identity(v_existing.envelope, v_existing.user_id);
    IF v_existing_identity IS DISTINCT FROM v_command_identity
       OR v_existing.command_digest IS DISTINCT FROM v_command_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_id_command_mismatch', 'operationId', v_operation_id);
    END IF;
    RETURN public.sync_retry_offline_command_domain(v_operation_id, v_command_identity, v_command_digest);
  END IF;

  INSERT INTO public.sync_command_log (
    operation_id, user_id, installation_id, device_id, entity_type, entity_id,
    command, logical_clock_physical_ms, logical_clock_logical, base_version,
    base_updated_at, dependency_operation_ids, intent, normalized_result_patch,
    field_versions, envelope, status, command_digest
  ) VALUES (
    v_operation_id,
    v_user,
    v_installation_id,
    v_device_id,
    v_entity_type,
    v_entity_id,
    v_command,
    v_physical_ms,
    v_logical,
    NULLIF(payload->>'baseVersion', '')::BIGINT,
    NULLIF(COALESCE(payload->>'baseUpdatedAt', payload->>'base_updated_at'), ''),
    COALESCE(payload->'dependencyOperationIds', '[]'::jsonb),
    COALESCE(payload->'intent', '{}'::jsonb),
    payload->'normalizedResultPatch',
    COALESCE(payload->'fieldVersions', '{}'::jsonb),
    payload,
    'accepted-shadow',
    v_command_digest
  );

  RETURN jsonb_build_object(
    'status', 'accepted-shadow',
    'operationId', v_operation_id,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'commandIdentity', v_command_identity,
    'commandDigest', v_command_digest,
    'appliedToDomainTables', false,
    'projectionApplied', COALESCE(v_capabilities, '[]'::jsonb) @> '["field-lww-v1"]'::jsonb
  );
EXCEPTION WHEN unique_violation THEN
  SELECT * INTO v_existing
    FROM public.sync_command_log
    WHERE operation_id = v_operation_id FOR UPDATE;
  IF FOUND AND v_existing.user_id = v_user THEN
    IF v_existing.command_digest IS NULL THEN
      RETURN public.sync_retry_offline_command_domain(v_operation_id, v_command_identity, v_command_digest);
    END IF;
    v_existing_identity := public.sync_offline_command_identity(v_existing.envelope, v_existing.user_id);
    IF v_existing_identity IS DISTINCT FROM v_command_identity
       OR v_existing.command_digest IS DISTINCT FROM v_command_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_id_command_mismatch', 'operationId', v_operation_id);
    END IF;
    RETURN public.sync_retry_offline_command_domain(v_operation_id, v_command_identity, v_command_digest);
  END IF;
  RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id_owned_by_other_user');
END;
$$;

REVOKE ALL ON FUNCTION public.sync_apply_offline_command(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_apply_offline_command(JSONB) TO authenticated;
COMMENT ON FUNCTION public.sync_apply_offline_command(JSONB) IS
  'Capability-gated command ingest; operation ID replay is bound to a versioned command identity and SHA-256 digest, excluding deployment metadata.';

