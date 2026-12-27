-- Local synthetic SQL only. Load init plus retry migration, then psql -v ON_ERROR_STOP=1 -f this_file.
-- Every fixture, function replacement and synthetic command rolls back at the end.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';
SELECT set_config('request.jwt.claim.sub','31111111-1111-4111-8111-111111111111',true);
SELECT set_config('request.jwt.claims','{"sub":"31111111-1111-4111-8111-111111111111","role":"authenticated"}',true);
UPDATE public.sync_protocol_state SET capabilities = '["command-envelope-v1","field-lww-v1","domain-apply-v1"]'::jsonb WHERE scope = 'global';

CREATE TEMP TABLE offline_retry_effects (entity_id UUID PRIMARY KEY, writes INTEGER NOT NULL);
CREATE TEMP SEQUENCE offline_retry_call_count;
CREATE TEMP TABLE offline_retry_projection_events (entity_id UUID NOT NULL);
CREATE FUNCTION pg_temp.offline_retry_assert(ok BOOLEAN, label TEXT) RETURNS VOID
LANGUAGE plpgsql AS $assert$
BEGIN
  IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'OFFLINE_RETRY_ASSERT: %', label; END IF;
END;
$assert$;
CREATE FUNCTION pg_temp.offline_retry_projection_event() RETURNS TRIGGER
LANGUAGE plpgsql AS $event$
BEGIN
  INSERT INTO pg_temp.offline_retry_projection_events VALUES (NEW.entity_id);
  RETURN NEW;
END;
$event$;
CREATE TRIGGER test_offline_retry_projection_event AFTER INSERT OR UPDATE ON public.sync_command_projection
  FOR EACH ROW EXECUTE FUNCTION pg_temp.offline_retry_projection_event();

-- Inject only the nested domain subcall; command ingestion, both triggers and readback remain real.
CREATE OR REPLACE FUNCTION public.sync_increment_routine_completion(payload JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public,pg_temp AS $fixture$
DECLARE
  v_fault TEXT := NULLIF(current_setting('test.offline_retry_fault',true),'');
  v_mode TEXT := COALESCE(current_setting('test.offline_retry_mode',true),'once');
  v_call BIGINT := nextval('pg_temp.offline_retry_call_count');
  v_id UUID := (payload->'routine_completion'->>'id')::UUID;
  v_writes INTEGER;
BEGIN
  IF v_mode IN ('busy','legacy-unproven','wrong-operation') THEN
    RETURN jsonb_build_object('status','reconciliation-pending',
      'reason',CASE WHEN v_mode='legacy-unproven' THEN 'legacy_receipt_identity_unproven' ELSE 'operation_in_progress' END,
      'operation_id',CASE WHEN v_mode='wrong-operation' THEN 'ffffffff-ffff-4fff-8fff-ffffffffffff' ELSE payload->>'operation_id' END);
  END IF;
  INSERT INTO pg_temp.offline_retry_effects VALUES (v_id,1)
    ON CONFLICT (entity_id) DO UPDATE SET writes = offline_retry_effects.writes + 1
    RETURNING writes INTO v_writes;
  INSERT INTO public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,result_payload)
    VALUES ((payload->>'operation_id')::uuid,auth.uid(),'routine-completion',v_id,'applied',
      jsonb_build_object('status','applied','completion_count',v_writes));
  PERFORM set_config('app.replay_identity_context','{"syntheticSubcall":true}',true);
  PERFORM set_config('app.payload_digest','synthetic-subcall-digest',true);
  PERFORM set_config('app.replay_payload_digest','synthetic-subcall-replay',true);
  IF v_fault IS NOT NULL AND (v_call = 1 OR v_mode = 'always') THEN
    RAISE EXCEPTION USING ERRCODE = v_fault, MESSAGE = 'synthetic nested domain fault';
  END IF;
  IF v_mode = 'unknown' THEN RETURN jsonb_build_object('status','unknown'); END IF;
  RETURN jsonb_build_object('status','applied','operation_id',payload->>'operation_id','completion_count',v_writes);
