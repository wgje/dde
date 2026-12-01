-- Synthetic root-owned sandbox only. Exercise public RPCs, not private bodies.
BEGIN;
DO $task_mutation_semantics$
DECLARE
 v_owner uuid:='e3cbb861-1f16-4ab7-8d1a-c9da3dd07722';
 v_foreign uuid:='568824b9-033d-4fcf-a2c0-cf99c5bcc310';
 v_project uuid:='6e691396-f0ac-4775-a88b-380bad6a85d4';
 v_task uuid:='6a7df06c-944e-4b98-a81f-dd5ad3aa344c';
 v_new uuid:='e836b61a-d2ea-4789-b347-5c522f80b46e';
 v_tombstone uuid:='a1cf78ba-8b57-4e2c-b6fa-afb734849c70';
 v_purge uuid:='1287f854-6f82-4f53-8e57-7cbe35fa24f3';
 v_protocol integer;v_epoch bigint;v_env jsonb;v_payload jsonb;v_result jsonb;
 v_before jsonb;v_after jsonb;v_replay jsonb;v_record record;v_base timestamptz;
 v_expected_path text;v_calls integer;v_prior_mode text;v_guard_message text;
BEGIN
 INSERT INTO auth.users(id) VALUES(v_owner),(v_foreign);
 PERFORM set_config('request.jwt.claim.sub',v_owner::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner,'role','authenticated')::text,true);
 INSERT INTO public.projects(id,owner_id,title) VALUES(v_project,v_owner,'task semantics synthetic');
 SELECT coalesce(min_protocol_version,1),coalesce(deployment_epoch,0) INTO v_protocol,v_epoch FROM public.sync_protocol_state WHERE scope='global';
 v_env:=jsonb_build_object('protocol_version',coalesce(v_protocol,1),'deployment_epoch',coalesce(v_epoch,0),'client_git_sha','semantic-release-a','client_origin','https://synthetic.invalid');
 INSERT INTO public.tasks(id,project_id,title,content,updated_at,tags,priority,due_date,completed_at,stage,"order",x,y)
 VALUES(v_task,v_project,'saved title','saved content',now()-interval '1 day','["saved-tag"]','low',now()+interval '2 days',NULL,1,7,4,5);

 -- CASE attachment-only-intent-preserves-all-nonattachment-fields.
 SELECT to_jsonb(t),updated_at INTO v_before,v_base FROM public.tasks t WHERE id=v_task;
 v_payload:=v_env||jsonb_build_object('operation_id','70e1bb6c-699b-488b-9d23-df566bd1fd6b','task',jsonb_build_object(
   'id',v_task,'project_id',v_project,'updated_at',now(),'write_intent','task_attachment_update',
   'title','must-not-change','content','must-not-change','tags',jsonb_build_array('must-not-change'),'priority','high',
   'attachments',jsonb_build_array(jsonb_build_object('id','ea3a0be6-c479-4092-84eb-62fa7fd23dca','name','test.txt','url','synthetic://local'))));
 v_result:=public.sync_upsert_task(v_payload);
 IF v_result->>'status' IS DISTINCT FROM 'applied' THEN RAISE EXCEPTION 'attachment-only intent did not apply: %',v_result; END IF;
 SELECT to_jsonb(t) INTO v_after FROM public.tasks t WHERE id=v_task;
 IF(v_after-'attachments'-'updated_at') IS DISTINCT FROM(v_before-'attachments'-'updated_at')
   OR jsonb_array_length(v_after->'attachments')<>1 THEN RAISE EXCEPTION 'attachment-only changed unrelated data or lost metadata'; END IF;
 v_replay:=public.sync_upsert_task(v_payload||jsonb_build_object('client_git_sha','semantic-release-b','deployment_epoch',coalesce(v_epoch,0)+1,'client_origin','https://synthetic-b.invalid'));
 IF v_replay IS DISTINCT FROM v_result THEN RAISE EXCEPTION 'cross-deploy task replay differed: %',v_replay; END IF;
 v_replay:=public.sync_upsert_task(jsonb_set(v_payload,'{task,attachments}','[]'));
 IF v_replay->>'reason' IS DISTINCT FROM 'operation_id_payload_mismatch' THEN RAISE EXCEPTION 'changed task payload got old applied: %',v_replay; END IF;

 -- CASE full-upsert-supported-fields-have-authoritative-readback-before-applied.
 v_payload:=v_env||jsonb_build_object('operation_id','69eaa7cb-bb68-416c-b6b4-af015089033b','task',jsonb_build_object(
  'id',v_new,'project_id',v_project,'title','complete inserted task','content','complete body','updated_at',now(),
  'write_intent','task_full_upsert','status','completed','priority','high','due_date',now()+interval '1 day','completed_at',now()-interval '1 hour',
  'tags',jsonb_build_array('retained-tag'),'attachments',jsonb_build_array(jsonb_build_object('id','235653cf-75d8-4d5a-8944-182a4b88cb3a','name','full.txt','url','synthetic://local'))));
 v_result:=public.sync_upsert_task(v_payload);
 SELECT * INTO v_record FROM public.tasks WHERE id=v_new;
 IF v_result->>'status' IS DISTINCT FROM 'applied' OR v_record.tags IS DISTINCT FROM '["retained-tag"]'::jsonb
  OR v_record.priority IS DISTINCT FROM 'high' OR v_record.due_date IS DISTINCT FROM now()+interval '1 day'
  OR v_record.status IS DISTINCT FROM 'completed' OR v_record.completed_at IS DISTINCT FROM now()-interval '1 hour' OR jsonb_array_length(v_record.attachments)<>1
 THEN RAISE EXCEPTION 'full supported fields were lost after applied: result %, row %',v_result,to_jsonb(v_record); END IF;

 -- CASE active-status-clears-completion-time-by-the-existing-trigger-contract.
 v_payload:=jsonb_set(jsonb_set(v_payload,'{operation_id}','"dd5ea31a-d317-46de-83e9-46c1ef383366"'),'{task,status}','"active"');
 v_result:=public.sync_upsert_task(v_payload);
 IF v_result->>'status' IS DISTINCT FROM 'applied'
  OR NOT EXISTS(SELECT 1 FROM public.tasks WHERE id=v_new AND status='active' AND completed_at IS NULL)
 THEN RAISE EXCEPTION 'active/completed_at normalization contract changed: %',v_result; END IF;

 -- CASE validated-envelope-fallback-is-forwarded-to-batch.
 -- Explicit persisted baseline <= now avoids the earlier probe's future/now mismatch.
 SELECT updated_at INTO v_base FROM public.tasks WHERE id=v_task;
 v_payload:=v_env||jsonb_build_object('operation_id','18317f30-63e9-433c-8ff4-14313ae84475','base_updated_at',v_base,'task',jsonb_build_object(
   'id',v_task,'project_id',v_project,'title','fresh fallback title','content','fresh fallback content','write_intent','task_text_update'));
 v_result:=public.sync_upsert_task(v_payload);
 IF v_result->>'status' IS DISTINCT FROM 'applied' OR NOT EXISTS(SELECT 1 FROM public.tasks WHERE id=v_task AND title='fresh fallback title' AND content='fresh fallback content')
 THEN RAISE EXCEPTION 'accepted fallback baseline was not actually written: %',v_result; END IF;
 IF(SELECT attachments FROM public.tasks WHERE id=v_task) IS DISTINCT FROM v_after->'attachments' THEN RAISE EXCEPTION 'text fallback reset attachments'; END IF;

 -- CASE old-task-timestamp-is-declined-and-missing-timestamp-is-declined.
 SELECT to_jsonb(t),updated_at INTO v_before,v_base FROM public.tasks t WHERE id=v_task;
 v_payload:=v_env||jsonb_build_object('operation_id','7a878898-913e-4c2e-8654-08adba3da998','task',jsonb_build_object(
   'id',v_task,'project_id',v_project,'title','stale forbidden','content','stale forbidden','updated_at',v_base-interval '2 days','write_intent','task_text_update'));
 v_result:=public.sync_upsert_task(v_payload);
 IF v_result->>'status' IS DISTINCT FROM 'remote-newer' OR(SELECT to_jsonb(t) FROM public.tasks t WHERE id=v_task) IS DISTINCT FROM v_before
 THEN RAISE EXCEPTION 'stale task mutated authoritative state: %',v_result; END IF;
 v_payload:=jsonb_set(v_payload-'base_updated_at','{operation_id}','"3240aab3-dc37-4e62-8939-0e01880bcdf9"') #- '{task,updated_at}';
 v_result:=public.sync_upsert_task(v_payload);
 IF v_result->>'status' IS DISTINCT FROM 'remote-newer' OR v_result->>'reason' IS DISTINCT FROM 'missing_task_timestamp'
  OR(SELECT to_jsonb(t) FROM public.tasks t WHERE id=v_task) IS DISTINCT FROM v_before
 THEN RAISE EXCEPTION 'timestamp-less task got applied or mutated: %',v_result; END IF;

 -- CASE owner/protocol/tombstone guards remain ahead of writes.
 PERFORM set_config('request.jwt.claim.sub',v_foreign::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_foreign,'role','authenticated')::text,true);
 v_result:=public.sync_upsert_task(jsonb_set(v_payload,'{operation_id}','"ceff7aee-857c-45c4-961e-8c379150242d"'));
 IF v_result->>'status' IS DISTINCT FROM 'unauthorized' THEN RAISE EXCEPTION 'foreign owner task applied: %',v_result; END IF;
 PERFORM set_config('request.jwt.claim.sub',v_owner::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner,'role','authenticated')::text,true);
 v_result:=public.sync_upsert_task(v_env||jsonb_build_object('operation_id','8f0a13f4-07e8-4b48-b5a0-470ea8405989','protocol_version',0,'task',jsonb_build_object('id',v_task,'project_id',v_project,'write_intent','task_text_update','updated_at',now(),'title','protocol forbidden')));
 IF v_result->>'status' IS DISTINCT FROM 'client-version-rejected' THEN RAISE EXCEPTION 'old protocol task applied: %',v_result; END IF;
 INSERT INTO public.task_tombstones(task_id,project_id,deleted_at,deleted_by) VALUES(v_tombstone,v_project,now(),v_owner);
 BEGIN
  v_result:=public.sync_upsert_task(v_env||jsonb_build_object('operation_id','3a6ff9d8-22b7-4ee7-a61b-9a04ca9bce3b','task',jsonb_build_object('id',v_tombstone,'project_id',v_project,'write_intent','task_full_upsert','updated_at',now(),'title','must not resurrect','content','must not resurrect')));
 EXCEPTION WHEN SQLSTATE 'P0001' THEN
  GET STACKED DIAGNOSTICS v_guard_message=MESSAGE_TEXT;
  IF v_guard_message IS DISTINCT FROM 'Task project mismatch' THEN RAISE; END IF;
 END;
 IF EXISTS(SELECT 1 FROM public.tasks WHERE id=v_tombstone) THEN RAISE EXCEPTION 'task tombstone was resurrected: %',v_result; END IF;

 -- CASE quarantine-result-and-receipt-are-consistent-and-preserve-original-data.
 SELECT value INTO v_prior_mode FROM public.data_safety_flags WHERE key='sync_mode';
 UPDATE public.data_safety_flags SET value='quarantine' WHERE key='sync_mode';
 SELECT to_jsonb(t) INTO v_before FROM public.tasks t WHERE id=v_task;
 v_payload:=v_env||jsonb_build_object('operation_id','2a5e27ea-ae55-4899-aa4c-bc41122bde66','task',jsonb_build_object(
   'id',v_task,'project_id',v_project,'title','quarantine forbidden','content','quarantine forbidden','write_intent','task_text_update','updated_at',now()));
 v_result:=public.sync_upsert_task(v_payload);
 IF v_result->>'status' IS DISTINCT FROM 'quarantined' OR v_result->>'decision' IS DISTINCT FROM 'quarantined'
  OR NOT EXISTS(SELECT 1 FROM public.sync_operation_log WHERE operation_id='2a5e27ea-ae55-4899-aa4c-bc41122bde66'::uuid AND status='quarantined' AND result_payload->>'status'='quarantined')
  OR(SELECT to_jsonb(t) FROM public.tasks t WHERE id=v_task) IS DISTINCT FROM v_before
 THEN RAISE EXCEPTION 'quarantine mode status/result/data disagree: %',v_result; END IF;
 v_result:=public.sync_upsert_task(jsonb_set(v_payload,'{operation_id}','"8f701f2e-b814-4450-b3ab-f43dddfe9080"') #- '{task,updated_at}');
 IF v_result->>'status' IS DISTINCT FROM 'quarantined' OR v_result->>'reason' IS DISTINCT FROM 'missing_task_timestamp'
  OR(SELECT to_jsonb(t) FROM public.tasks t WHERE id=v_task) IS DISTINCT FROM v_before
 THEN RAISE EXCEPTION 'missing timestamp quarantine was misclassified or wrote: %',v_result; END IF;
 UPDATE public.data_safety_flags SET value=v_prior_mode WHERE key='sync_mode';

 -- CASE public-purge-evaluates-side-effects-once-with-correlated-count-path-outbox.
 INSERT INTO public.tasks(id,project_id,title,content,updated_at,attachments) VALUES(v_purge,v_project,'purge me','retain export before purge',now(),
  jsonb_build_array(jsonb_build_object('id','7638493e-4bda-4cec-a741-a121ee1d54c4','name','purge.txt','url','synthetic://local')));
 SELECT updated_at INTO v_base FROM public.tasks WHERE id=v_purge;
 v_expected_path:=v_owner::text||'/'||v_project::text||'/'||v_purge::text||'/7638493e-4bda-4cec-a741-a121ee1d54c4.txt';
 v_payload:=v_env||jsonb_build_object('operation_id','d8712e40-6af0-4195-aab4-03024085388d','project_id',v_project,'delete_mode','purge','task_ids',jsonb_build_array(v_purge),'base_updated_at_map',jsonb_build_object(v_purge::text,v_base));
 v_result:=public.sync_delete_tasks(v_payload);
 SELECT call_count INTO v_calls FROM public.purge_rate_limits WHERE user_id=v_owner;
 IF v_result->>'status' IS DISTINCT FROM 'applied' OR(v_result->>'deleted_count')::integer<>1 OR v_calls<>1
  OR NOT(v_result->'attachment_paths' @> to_jsonb(ARRAY[v_expected_path])) OR EXISTS(SELECT 1 FROM public.tasks WHERE id=v_purge)
  OR NOT EXISTS(SELECT 1 FROM public.attachment_cleanup_jobs WHERE object_path=v_expected_path)
 THEN RAISE EXCEPTION 'purge called more than once or count/path/outbox disagree: %, calls %',v_result,v_calls; END IF;
 v_replay:=public.sync_delete_tasks(v_payload||jsonb_build_object('client_git_sha','after-purge-release','deployment_epoch',coalesce(v_epoch,0)+1));
 IF v_replay IS DISTINCT FROM v_result OR(SELECT call_count FROM public.purge_rate_limits WHERE user_id=v_owner)<>1 THEN RAISE EXCEPTION 'purge replay repeated side effects'; END IF;
 -- Nonfinite delete baselines still skip rather than delete.
 SELECT updated_at INTO v_base FROM public.tasks WHERE id=v_task;
 v_result:=public.sync_delete_tasks(v_env||jsonb_build_object('operation_id','fe9d68d6-d6a4-446e-8b6f-56ce6e8302ce','project_id',v_project,'delete_mode','purge',
   'task_ids',jsonb_build_array(v_task),'base_updated_at_map',jsonb_build_object(v_task::text,'infinity')));
 IF NOT EXISTS(SELECT 1 FROM public.tasks WHERE id=v_task) OR NOT(v_result->'skipped_ids' @> to_jsonb(ARRAY[v_task])) THEN RAISE EXCEPTION 'nonfinite purge baseline accepted: %',v_result; END IF;
 IF has_function_privilege('authenticated','public.batch_upsert_tasks(jsonb[],uuid)','EXECUTE')
   OR has_function_privilege('service_role','public.batch_upsert_tasks(jsonb[],uuid)','EXECUTE')
   OR has_function_privilege('authenticated','public.sync_upsert_task__unguarded_20260628(jsonb)','EXECUTE')
   OR has_function_privilege('service_role','public.sync_upsert_task__unguarded_20260628(jsonb)','EXECUTE') THEN RAISE EXCEPTION 'private task helper ACL expanded'; END IF;
 RAISE NOTICE 'PASS public task fields/attachment/fallback/LWW/owner/protocol/tombstone and single-call purge regressions';
END;
$task_mutation_semantics$;
ROLLBACK;
