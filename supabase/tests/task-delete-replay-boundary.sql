-- Synthetic only. Run public RPC; retain row bytes and operation receipt assertions.
BEGIN;
DO $test$
DECLARE
 owner_id uuid := '9bbfa85c-2303-4db1-8dae-6a60eee63272'; project_id uuid := '47a66dd9-ddd4-450c-9de0-85dadd37b9a7'; task_id uuid := '1d819627-b308-4cdf-be19-b9c2e6fc9129';
 op uuid := '60c92d75-e6f7-4ad5-a832-5350168e4c57'; env jsonb; payload jsonb; result jsonb; replay jsonb;
 before_row jsonb; after_row jsonb; baseline timestamptz; protocol integer; epoch bigint;
 intent_name text; skew_ms integer; deleted_task uuid; restore_op uuid; foreign_id uuid; foreign_project uuid;
BEGIN
 INSERT INTO auth.users(id) VALUES(owner_id);
 PERFORM set_config('request.jwt.claim.sub',owner_id::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',owner_id,'role','authenticated')::text,true);
 INSERT INTO public.projects(id,owner_id,title) VALUES(project_id,owner_id,'delete boundary synthetic');
 SELECT min_protocol_version,deployment_epoch INTO protocol,epoch FROM public.sync_protocol_state WHERE scope='global';
 env:=jsonb_build_object('protocol_version',coalesce(protocol,1),'deployment_epoch',coalesce(epoch,0),
  'client_git_sha','synthetic-boundary','client_origin','https://synthetic.invalid');
 INSERT INTO public.tasks(id,project_id,title,content,deleted_at,updated_at)
 VALUES(task_id,project_id,'soft deleted original','retained body',now(),now());
 SELECT to_jsonb(t),updated_at INTO before_row,baseline FROM public.tasks t WHERE id=task_id;
 payload:=env||jsonb_build_object('operation_id',op,'task',jsonb_build_object(
  'id',task_id,'project_id',project_id,'title','stale resurrection','content','stale resurrection',
  'write_intent','task_full_upsert','updated_at',baseline-interval '500 milliseconds'));
 result:=public.sync_upsert_task(payload);
 SELECT to_jsonb(t) INTO after_row FROM public.tasks t WHERE id=task_id;
 IF result->>'status' IS DISTINCT FROM 'remote-newer' OR result->>'reason' IS DISTINCT FROM 'task_deleted'
  OR after_row IS DISTINCT FROM before_row THEN
  RAISE EXCEPTION 'RED: full upsert resurrected/changed soft-deleted task or lacked receipt: %',result;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.sync_operation_log l WHERE l.operation_id=op
  AND l.status='remote-newer' AND l.reject_reason='task_deleted') THEN RAISE EXCEPTION 'rejection was not durable'; END IF;
 replay:=public.sync_upsert_task(payload);
 IF replay IS DISTINCT FROM result THEN RAISE EXCEPTION 'same-operation rejection replay differs'; END IF;

 -- Every ordinary write intent stays a no-op even inside the 1-second LWW grace.
 FOREACH intent_name IN ARRAY ARRAY['task_full_upsert','task_text_update','task_structure_update','task_attachment_update'] LOOP
  FOREACH skew_ms IN ARRAY ARRAY[-500,0,500] LOOP
   op:=gen_random_uuid();
   payload:=env||jsonb_build_object('operation_id',op,'task',jsonb_build_object(
    'id',task_id,'project_id',project_id,'title','must stay deleted','content','must stay deleted',
    'write_intent',intent_name,'updated_at',baseline+skew_ms*interval '1 millisecond'));
   result:=public.sync_upsert_task(payload);
   SELECT to_jsonb(t) INTO after_row FROM public.tasks t WHERE id=task_id;
   IF result->>'reason' IS DISTINCT FROM 'task_deleted' OR after_row IS DISTINCT FROM before_row
    OR NOT EXISTS(SELECT 1 FROM public.sync_operation_log l WHERE l.operation_id=op AND l.reject_reason='task_deleted') THEN
    RAISE EXCEPTION 'ordinary intent % skew % mutated deleted state: %',intent_name,skew_ms,result;
   END IF;
  END LOOP;
 END LOOP;
 -- A mislabeled soft-delete intent without a deletion field is not an explicit restore.
 payload:=env||jsonb_build_object('operation_id',gen_random_uuid(),'task',jsonb_build_object(
  'id',task_id,'project_id',project_id,'title','not a restore','content','not a restore','write_intent','task_soft_delete','updated_at',baseline));
 result:=public.sync_upsert_task(payload);
 SELECT to_jsonb(t) INTO after_row FROM public.tasks t WHERE id=task_id;
 IF result->>'reason' IS DISTINCT FROM 'task_deleted' OR after_row IS DISTINCT FROM before_row THEN
  RAISE EXCEPTION 'implicit restore without deletion field was accepted: %',result;
 END IF;
 -- An empty deletion string must not be normalized into an explicit null restore.
 payload:=env||jsonb_build_object('operation_id',gen_random_uuid(),'task',jsonb_build_object(
  'id',task_id,'project_id',project_id,'title','not a restore','content','not a restore',
  'write_intent','task_soft_delete','deletedAt','','updated_at',baseline));
 result:=public.sync_upsert_task(payload);
 SELECT to_jsonb(t) INTO after_row FROM public.tasks t WHERE id=task_id;
 IF result->>'reason' IS DISTINCT FROM 'task_deleted' OR after_row IS DISTINCT FROM before_row THEN
  RAISE EXCEPTION 'empty deletion field was normalized into implicit restore: %',result;
 END IF;
 -- Conflicting snake/camel deletion fields cannot ambiguously choose a restore.
 payload:=env||jsonb_build_object('operation_id',gen_random_uuid(),'task',jsonb_build_object(
  'id',task_id,'project_id',project_id,'title','ambiguous restore','content','ambiguous restore',
  'write_intent','task_soft_delete','deletedAt',NULL,'deleted_at',baseline,'updated_at',baseline));
 result:=public.sync_upsert_task(payload);
 SELECT to_jsonb(t) INTO after_row FROM public.tasks t WHERE id=task_id;
 IF result->>'reason' IS DISTINCT FROM 'task_deleted' OR after_row IS DISTINCT FROM before_row THEN
  RAISE EXCEPTION 'conflicting deletion aliases were accepted: %',result;
 END IF;
 -- Stale explicit restore remains subject to the normal LWW boundary.
 payload:=env||jsonb_build_object('operation_id',gen_random_uuid(),'task',jsonb_build_object(
  'id',task_id,'project_id',project_id,'title','stale restore','content','stale restore','write_intent','task_soft_delete','deletedAt',NULL,'updated_at',baseline-interval '5 seconds'));
 result:=public.sync_upsert_task(payload);
 IF result->>'status' IS DISTINCT FROM 'remote-newer' THEN RAISE EXCEPTION 'stale explicit restore bypassed LWW: %',result; END IF;
 SELECT to_jsonb(t) INTO after_row FROM public.tasks t WHERE id=task_id;
 IF after_row IS DISTINCT FROM before_row THEN RAISE EXCEPTION 'stale restore changed data'; END IF;
 -- A fresh explicit null restores the original content, not stale snapshot fields.
 restore_op:=gen_random_uuid();
 payload:=env||jsonb_build_object('operation_id',restore_op,'task',jsonb_build_object(
  'id',task_id,'project_id',project_id,'write_intent','task_soft_delete','deletedAt',NULL,'updated_at',baseline,
  'title','not allowed to change title','content','not allowed to change content'));
 result:=public.sync_upsert_task(payload);
 IF result->>'status' IS DISTINCT FROM 'applied'
  OR NOT EXISTS(SELECT 1 FROM public.tasks t WHERE t.id=task_id AND t.deleted_at IS NULL
   AND t.title='soft deleted original' AND t.content='retained body') THEN RAISE EXCEPTION 'explicit restore failed: %',result; END IF;
 replay:=public.sync_upsert_task(payload);
 IF replay IS DISTINCT FROM result THEN RAISE EXCEPTION 'explicit restore replay differs'; END IF;

 -- A permanent-delete tombstone wins regardless of the incoming write timestamp.
 deleted_task:=gen_random_uuid();
 INSERT INTO public.task_tombstones(task_id,project_id,deleted_at) VALUES(deleted_task,project_id,now());
 op:=gen_random_uuid();
 payload:=env||jsonb_build_object('operation_id',op,'task',jsonb_build_object(
  'id',deleted_task,'project_id',project_id,'title','purged replay','content','purged replay',
  'write_intent','task_full_upsert','updated_at',now()+interval '500 milliseconds'));
 result:=public.sync_upsert_task(payload);
 IF result->>'status' IS DISTINCT FROM 'remote-newer' OR result->>'reason' IS DISTINCT FROM 'remote-tombstone'
  OR EXISTS(SELECT 1 FROM public.tasks t WHERE t.id=deleted_task) THEN
  RAISE EXCEPTION 'tombstone resurrection was not rejected: %',result;
 END IF;
 replay:=public.sync_upsert_task(payload);
 IF replay IS DISTINCT FROM result THEN RAISE EXCEPTION 'tombstone rejection replay differs'; END IF;

 -- Actual guarded purge records a tombstone, then a replay cannot reinsert the task.
 deleted_task:=gen_random_uuid();
 INSERT INTO public.tasks(id,project_id,title,content) VALUES(deleted_task,project_id,'purge synthetic','purge synthetic');
 SELECT updated_at INTO baseline FROM public.tasks t WHERE t.id=deleted_task;
 result:=public.sync_delete_tasks(env||jsonb_build_object('operation_id',gen_random_uuid(),
  'project_id',project_id,'delete_mode','purge','task_ids',jsonb_build_array(deleted_task),
  'base_updated_at_map',jsonb_build_object(deleted_task::text,baseline)));
 IF result->>'status' IS DISTINCT FROM 'applied' OR EXISTS(SELECT 1 FROM public.tasks t WHERE t.id=deleted_task)
  OR NOT EXISTS(SELECT 1 FROM public.task_tombstones tt WHERE tt.task_id=deleted_task) THEN
  RAISE EXCEPTION 'real purge did not preserve deletion evidence: %',result;
 END IF;
 payload:=env||jsonb_build_object('operation_id',gen_random_uuid(),'task',jsonb_build_object(
  'id',deleted_task,'project_id',project_id,'title','purged write','content','purged write','updated_at',now()));
 result:=public.sync_upsert_task(payload);
 IF result->>'reason' IS DISTINCT FROM 'remote-tombstone' THEN RAISE EXCEPTION 'real purge replay not terminal: %',result; END IF;
 -- Legacy purges without a tombstone remain fenced by owner-scoped audit evidence.
 deleted_task:=gen_random_uuid();
 INSERT INTO public.task_change_audit(task_id,project_id,owner_id,op,old_record)
 VALUES(deleted_task,project_id,owner_id,'DELETE','{}'::jsonb);
 payload:=env||jsonb_build_object('operation_id',gen_random_uuid(),'task',jsonb_build_object(
  'id',deleted_task,'project_id',project_id,'title','legacy purge','content','legacy purge','updated_at',now()));
 result:=public.sync_upsert_task(payload);
 IF result->>'reason' IS DISTINCT FROM 'remote-tombstone' OR EXISTS(SELECT 1 FROM public.tasks t WHERE t.id=deleted_task) THEN
  RAISE EXCEPTION 'legacy purge audit evidence lost: %',result;
 END IF;
 RAISE NOTICE 'PASS: real purge RPC and missing-tombstone audit fence';
 -- The same task id must not bypass a foreign-owner tombstone by changing project id.
 foreign_id:=gen_random_uuid(); foreign_project:=gen_random_uuid(); deleted_task:=gen_random_uuid();
 INSERT INTO auth.users(id) VALUES(foreign_id);
 INSERT INTO public.projects(id,owner_id,title) VALUES(foreign_project,foreign_id,'foreign synthetic');
 INSERT INTO public.task_tombstones(task_id,project_id,deleted_at) VALUES(deleted_task,foreign_project,now());
 payload:=env||jsonb_build_object('operation_id',gen_random_uuid(),'task',jsonb_build_object(
  'id',deleted_task,'project_id',project_id,'title','foreign deleted task','content','foreign deleted task',
  'write_intent','task_full_upsert','updated_at',now()));
 result:=public.sync_upsert_task(payload);
 IF result->>'status' IS DISTINCT FROM 'unauthorized' OR result->>'reason' IS DISTINCT FROM 'task_not_owned'
  OR EXISTS(SELECT 1 FROM public.tasks t WHERE t.id=deleted_task) THEN
  RAISE EXCEPTION 'foreign tombstone ownership bypass: %',result;
 END IF;
 RAISE NOTICE 'PASS: tombstone replay and foreign-owner identity fence';
 RAISE NOTICE 'PASS: ordinary intents12, missing/empty/conflicting restore rejected, stale restore rejected, explicit restore and replay preserved';
 RAISE NOTICE 'PASS: full-upsert soft-delete no-op and durable replay receipt';