END;
$fixture$;

CREATE FUNCTION pg_temp.offline_retry_envelope(op UUID, entity UUID, logical_value INTEGER DEFAULT 1)
RETURNS JSONB LANGUAGE sql AS $envelope$
  SELECT jsonb_build_object('schemaVersion',1,'operationId',op,
    'ownerUserId','31111111-1111-4111-8111-111111111111','installationId','sql-synthetic-installation',
    'deviceId','sql-synthetic-device','logicalClock',jsonb_build_object('physicalMs',1796083200000,'logical',logical_value),
    'entityType','routine_completion','entityId',entity,'command','routine_completion.create',
    'intent',jsonb_build_object('kind','increment'),'normalizedResultPatch',
      jsonb_build_object('routine_completion',jsonb_build_object('id',entity,'routine_task_id','32222222-2222-4222-8222-222222222222','date','2026-12-01','increment',1)));
$envelope$;

-- Minimal regression: a first caught deadlock must recover on the very same operation ID.
DO $first_slice$
DECLARE
  v_op UUID := '34111111-1111-4111-8111-111111111111';
  v_entity UUID := '35111111-1111-4111-8111-111111111111';
  v_payload JSONB := pg_temp.offline_retry_envelope(v_op,v_entity);
  v_result JSONB;
BEGIN
  PERFORM set_config('test.offline_retry_mode','once',true);
  PERFORM set_config('test.offline_retry_fault','40P01',true);
  PERFORM setval('pg_temp.offline_retry_call_count',1,false);
  PERFORM set_config('app.replay_identity_context','{"outerFrame":true}',true);
  PERFORM set_config('app.payload_digest','outer-digest',true);
  PERFORM set_config('app.replay_payload_digest','outer-replay',true);
  PERFORM public.sync_apply_offline_command(v_payload);
  PERFORM pg_temp.offline_retry_assert(NOT EXISTS (SELECT 1 FROM public.sync_operation_log WHERE operation_id=v_op), 'fault rolls back nested success receipt');
  PERFORM pg_temp.offline_retry_assert(current_setting('app.replay_identity_context')='{"outerFrame":true}' AND current_setting('app.payload_digest')='outer-digest' AND current_setting('app.replay_payload_digest')='outer-replay', 'failed nested RPC restores parent replay context');
  PERFORM pg_temp.offline_retry_assert(NOT EXISTS (SELECT 1 FROM pg_temp.offline_retry_effects WHERE entity_id=v_entity), 'first fault rolls back domain increment');
  PERFORM public.sync_apply_offline_command(v_payload);
  v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
  PERFORM pg_temp.offline_retry_assert((v_result->>'appliedToDomainTables')::BOOLEAN, 'same operation recovers after 40P01');
  PERFORM pg_temp.offline_retry_assert((SELECT count(*)=1 FROM public.sync_operation_log WHERE operation_id=v_op), 'successful retry commits one nested receipt');
  PERFORM pg_temp.offline_retry_assert(current_setting('app.replay_identity_context')='{"outerFrame":true}' AND current_setting('app.payload_digest')='outer-digest' AND current_setting('app.replay_payload_digest')='outer-replay', 'successful nested RPC restores parent replay context');
  PERFORM public.sync_apply_offline_command(v_payload);
  PERFORM pg_temp.offline_retry_assert((SELECT writes=1 FROM pg_temp.offline_retry_effects WHERE entity_id=v_entity), 'success replay never increments twice');
  PERFORM pg_temp.offline_retry_assert((SELECT count(*)=1 FROM pg_temp.offline_retry_projection_events WHERE entity_id=v_entity), 'LWW projection is applied exactly once');
END;
$first_slice$;

DO $transients$
DECLARE
  v_state TEXT;
  v_op UUID;
  v_entity UUID;
  v_payload JSONB;
  v_result JSONB;
