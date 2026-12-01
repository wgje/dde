-- Synthetic-only actual public task RPCs; original IDs/content and reject receipts.
BEGIN;
INSERT INTO auth.users(id) VALUES('371ed3eb-619d-4d98-ac20-f057bb11bcac');
SELECT set_config('request.jwt.claim.sub','371ed3eb-619d-4d98-ac20-f057bb11bcac',true);
SELECT set_config('request.jwt.claims','{"sub":"371ed3eb-619d-4d98-ac20-f057bb11bcac","role":"authenticated"}',true);
INSERT INTO public.projects(id,owner_id,title,deleted_at) VALUES('1dc83eea-cf2b-40ae-bd39-e0327799d9a5','371ed3eb-619d-4d98-ac20-f057bb11bcac','deleted project',now());
INSERT INTO public.tasks(id,project_id,title,content) VALUES('6d366e93-0252-40ea-83da-9868fdb2b59d','1dc83eea-cf2b-40ae-bd39-e0327799d9a5','preserve original','preserve exact body');
DO $test$
DECLARE payload jsonb; result jsonb; repeated jsonb; oldrow jsonb; common jsonb;
BEGIN
 SELECT to_jsonb(r.*) INTO oldrow FROM public.tasks r WHERE id='6d366e93-0252-40ea-83da-9868fdb2b59d';
 SELECT jsonb_build_object('protocol_version',min_protocol_version,'deployment_epoch',deployment_epoch) INTO common FROM public.sync_protocol_state WHERE scope='global';
 payload:=common||jsonb_build_object('operation_id','1abd0a8b-8485-4f2e-a2e8-ec210dd92f5a','task',jsonb_build_object('id','6d366e93-0252-40ea-83da-9868fdb2b59d','project_id','1dc83eea-cf2b-40ae-bd39-e0327799d9a5','title','forbidden change','content','forbidden body','write_intent','task_full_upsert','updated_at',now()+interval '1 second'));
 result:=public.sync_upsert_task(payload);
 IF result->>'status' IS DISTINCT FROM 'unauthorized' OR result->>'reason' IS DISTINCT FROM 'project_not_owned' THEN RAISE EXCEPTION 'deleted project task mutation accepted: %',result; END IF;
 repeated:=public.sync_upsert_task(payload);
 IF repeated IS DISTINCT FROM result OR (SELECT to_jsonb(r.*) FROM public.tasks r WHERE id='6d366e93-0252-40ea-83da-9868fdb2b59d') IS DISTINCT FROM oldrow THEN RAISE EXCEPTION 'reject replay changed source task'; END IF;
 payload:=common||jsonb_build_object('operation_id','167887db-fdcd-4019-a010-46ede5b60475','project_id','1dc83eea-cf2b-40ae-bd39-e0327799d9a5','task_ids',jsonb_build_array('6d366e93-0252-40ea-83da-9868fdb2b59d'),'delete_mode','soft','base_updated_at_map',jsonb_build_object('6d366e93-0252-40ea-83da-9868fdb2b59d',oldrow->'updated_at'));
 result:=public.sync_delete_tasks(payload);
 IF result->>'status' IS DISTINCT FROM 'unauthorized' THEN RAISE EXCEPTION 'deleted project task delete accepted: %',result; END IF;
 IF public.sync_delete_tasks(payload) IS DISTINCT FROM result OR (SELECT to_jsonb(r.*) FROM public.tasks r WHERE id='6d366e93-0252-40ea-83da-9868fdb2b59d') IS DISTINCT FROM oldrow THEN RAISE EXCEPTION 'rejected delete changed source task'; END IF;
 IF (SELECT count(*) FROM public.sync_operation_log WHERE operation_id IN('1abd0a8b-8485-4f2e-a2e8-ec210dd92f5a','167887db-fdcd-4019-a010-46ede5b60475') AND user_id='371ed3eb-619d-4d98-ac20-f057bb11bcac' AND status='unauthorized')<>2 THEN RAISE EXCEPTION 'project rejection receipts are not durable'; END IF;
END;
$test$;
ROLLBACK;