END;
$test$;
ROLLBACK;

-- Exercise public RPC with actual authenticated role, not only root + auth claims.
BEGIN;
CREATE TEMP TABLE task_delete_role_fixture(owner_id uuid, project_id uuid, task_id uuid, operation_id uuid, payload jsonb);
DO $fixture$
DECLARE o uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); t uuid:=gen_random_uuid(); op uuid:=gen_random_uuid();
BEGIN
 INSERT INTO auth.users(id) VALUES(o);
 INSERT INTO public.projects(id,owner_id,title) VALUES(p,o,'authenticated boundary');
 INSERT INTO public.tasks(id,project_id,title,content,deleted_at) VALUES(t,p,'retained','retained',now());
 INSERT INTO pg_temp.task_delete_role_fixture VALUES(o,p,t,op,jsonb_build_object(
  'operation_id',op,'protocol_version',1,'client_origin','https://synthetic.invalid',
  'task',jsonb_build_object('id',t,'project_id',p,'title','resurrection','content','resurrection',
   'write_intent','task_full_upsert','updated_at',now())));
 PERFORM set_config('request.jwt.claim.sub',o::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',o,'role','authenticated')::text,true);
END;
$fixture$;
GRANT SELECT ON pg_temp.task_delete_role_fixture TO authenticated;
SET LOCAL ROLE authenticated;
DO $authenticated$
DECLARE f record; result jsonb; replay jsonb;
BEGIN
 SELECT * INTO f FROM pg_temp.task_delete_role_fixture;
 IF current_user<>'authenticated' THEN RAISE EXCEPTION 'role test is not authenticated'; END IF;
 result:=public.sync_upsert_task(f.payload);
 IF result->>'status' IS DISTINCT FROM 'remote-newer' OR result->>'reason' IS DISTINCT FROM 'task_deleted'
  OR NOT EXISTS(SELECT 1 FROM public.tasks WHERE id=f.task_id AND deleted_at IS NOT NULL AND content='retained') THEN
  RAISE EXCEPTION 'authenticated delete boundary failed: %',result;
 END IF;
 replay:=public.sync_upsert_task(f.payload);
 IF replay IS DISTINCT FROM result THEN RAISE EXCEPTION 'authenticated rejection replay differs'; END IF;
 RAISE NOTICE 'PASS: actual authenticated public RPC/RLS no-resurrection and replay';
END;
$authenticated$;
RESET ROLE;
DO $receipt$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.sync_operation_log l JOIN pg_temp.task_delete_role_fixture f
  ON l.operation_id=f.operation_id AND l.user_id=f.owner_id WHERE l.status='remote-newer'
  AND l.reject_reason='task_deleted' AND l.payload_digest IS NOT NULL AND l.replay_payload_digest IS NOT NULL)
 THEN RAISE EXCEPTION 'authenticated refusal lacks durable digest-bound receipt'; END IF;