BEGIN
  FOREACH v_state IN ARRAY ARRAY['40001','55P03'] LOOP
    v_op := extensions.gen_random_uuid(); v_entity := extensions.gen_random_uuid();
    v_payload := pg_temp.offline_retry_envelope(v_op,v_entity);
    PERFORM set_config('test.offline_retry_fault',v_state,true);
    PERFORM setval('pg_temp.offline_retry_call_count',1,false);
    PERFORM public.sync_apply_offline_command(v_payload);
    v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
    PERFORM pg_temp.offline_retry_assert(v_result->>'status'='reconciliation-pending', v_state || ' remains pending');
    PERFORM pg_temp.offline_retry_assert(v_result->'domainApplyResult'->>'sqlState'=v_state, v_state || ' preserved');
    PERFORM public.sync_apply_offline_command(v_payload);
    v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
    PERFORM pg_temp.offline_retry_assert((v_result->>'appliedToDomainTables')::BOOLEAN, v_state || ' recovers');
    PERFORM pg_temp.offline_retry_assert((v_result->>'domainAttemptCount')::INTEGER=2, 'two explainable attempts');
    PERFORM pg_temp.offline_retry_assert(jsonb_array_length(v_result->'domainAttemptHistory')=2, 'two durable attempt events');
    PERFORM pg_temp.offline_retry_assert((SELECT count(*)=1 FROM public.sync_command_log WHERE operation_id=v_op), 'one durable command');
    PERFORM pg_temp.offline_retry_assert((SELECT count(*)=1 FROM pg_temp.offline_retry_projection_events WHERE entity_id=v_entity), 'no duplicate projection');
  END LOOP;
END;
$transients$;

DO $legacy_identity$
DECLARE
  v_op UUID := '36111111-1111-4111-8111-111111111111';
  v_entity UUID := '37111111-1111-4111-8111-111111111111';
  v_payload JSONB := pg_temp.offline_retry_envelope(v_op,v_entity);
  v_before JSONB;
  v_result JSONB;
BEGIN
  PERFORM set_config('test.offline_retry_fault','40P01',true);
  PERFORM setval('pg_temp.offline_retry_call_count',1,false);
  PERFORM public.sync_apply_offline_command(v_payload);
  -- Exact shape of an accepted pre-migration domain error: no SQLSTATE, digest, or history.
  UPDATE public.sync_command_log SET command_digest=NULL WHERE operation_id=v_op;
  UPDATE public.sync_command_domain_apply_log SET result=jsonb_build_object('status','domain-apply-error','message','historical deadlock'),
    attempt_history='[]'::jsonb WHERE operation_id=v_op;
  v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
  PERFORM pg_temp.offline_retry_assert(v_result->>'commandDigest' IS NOT NULL AND v_result->'commandIdentity' IS NOT NULL
    AND v_result->>'appliedToDomainTables'='false', 'legacy error identity permits reconciliation replay without ACK');
  PERFORM pg_temp.offline_retry_assert((SELECT command_digest IS NULL FROM public.sync_command_log WHERE operation_id=v_op), 'readback proof never mutates the old receipt');
  SELECT to_jsonb(d) INTO v_before FROM public.sync_command_domain_apply_log d WHERE operation_id=v_op;
  v_result := public.sync_apply_offline_command(jsonb_set(v_payload,'{intent}','{"kind":"different"}'::jsonb));
  PERFORM pg_temp.offline_retry_assert(v_result->>'reason'='operation_id_command_mismatch', 'historical command mismatch is rejected');
  PERFORM pg_temp.offline_retry_assert((SELECT command_digest IS NULL FROM public.sync_command_log WHERE operation_id=v_op), 'mismatch cannot bind old receipt');
  PERFORM set_config('request.jwt.claim.sub','38111111-1111-4111-8111-111111111111',true);
  v_result := public.sync_apply_offline_command(jsonb_set(v_payload,'{ownerUserId}','"38111111-1111-4111-8111-111111111111"'::jsonb));
  PERFORM pg_temp.offline_retry_assert(v_result->>'status'='unauthorized', 'foreign owner cannot retry old receipt');
  PERFORM set_config('request.jwt.claim.sub','31111111-1111-4111-8111-111111111111',true);
  PERFORM pg_temp.offline_retry_assert((SELECT to_jsonb(d)=v_before FROM public.sync_command_domain_apply_log d WHERE operation_id=v_op), 'denials preserve receipt bytes');
  PERFORM public.sync_apply_offline_command(v_payload);
  v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
  PERFORM pg_temp.offline_retry_assert((v_result->>'appliedToDomainTables')::BOOLEAN, 'historical same-owner same-command error recovers');
  PERFORM pg_temp.offline_retry_assert((v_result->>'domainAttemptCount')::INTEGER=2 AND jsonb_array_length(v_result->'domainAttemptHistory')=2, 'legacy error and retry are both explainable');
  PERFORM pg_temp.offline_retry_assert((v_result->'domainAttemptHistory'->0->>'legacyReceipt')::BOOLEAN, 'legacy event provenance retained');
  PERFORM pg_temp.offline_retry_assert((SELECT writes=1 FROM pg_temp.offline_retry_effects WHERE entity_id=v_entity), 'legacy recovery increments once');
