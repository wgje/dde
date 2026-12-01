-- Root executes transactional:false in its existing local Supabase sandbox.
-- Actual direct RPC EXECUTE probes run inside a rollback subtransaction, even
-- on the RED baseline. No legacy maintenance mutation survives a successful call.
BEGIN;
SET LOCAL statement_timeout='45s';
DO $local_profile$
BEGIN
 IF current_database()<>'sandbox' OR inet_server_addr() IS NOT NULL
  OR to_regprocedure('auth.uid()') IS NULL OR NOT EXISTS(SELECT 1 FROM pg_extension WHERE extname='supabase_vault') THEN
  RAISE EXCEPTION 'internal RPC ACL regression requires the root-owned local Supabase sandbox';
 END IF;
END; $local_profile$;
CREATE TEMP TABLE internal_acl_receipts(case_name text,actor text,passed boolean,detail jsonb);
CREATE FUNCTION pg_temp.internal_acl_probe(actor text,subject uuid,query text) RETURNS jsonb LANGUAGE plpgsql AS $probe$
DECLARE value jsonb;state text;message text;
BEGIN
 BEGIN
  EXECUTE format('SET LOCAL ROLE %I',actor);
  PERFORM set_config('request.jwt.claim.sub',coalesce(subject::text,''),true);
  PERFORM set_config('request.jwt.claim.role',actor,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',subject,'role',actor)::text,true);
  EXECUTE query INTO value;
  RAISE EXCEPTION USING ERRCODE='PZ029',MESSAGE='synthetic rollback after successful direct probe';
 EXCEPTION WHEN SQLSTATE 'PZ029' THEN
  RESET ROLE;
  RETURN jsonb_build_object('ok',true,'value',value,'effectsRolledBack',true);
 WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE,message=MESSAGE_TEXT;
  RESET ROLE;
  RETURN jsonb_build_object('ok',false,'sqlState',state,'message',message,'effectsRolledBack',true);
 END;
END; $probe$;
INSERT INTO auth.users(id) VALUES
 ('90c00a00-0000-4000-8000-000000000001'),('90c00a00-0000-4000-8000-000000000002');
INSERT INTO public.projects(id,owner_id,title) VALUES
 ('90c00a00-0000-4000-8000-000000000100','90c00a00-0000-4000-8000-000000000001','internal ACL original owner project');
INSERT INTO public.tasks(id,project_id,title,content) VALUES
 ('90c00a00-0000-4000-8000-000000000201','90c00a00-0000-4000-8000-000000000100','original task','original task content must survive quarantined write');
INSERT INTO public.black_box_entries(id,user_id,content) VALUES
 ('90c00a00-0000-4000-8000-000000000301','90c00a00-0000-4000-8000-000000000001','original black box content must survive attached trigger');
DO $actual_direct_rpc_calls$
DECLARE label text;query text;actor text;subject uuid;result jsonb;
BEGIN
 FOR label,query IN SELECT * FROM (VALUES
  ('get_full_project_data','SELECT to_jsonb(public.get_full_project_data(''90c00a00-0000-4000-8000-000000000100''))'),
  ('increment_routine_completion','SELECT to_jsonb(public.increment_routine_completion(''90c00a00-0000-4000-8000-000000000401'',''90c00a00-0000-4000-8000-000000000402'',''2026-12-01''))'),
  ('migrate_all_projects_to_v2','SELECT to_jsonb(row_result.*) FROM public.migrate_all_projects_to_v2() row_result'),
  ('migrate_project_data_to_v2','SELECT to_jsonb(row_result.*) FROM public.migrate_project_data_to_v2(''90c00a00-0000-4000-8000-000000000100'') row_result'),
  ('prevent_black_box_content_loss','SELECT public.prevent_black_box_content_loss()'),
  ('record_sync_write_quarantine','SELECT to_jsonb(public.record_sync_write_quarantine(''90c00a00-0000-4000-8100-000000000099'',''90c00a00-0000-4000-8000-000000000001'',''task'',''90c00a00-0000-4000-8000-000000000201'',NULL,''internal-acl-probe'',''synthetic-only'',''{}''::jsonb))'),
  ('sync_canonical_payload_digest','SELECT to_jsonb(public.sync_canonical_payload_digest(''{}''::jsonb))'),
  ('is_task_tombstoned','SELECT to_jsonb(public.is_task_tombstoned(''90c00a00-0000-4000-8000-000000000201''))'),
  ('is_connection_tombstoned','SELECT to_jsonb(public.is_connection_tombstoned(''90c00a00-0000-4000-8000-000000000501''))')
 ) AS calls(label,query) LOOP
  FOR actor,subject IN SELECT * FROM (VALUES
   ('authenticated'::text,'90c00a00-0000-4000-8000-000000000001'::uuid),
   ('authenticated','90c00a00-0000-4000-8000-000000000002'::uuid),
   ('anon',NULL::uuid),('service_role','90c00a00-0000-4000-8000-000000000001'::uuid),('service_role',NULL::uuid)
  ) AS identities(actor,subject) LOOP
   result:=pg_temp.internal_acl_probe(actor,subject,query);
   INSERT INTO internal_acl_receipts VALUES('direct-execute-denied:'||label||':'||coalesce(subject::text,'no-sub'),actor,
    coalesce(result->>'ok'='false' AND result->>'sqlState'='42501',false),result);
  END LOOP;
 END LOOP;
END; $actual_direct_rpc_calls$;
DO $owner_definer_and_trigger_paths$
DECLARE payload jsonb;result jsonb;replayed jsonb;owner_id constant uuid:='90c00a00-0000-4000-8000-000000000001';
 owner_functions integer;
BEGIN
 PERFORM set_config('request.jwt.claim.sub',owner_id::text,true);
 PERFORM set_config('request.jwt.claim.role','authenticated',true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',owner_id,'role','authenticated')::text,true);
 SELECT jsonb_build_object('operation_id','90c00a00-0000-4000-8100-000000000001',
  'protocol_version',s.min_protocol_version,'deployment_epoch',s.deployment_epoch,'client_origin','internal-acl-guarded-quarantine',
  'task',to_jsonb(row_task.*)||jsonb_build_object('content','proposed replacement belongs in quarantine and remains replayable'))
 INTO payload FROM public.tasks row_task CROSS JOIN public.sync_protocol_state s
 WHERE row_task.id='90c00a00-0000-4000-8000-000000000201' AND s.scope='global';
 SET LOCAL ROLE authenticated;
 result:=public.sync_upsert_task(payload);
 replayed:=public.sync_upsert_task(payload);
 RESET ROLE;
 INSERT INTO internal_acl_receipts VALUES('guarded-owner-definer-quarantine-and-digest-still-work','authenticated',
  coalesce(result->>'status'='quarantined' AND result->>'reason'='task_write_intent_required' AND replayed=result
   AND EXISTS(SELECT 1 FROM public.sync_write_quarantine WHERE operation_id='90c00a00-0000-4000-8100-000000000001')
   AND EXISTS(SELECT 1 FROM public.tasks WHERE id='90c00a00-0000-4000-8000-000000000201' AND content='original task content must survive quarantined write'),false),
  jsonb_build_object('rpc',result,'replay',replayed));
 SET LOCAL ROLE authenticated;
 UPDATE public.black_box_entries SET is_read=true WHERE id='90c00a00-0000-4000-8000-000000000301';
 RESET ROLE;
 INSERT INTO internal_acl_receipts VALUES('existing-blackbox-trigger-still-invokes-owner-function','authenticated',
  EXISTS(SELECT 1 FROM public.black_box_entries WHERE id='90c00a00-0000-4000-8000-000000000301'
   AND is_read AND content='original black box content must survive attached trigger')
  AND EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid='public.black_box_entries'::regclass
   AND t.tgfoid='public.prevent_black_box_content_loss()'::regprocedure AND t.tgenabled='O'),jsonb_build_object('contentPreserved',true));
 SELECT count(*) INTO owner_functions FROM unnest(ARRAY[
  'public.get_full_project_data(uuid)','public.increment_routine_completion(uuid,uuid,date)',
  'public.migrate_all_projects_to_v2()','public.migrate_project_data_to_v2(uuid)',
  'public.prevent_black_box_content_loss()','public.record_sync_write_quarantine(uuid,uuid,text,uuid,text,text,text,jsonb)',
  'public.sync_canonical_payload_digest(jsonb)','public.is_task_tombstoned(uuid)','public.is_connection_tombstoned(uuid)']) signature
 WHERE has_function_privilege('postgres',signature,'EXECUTE');
 INSERT INTO internal_acl_receipts VALUES('all-nine-owner-execute-rights-preserved','postgres',owner_functions=9,jsonb_build_object('ownerFunctionCount',owner_functions));
END; $owner_definer_and_trigger_paths$;
SELECT * FROM internal_acl_receipts ORDER BY case_name,actor;
DO $verdict$
BEGIN
 IF (SELECT count(*) FROM internal_acl_receipts)<>48 OR EXISTS(SELECT 1 FROM internal_acl_receipts WHERE NOT passed) THEN
  RAISE EXCEPTION 'INTERNAL_RPC_ACL_RETIREMENT_FAILED: %',
   (SELECT jsonb_agg(to_jsonb(r.*)) FROM internal_acl_receipts r WHERE NOT passed);
 END IF;
END; $verdict$;
ROLLBACK;