END;
$receipt$;
ROLLBACK;


-- Exact historical task-delete ACKs must win before the current 100-ID bound,
-- while a changed payload and a brand-new over-limit operation remain rejected.
BEGIN;
DO $historical_delete_replay_boundary$
DECLARE
  v_owner uuid := gen_random_uuid();
  v_project uuid := gen_random_uuid();
  v_operation uuid := gen_random_uuid();
  v_new_operation uuid := gen_random_uuid();
  v_task uuid := gen_random_uuid();
  v_claim_operation uuid := gen_random_uuid();
  v_upsert_operation uuid := gen_random_uuid();
  v_new_upsert_operation uuid := gen_random_uuid();
  v_ids jsonb;
  v_changed_ids jsonb;
  v_payload jsonb;
  v_changed_payload jsonb;
  v_new_payload jsonb;
  v_ack jsonb;
  v_task_payload jsonb;
  v_task_ack jsonb;
  v_result jsonb;
  v_rejected boolean := false;
BEGIN
  INSERT INTO auth.users(id) VALUES(v_owner);
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  INSERT INTO public.projects(id, owner_id, title)
    VALUES(v_project, v_owner, 'historical task-delete replay boundary');
  INSERT INTO public.tasks(id, project_id, title, content, deleted_at, updated_at)
    VALUES(v_task, v_project, 'claimed root', 'claimed root', now(), now());

  SELECT jsonb_agg(gen_random_uuid()) INTO v_ids
  FROM generate_series(1, 101);
  SELECT jsonb_agg(gen_random_uuid()) INTO v_changed_ids
  FROM generate_series(1, 102);
  v_payload := jsonb_build_object(
    'operation_id', v_operation,
    'project_id', v_project,
    'task_ids', v_ids,
    'delete_mode', 'purge'
  );
  v_ack := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_operation,
    'project_id', v_project,
    'deleted_count', 101
  );

  INSERT INTO public.sync_operation_log(
    operation_id, user_id, entity_type, entity_id, status, result_payload,
    payload_digest, replay_payload_digest, replay_identity_digest
  ) VALUES (
    v_operation, v_owner, 'task-delete', v_project, 'applied', v_ack,
    encode(extensions.digest(v_payload::text, 'sha256'), 'hex'),
    public.sync_rpc_replay_payload_digest(v_payload),
    encode(extensions.digest(
      public.sync_rpc_replay_identity(v_operation, v_owner, v_payload)::text,
      'sha256'
    ), 'hex')
  );

  -- Matching historical ACK: the over-limit historical payload is returned
  -- without entering shape, claim, or current batch-bound validation.
  v_result := public.sync_delete_tasks(v_payload);
  IF v_result IS DISTINCT FROM v_ack THEN
    RAISE EXCEPTION 'historical over-limit ACK was not replayed exactly: %', v_result;
  END IF;

  -- Same operation id with changed business payload: fail closed before the
  -- current bound, with the stable digest mismatch reason.
  v_changed_payload := jsonb_set(
    v_payload, '{task_ids}', v_changed_ids, true
  );
  v_result := public.sync_delete_tasks(v_changed_payload);
  IF v_result->>'status' IS DISTINCT FROM 'unauthorized'
     OR v_result->>'reason' IS DISTINCT FROM 'operation_id_payload_mismatch'
     OR v_result->>'operation_id' IS DISTINCT FROM v_operation::text THEN
    RAISE EXCEPTION 'changed historical payload did not fail closed: %', v_result;
  END IF;

  -- A new operation id still has to satisfy the current 100-ID boundary.
  v_new_payload := jsonb_set(
    v_payload, '{operation_id}', to_jsonb(v_new_operation), true
  );
  BEGIN
    v_result := public.sync_delete_tasks(v_new_payload);
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_rejected := SQLERRM LIKE '%at most 100 task ids%';
  END;
  IF v_rejected IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'new over-limit delete was not rejected by the current bound: %', v_result;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.sync_operation_log
    WHERE operation_id = v_new_operation
  ) THEN
    RAISE EXCEPTION 'rejected new over-limit operation created a receipt';
  END IF;

  -- Historical generic task upsert ACK must also precede a live claim fence.
  -- The claim fixture deliberately matches the root-restore fence shape.
  INSERT INTO public.task_structure_operation_manifests(
    operation_id, owner_id, project_id, kind, request_digest, manifest_digest,
    member_count, connection_count, connection_manifest, status
  ) VALUES (
    v_claim_operation, v_owner, v_project, 'keep-children',
    repeat('1', 64), repeat('2', 64), 1, 0, '[]'::jsonb, 'applied'
  );
  INSERT INTO public.task_structure_operation_members(
    operation_id, task_id, pre_structure_revision, post_structure_revision,
    pre_parent_id, pre_stage, pre_order, pre_rank, pre_x, pre_y, pre_short_id,
    pre_deleted_at, pre_parking_meta,
    post_parent_id, post_stage, post_order, post_rank, post_x, post_y, post_short_id,
    post_deleted_at, post_parking_meta
  ) VALUES (
    v_claim_operation, v_task, 0, 1,
    NULL, 1, 1, 1, 0, 0, 'R',
    NULL, '{}'::jsonb,
    NULL, NULL, NULL, NULL, NULL, NULL, NULL,
    now(), NULL
  );
  INSERT INTO public.task_structure_lifecycle_claims(
    entity_type, entity_id, operation_id, owner_id, project_id
  ) VALUES ('task', v_task, v_claim_operation, v_owner, v_project);

  v_task_payload := jsonb_build_object(
    'operation_id', v_upsert_operation,
    'task', jsonb_build_object(
      'id', v_task,
      'project_id', v_project,
      'deleted_at', NULL,
      'content', 'historical claimed restore'
    )
  );
  v_task_ack := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_upsert_operation,
    'task_id', v_task
  );
  INSERT INTO public.sync_operation_log(
    operation_id, user_id, entity_type, entity_id, status, result_payload,
    payload_digest, replay_payload_digest, replay_identity_digest
  ) VALUES (
    v_upsert_operation, v_owner, 'task', v_task, 'applied', v_task_ack,
    encode(extensions.digest(v_task_payload::text, 'sha256'), 'hex'),
    public.sync_rpc_replay_payload_digest(v_task_payload),
    encode(extensions.digest(
      public.sync_rpc_replay_identity(v_upsert_operation, v_owner, v_task_payload)::text,
      'sha256'
    ), 'hex')
  );
  v_result := public.sync_upsert_task(v_task_payload);
  IF v_result IS DISTINCT FROM v_task_ack THEN
    RAISE EXCEPTION 'historical claimed task-upsert ACK was not replayed exactly: %', v_result;
  END IF;

  v_result := public.sync_upsert_task(jsonb_set(
    v_task_payload, '{operation_id}', to_jsonb(v_new_upsert_operation), true
  ));
  IF v_result->>'status' IS DISTINCT FROM 'rejected'
     OR v_result->>'reason' IS DISTINCT FROM 'dedicated_task_structure_restore_required' THEN
    RAISE EXCEPTION 'new claimed task upsert bypassed the claim fence: %', v_result;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.sync_operation_log
    WHERE operation_id = v_new_upsert_operation
  ) THEN
    RAISE EXCEPTION 'rejected claimed task upsert created a receipt';
  END IF;

  RAISE NOTICE 'PASS: historical over-limit ACK replay, changed-payload mismatch, new bound rejection, and claimed upsert ACK precedence';
END;
$historical_delete_replay_boundary$;
ROLLBACK;