END;
$legacy_identity$;

DO $terminal_and_bound$
DECLARE
  v_op UUID := '39111111-1111-4111-8111-111111111111';
  v_entity UUID := '3a111111-1111-4111-8111-111111111111';
  v_payload JSONB := pg_temp.offline_retry_envelope(v_op,v_entity);
  v_result JSONB;
  v_iteration INTEGER;
BEGIN
  PERFORM set_config('test.offline_retry_mode','always',true);
  PERFORM set_config('test.offline_retry_fault','40P01',true);
  PERFORM setval('pg_temp.offline_retry_call_count',1,false);
  FOR v_iteration IN 1..11 LOOP PERFORM public.sync_apply_offline_command(v_payload); END LOOP;
  v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
  PERFORM pg_temp.offline_retry_assert((v_result->>'domainAttemptCount')::INTEGER=8 AND jsonb_array_length(v_result->'domainAttemptHistory')=8, 'retry bound preserves exactly eight attempts');
  PERFORM pg_temp.offline_retry_assert(v_result->>'status'='rejected' AND v_result->>'domainRetryable'='false', 'exhausted errors are terminal and inspectable');
  PERFORM pg_temp.offline_retry_assert(NOT EXISTS (SELECT 1 FROM pg_temp.offline_retry_effects WHERE entity_id=v_entity), 'failed attempts never increment');
  v_op := extensions.gen_random_uuid(); v_entity := extensions.gen_random_uuid();
  v_payload := pg_temp.offline_retry_envelope(v_op,v_entity);
  PERFORM set_config('test.offline_retry_fault','23503',true);
  PERFORM setval('pg_temp.offline_retry_call_count',1,false);
  PERFORM public.sync_apply_offline_command(v_payload);
  PERFORM set_config('test.offline_retry_fault','',true);
  PERFORM public.sync_apply_offline_command(v_payload);
  v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
  PERFORM pg_temp.offline_retry_assert(v_result->>'status'='rejected' AND (v_result->>'domainAttemptCount')::INTEGER=1, 'permanent business error is not reapplied');
  PERFORM pg_temp.offline_retry_assert(v_result->'domainApplyResult'->>'sqlState'='23503', 'terminal SQLSTATE retained for export');
END;
$terminal_and_bound$;

DO $operation_lock_busy$
DECLARE
  v_op UUID := '3d111111-1111-4111-8111-111111111111';
  v_entity UUID := '3e111111-1111-4111-8111-111111111111';
  v_payload JSONB := pg_temp.offline_retry_envelope(v_op,v_entity);
  v_result JSONB;
  v_iteration INTEGER;
  v_mode TEXT;
BEGIN
  PERFORM set_config('test.offline_retry_mode','busy',true);
  PERFORM set_config('test.offline_retry_fault','',true);
  PERFORM public.sync_apply_offline_command(v_payload);
  v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
  PERFORM pg_temp.offline_retry_assert(v_result->>'status'='reconciliation-pending' AND v_result->>'domainRetryable'='true'
    AND v_result->>'appliedToDomainTables'='false', 'operation lock miss is pending and safely retryable');
  PERFORM pg_temp.offline_retry_assert(NOT EXISTS (SELECT 1 FROM pg_temp.offline_retry_effects WHERE entity_id=v_entity)
    AND NOT EXISTS (SELECT 1 FROM public.sync_operation_log WHERE operation_id=v_op), 'operation lock miss executes no domain mutation or nested receipt');
  -- Recover rows accepted by the initial resolver, before busy retry metadata existed.
  UPDATE public.sync_command_domain_apply_log SET result=result-'retryable'-'retryScope',attempt_history='[]'::jsonb
    WHERE operation_id=v_op;
  PERFORM set_config('test.offline_retry_mode','once',true);
  PERFORM public.sync_apply_offline_command(v_payload);
  PERFORM public.sync_apply_offline_command(v_payload);
  v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
  PERFORM pg_temp.offline_retry_assert(v_result->>'appliedToDomainTables'='true' AND (v_result->>'domainAttemptCount')::INTEGER=2,
    'same-operation historical lock miss recovers once after lock release');
  PERFORM pg_temp.offline_retry_assert((SELECT writes=1 FROM pg_temp.offline_retry_effects WHERE entity_id=v_entity)
    AND (SELECT count(*)=1 FROM pg_temp.offline_retry_projection_events WHERE entity_id=v_entity), 'busy recovery never doubles increment or projection');
  PERFORM pg_temp.offline_retry_assert(jsonb_array_length(v_result->'domainAttemptHistory')=2
    AND v_result->'domainAttemptHistory'->0->'result'->>'reason'='operation_in_progress', 'busy event and recovery retained for inspection');

  v_op := extensions.gen_random_uuid(); v_entity := extensions.gen_random_uuid();
  v_payload := pg_temp.offline_retry_envelope(v_op,v_entity);
  PERFORM set_config('test.offline_retry_mode','busy',true);
  FOR v_iteration IN 1..11 LOOP PERFORM public.sync_apply_offline_command(v_payload); END LOOP;
  v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
  PERFORM pg_temp.offline_retry_assert(v_result->>'status'='rejected' AND v_result->>'domainRetryable'='false'
    AND (v_result->>'domainAttemptCount')::INTEGER=8 AND jsonb_array_length(v_result->'domainAttemptHistory')=8,
    'busy retries have the same durable eight-attempt bound');

  FOREACH v_mode IN ARRAY ARRAY['legacy-unproven','wrong-operation'] LOOP
    v_op := extensions.gen_random_uuid(); v_entity := extensions.gen_random_uuid();
    v_payload := pg_temp.offline_retry_envelope(v_op,v_entity);
    PERFORM set_config('test.offline_retry_mode',v_mode,true);
    PERFORM public.sync_apply_offline_command(v_payload);
    PERFORM set_config('test.offline_retry_mode','once',true);
    PERFORM public.sync_apply_offline_command(v_payload);
    v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
    PERFORM pg_temp.offline_retry_assert(v_result->>'status'='reconciliation-pending' AND v_result->>'domainRetryable'='false'
      AND v_result->>'appliedToDomainTables'='false' AND (v_result->>'domainAttemptCount')::INTEGER=1,
      v_mode || ' remains held without domain replay');
    PERFORM pg_temp.offline_retry_assert(NOT EXISTS (SELECT 1 FROM pg_temp.offline_retry_effects WHERE entity_id=v_entity),
      v_mode || ' never executes a possibly-completed or mismatched operation');
  END LOOP;
END;
$operation_lock_busy$;

DO $unknown_and_order$
DECLARE
  v_op UUID := '3b111111-1111-4111-8111-111111111111';
  v_entity UUID := '3c111111-1111-4111-8111-111111111111';
  v_payload JSONB := pg_temp.offline_retry_envelope(v_op,v_entity);
  v_result JSONB;
BEGIN
  PERFORM set_config('test.offline_retry_mode','unknown',true);
  PERFORM set_config('test.offline_retry_fault','',true);
  PERFORM public.sync_apply_offline_command(v_payload);
  PERFORM public.sync_apply_offline_command(v_payload);
  v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
  PERFORM pg_temp.offline_retry_assert(v_result->>'status'='reconciliation-pending' AND v_result->>'appliedToDomainTables'='false', 'unknown cannot acknowledge or clear queue');
  PERFORM pg_temp.offline_retry_assert((SELECT writes=1 FROM pg_temp.offline_retry_effects WHERE entity_id=v_entity), 'unknown domain outcome is not executed twice');
  v_op := extensions.gen_random_uuid(); v_entity := extensions.gen_random_uuid();
  v_payload := pg_temp.offline_retry_envelope(v_op,v_entity);
  PERFORM set_config('test.offline_retry_mode','once',true);
  PERFORM set_config('test.offline_retry_fault','40P01',true);
  PERFORM setval('pg_temp.offline_retry_call_count',1,false);
  PERFORM public.sync_apply_offline_command(v_payload);
  PERFORM set_config('test.offline_retry_fault','',true);
  PERFORM public.sync_apply_offline_command(pg_temp.offline_retry_envelope(extensions.gen_random_uuid(),v_entity,2));
  PERFORM public.sync_apply_offline_command(v_payload);
  v_result := public.sync_get_offline_command_status(jsonb_build_object('operationId',v_op));
  PERFORM pg_temp.offline_retry_assert(v_result->>'domainApplyStatus'='domain-retry-superseded', 'older error cannot overwrite newer projection order');
  PERFORM pg_temp.offline_retry_assert((SELECT writes=1 FROM pg_temp.offline_retry_effects WHERE entity_id=v_entity), 'superseded retry never executes old domain mutation');
END;
$unknown_and_order$;

-- Keep the Focus domain RPC real for out-of-order snapshots and receipt checks.
INSERT INTO auth.users (id) VALUES ('79100000-0000-4000-8000-000000000001');
SELECT set_config('request.jwt.claim.sub','79100000-0000-4000-8000-000000000001',true);
SELECT set_config('request.jwt.claims','{"sub":"79100000-0000-4000-8000-000000000001","role":"authenticated"}',true);
INSERT INTO public.app_config(key,value) VALUES ('focus_session_require_base_revision','true') ON CONFLICT (key) DO UPDATE SET value=excluded.value;
INSERT INTO public.focus_sessions (id,user_id,started_at,session_state,updated_at)
VALUES ('79100000-0000-4000-8000-000000000002',auth.uid(),'2026-01-01T00:00:00Z','{"savedAt":"2026-01-01T00:00:00Z","marker":"initial"}','2026-01-01T00:00:00Z');
CREATE FUNCTION pg_temp.focus_envelope(op uuid, logical int, marker text, base_revision jsonb, base_operation uuid)
RETURNS jsonb LANGUAGE sql AS $body$
SELECT jsonb_build_object(
 'schemaVersion',1,'operationId',op,'ownerUserId',auth.uid(),
 'installationId','focus-sql-installation','deviceId','focus-sql-device','logicalClock',
 jsonb_build_object('physicalMs',floor(extract(epoch from now()) * 1000)::bigint,'logical',logical),
 'entityType','focus_session','entityId','79100000-0000-4000-8000-000000000002',
 'command','focus_session.update','intent',jsonb_build_object('kind','update'),
 'normalizedResultPatch',jsonb_build_object('record',
   jsonb_build_object('id','79100000-0000-4000-8000-000000000002','userId',auth.uid(),
     'startedAt','2026-01-01T00:00:00Z','updatedAt','2026-01-01T00:00:02Z',
     'snapshot',jsonb_build_object('savedAt','2026-01-01T00:00:02Z','marker',marker))
   || CASE WHEN base_operation IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('baseOperationId',base_operation) END))
 || CASE WHEN base_revision IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('baseUpdatedAt',base_revision) END;
$body$;
DO $focus_predecessor$
DECLARE
  predecessor uuid := '79100000-0000-4000-8000-000000000003';
  successor uuid := '79100000-0000-4000-8000-000000000004';
  stale_sibling uuid := '79100000-0000-4000-8000-000000000005';
  original jsonb := pg_temp.focus_envelope(predecessor,1,'predecessor','"2026-01-01T00:00:00Z"'::jsonb,NULL);
  dependent jsonb := pg_temp.focus_envelope(successor,2,'successor',NULL,predecessor);
  status jsonb;
  marker text;
BEGIN
  PERFORM public.sync_apply_offline_command(dependent);
  status := public.sync_get_offline_command_status(jsonb_build_object('operationId',successor));
  PERFORM pg_temp.offline_retry_assert(
    status->>'status'='reconciliation-pending'
    AND status#>>'{domainApplyResult,reason}'='focus-base-operation-pending'
    AND status->>'domainRetryable'='true'
    AND NOT EXISTS (SELECT 1 FROM public.sync_operation_log WHERE operation_id=successor)
    AND (SELECT session_state->>'marker' FROM public.focus_sessions WHERE user_id=auth.uid())='initial',
    'Focus successor waits without changing the original session or writing a domain receipt');
  PERFORM public.sync_apply_offline_command(original);
  status := public.sync_get_offline_command_status(jsonb_build_object('operationId',predecessor));
  PERFORM pg_temp.offline_retry_assert(status#>>'{domainApplyResult,focus_revision_committed}'='true',
    'older logical predecessor can still establish a domain revision');
  PERFORM public.sync_apply_offline_command(dependent);
  status := public.sync_get_offline_command_status(jsonb_build_object('operationId',successor));
  SELECT session_state->>'marker' INTO marker FROM public.focus_sessions WHERE user_id=auth.uid();
  PERFORM pg_temp.offline_retry_assert(marker='successor'
    AND status#>>'{domainApplyResult,focus_revision_committed}'='true',
    'exact Focus successor commits once its predecessor exists');
  PERFORM public.sync_apply_offline_command(dependent);
  PERFORM pg_temp.offline_retry_assert(
    (SELECT count(*)=2 FROM public.sync_operation_log WHERE operation_id IN (predecessor,successor))
    AND (SELECT attempt_count=2 FROM public.sync_command_domain_apply_log WHERE operation_id=successor),
    'terminal Focus replay does not write another receipt or attempt');

  PERFORM public.sync_apply_offline_command(pg_temp.focus_envelope(stale_sibling,3,'stale sibling',NULL,predecessor));
  status := public.sync_get_offline_command_status(jsonb_build_object('operationId',stale_sibling));
  PERFORM pg_temp.offline_retry_assert(
    status#>>'{domainApplyResult,reason}'='focus-base-revision-changed'
    AND status->>'domainRetryable'='false' AND status->>'appliedToDomainTables'='false'
    AND (SELECT session_state->>'marker' FROM public.focus_sessions WHERE user_id=auth.uid())='successor',
    'once the session advances a sibling with the same old base cannot overwrite it');
END;
$focus_predecessor$;

SELECT 'OFFLINE_COMMAND_RETRY_SQL_PASS' AS result;
ROLLBACK;
