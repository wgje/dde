-- Synthetic managed Supabase-profile database only; root executes this file.
-- No public function replacements, network, blobs or production/auth mutations.
-- Public seam: sync_upsert_connection plus exact RPC receipt/domain readback.
-- Companion access matrix covers the broader identity/table denominator.
BEGIN;
SET LOCAL statement_timeout='30s';
SET LOCAL TIME ZONE 'UTC';
CREATE TEMP TABLE active_connection_receipts(case_name text PRIMARY KEY,passed boolean,detail text);
INSERT INTO auth.users(id) VALUES('90c00600-0000-4000-8000-000000000001'),('90c00600-0000-4000-8000-000000000002');
SELECT set_config('request.jwt.claim.sub','90c00600-0000-4000-8000-000000000001',true);
SELECT set_config('request.jwt.claims','{"sub":"90c00600-0000-4000-8000-000000000001","role":"authenticated"}',true);
INSERT INTO public.projects(id,owner_id,title,deleted_at,updated_at) VALUES
 ('90c00600-0000-4000-8000-000000000100','90c00600-0000-4000-8000-000000000001','active owner',NULL,'2026-11-01'),
 ('90c00600-0000-4000-8000-000000000101','90c00600-0000-4000-8000-000000000001','deleted owner',now(),'2026-11-01'),
 ('90c00600-0000-4000-8000-000000000102','90c00600-0000-4000-8000-000000000002','foreign owner',NULL,'2026-11-01');
-- Privileged synthetic seed intentionally represents preexisting graph rows in a
-- deleted project; real public mutations below must not modify that project.
INSERT INTO public.tasks(id,project_id,title,content,deleted_at,updated_at) VALUES
 ('90c00600-0000-4000-8000-000000000201','90c00600-0000-4000-8000-000000000100','owner source','owner source exact evidence',NULL,'2026-11-01'),
 ('90c00600-0000-4000-8000-000000000202','90c00600-0000-4000-8000-000000000100','owner target','owner target exact evidence',NULL,'2026-11-01'),
 ('90c00600-0000-4000-8000-000000000203','90c00600-0000-4000-8000-000000000101','deleted source','deleted source evidence',NULL,'2026-11-01'),
 ('90c00600-0000-4000-8000-000000000204','90c00600-0000-4000-8000-000000000101','deleted target','deleted target evidence',NULL,'2026-11-01'),
 ('90c00600-0000-4000-8000-000000000205','90c00600-0000-4000-8000-000000000102','foreign source','foreign source evidence',NULL,'2026-11-01'),
 ('90c00600-0000-4000-8000-000000000206','90c00600-0000-4000-8000-000000000102','foreign target','foreign target evidence',NULL,'2026-11-01'),
 ('90c00600-0000-4000-8000-000000000207','90c00600-0000-4000-8000-000000000100','soft-deleted source','soft-deleted source evidence',now(),'2026-11-01');
INSERT INTO public.connections(id,project_id,source_id,target_id,title,description,updated_at) VALUES
 ('90c00600-0000-4000-8000-000000000301','90c00600-0000-4000-8000-000000000100','90c00600-0000-4000-8000-000000000201','90c00600-0000-4000-8000-000000000202','active before','active description evidence','2026-11-01'),
 ('90c00600-0000-4000-8000-000000000302','90c00600-0000-4000-8000-000000000101','90c00600-0000-4000-8000-000000000203','90c00600-0000-4000-8000-000000000204','deleted before','deleted description evidence','2026-11-01'),
 ('90c00600-0000-4000-8000-000000000303','90c00600-0000-4000-8000-000000000102','90c00600-0000-4000-8000-000000000205','90c00600-0000-4000-8000-000000000206','foreign before','foreign description evidence','2026-11-01');
CREATE FUNCTION pg_temp.active_connection_payload(connection_id uuid,operation_id uuid,new_title text) RETURNS jsonb LANGUAGE sql AS $payload$
 SELECT jsonb_build_object('operation_id',operation_id,'protocol_version',coalesce(s.min_protocol_version,1),
  'deployment_epoch',coalesce(s.deployment_epoch,0),'client_origin','active-project-connection-guard',
  'connection',to_jsonb(row_connection.*)||jsonb_build_object('title',new_title))
 FROM public.connections row_connection CROSS JOIN public.sync_protocol_state s
 WHERE row_connection.id=connection_id AND s.scope='global';
$payload$;
DO $owner_and_project_boundaries$
DECLARE p jsonb;r jsonb;replay jsonb;before_row jsonb;before_project jsonb;expected_id uuid;
BEGIN
 p:=pg_temp.active_connection_payload('90c00600-0000-4000-8000-000000000301','90c00600-0000-4000-8100-000000000001','active changed');
 SET LOCAL ROLE authenticated;
 r:=public.sync_upsert_connection(p);replay:=public.sync_upsert_connection(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('active-owner-write-and-replay',
  r->>'status'='applied' AND replay=r AND EXISTS(SELECT 1 FROM public.connections
   WHERE id='90c00600-0000-4000-8000-000000000301' AND title='active changed' AND description='active description evidence'),r::text);
 SELECT to_jsonb(row_connection.*) INTO before_row FROM public.connections row_connection WHERE id='90c00600-0000-4000-8000-000000000302';
 SELECT to_jsonb(row_project.*) INTO before_project FROM public.projects row_project WHERE id='90c00600-0000-4000-8000-000000000101';
 p:=pg_temp.active_connection_payload('90c00600-0000-4000-8000-000000000302','90c00600-0000-4000-8100-000000000002','forged deleted-project title');
 SET LOCAL ROLE authenticated;
 r:=public.sync_upsert_connection(p);replay:=public.sync_upsert_connection(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('deleted-project-existing-row-rejected',
  r->>'status'='unauthorized' AND r->>'reason'='project_not_owned' AND replay=r
  AND (SELECT to_jsonb(row_connection.*) FROM public.connections row_connection WHERE id='90c00600-0000-4000-8000-000000000302')=before_row
  AND (SELECT to_jsonb(row_project.*) FROM public.projects row_project WHERE id='90c00600-0000-4000-8000-000000000101')=before_project
  AND EXISTS(SELECT 1 FROM public.sync_operation_log WHERE operation_id='90c00600-0000-4000-8100-000000000002' AND user_id='90c00600-0000-4000-8000-000000000001' AND status='unauthorized' AND reject_reason='project_not_owned'),r::text);
 -- Reverse endpoints are independent: a missing active-project fence must reach
 -- the real INSERT rather than fail first on the active-endpoint unique index.
 p:=jsonb_set(p,'{operation_id}','"90c00600-0000-4000-8100-000000000003"');
 p:=jsonb_set(p,'{connection,id}','"90c00600-0000-4000-8000-000000000304"');
 p:=jsonb_set(p,'{connection,source_id}','"90c00600-0000-4000-8000-000000000204"');
 p:=jsonb_set(p,'{connection,target_id}','"90c00600-0000-4000-8000-000000000203"');
 SET LOCAL ROLE authenticated;r:=public.sync_upsert_connection(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('deleted-project-new-row-rejected',r->>'status'='unauthorized' AND r->>'reason'='project_not_owned'
  AND NOT EXISTS(SELECT 1 FROM public.connections WHERE id='90c00600-0000-4000-8000-000000000304'),r::text);
 p:=pg_temp.active_connection_payload('90c00600-0000-4000-8000-000000000303','90c00600-0000-4000-8100-000000000004','forged foreign title');
 SELECT to_jsonb(row_connection.*) INTO before_row FROM public.connections row_connection WHERE id='90c00600-0000-4000-8000-000000000303';
 SET LOCAL ROLE authenticated;r:=public.sync_upsert_connection(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('foreign-project-owner-rejected',r->>'status'='unauthorized'
  AND (SELECT to_jsonb(row_connection.*) FROM public.connections row_connection WHERE id='90c00600-0000-4000-8000-000000000303')=before_row,r::text);
 p:=pg_temp.active_connection_payload('90c00600-0000-4000-8000-000000000301','90c00600-0000-4000-8100-000000000005','missing project title');
 p:=jsonb_set(p,'{connection,id}','"90c00600-0000-4000-8000-000000000309"');
 p:=jsonb_set(p,'{connection,project_id}','"90c00600-0000-4000-8000-000000000199"');
 SET LOCAL ROLE authenticated;r:=public.sync_upsert_connection(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('absent-project-rejected',r->>'status'='unauthorized'
  AND NOT EXISTS(SELECT 1 FROM public.connections WHERE id='90c00600-0000-4000-8000-000000000309'),r::text);
END; $owner_and_project_boundaries$;

DO $identity_and_existing_guards$
DECLARE p jsonb;r jsonb;before_row jsonb;ok boolean;
BEGIN
 p:=pg_temp.active_connection_payload('90c00600-0000-4000-8000-000000000301','90c00600-0000-4000-8100-000000000006','anon mutation');
 BEGIN SET LOCAL ROLE anon;PERFORM public.sync_upsert_connection(p);RESET ROLE;ok:=false;
 EXCEPTION WHEN insufficient_privilege THEN RESET ROLE;ok:=true;END;
 INSERT INTO active_connection_receipts VALUES('anon-execute-denied',ok,'anon cannot execute the public mutation wrapper');
 PERFORM set_config('request.jwt.claims','{"sub":"90c00600-0000-4000-8000-000000000001","role":"service_role"}',true);
 p:=pg_temp.active_connection_payload('90c00600-0000-4000-8000-000000000301','90c00600-0000-4000-8100-000000000007','service owner changed');
 SET LOCAL ROLE service_role;r:=public.sync_upsert_connection(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('service-with-owner-subject',r->>'status'='applied'
  AND EXISTS(SELECT 1 FROM public.connections WHERE id='90c00600-0000-4000-8000-000000000301' AND title='service owner changed'),r::text);
 SELECT to_jsonb(row_connection.*) INTO before_row FROM public.connections row_connection WHERE id='90c00600-0000-4000-8000-000000000301';
 p:=pg_temp.active_connection_payload('90c00600-0000-4000-8000-000000000301','90c00600-0000-4000-8100-000000000008','service without user');
 PERFORM set_config('request.jwt.claim.sub','',true);PERFORM set_config('request.jwt.claims','{"role":"service_role"}',true);
 SET LOCAL ROLE service_role;r:=public.sync_upsert_connection(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('service-without-owner-subject',r->>'status'='unauthorized'
  AND (SELECT to_jsonb(row_connection.*) FROM public.connections row_connection WHERE id='90c00600-0000-4000-8000-000000000301')=before_row,r::text);
 PERFORM set_config('request.jwt.claim.sub','90c00600-0000-4000-8000-000000000001',true);
 PERFORM set_config('request.jwt.claims','{"sub":"90c00600-0000-4000-8000-000000000001","role":"authenticated"}',true);
 p:=pg_temp.active_connection_payload('90c00600-0000-4000-8000-000000000301','90c00600-0000-4000-8100-000000000009','stale title');
 p:=jsonb_set(p,'{connection,updated_at}','"2025-01-01T00:00:00Z"');
 SET LOCAL ROLE authenticated;r:=public.sync_upsert_connection(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('existing-stale-fence-preserved',r->>'status'='remote-newer' AND r->>'reason'='stale_connection_payload'
  AND (SELECT to_jsonb(row_connection.*) FROM public.connections row_connection WHERE id='90c00600-0000-4000-8000-000000000301')=before_row,r::text);
 p:=pg_temp.active_connection_payload('90c00600-0000-4000-8000-000000000301','90c00600-0000-4000-8100-000000000010','deleted endpoint title');
 p:=jsonb_set(p,'{connection,id}','"90c00600-0000-4000-8000-000000000305"');
 p:=jsonb_set(p,'{connection,source_id}','"90c00600-0000-4000-8000-000000000207"');
 SET LOCAL ROLE authenticated;r:=public.sync_upsert_connection(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('existing-endpoint-fence-preserved',r->>'status'='unauthorized' AND r->>'reason'='connection_endpoint_not_in_project'
  AND NOT EXISTS(SELECT 1 FROM public.connections WHERE id='90c00600-0000-4000-8000-000000000305'),r::text);
 INSERT INTO public.connection_tombstones(connection_id,project_id,source_id,target_id,deleted_by) VALUES
  ('90c00600-0000-4000-8000-000000000306','90c00600-0000-4000-8000-000000000100','90c00600-0000-4000-8000-000000000201','90c00600-0000-4000-8000-000000000202','90c00600-0000-4000-8000-000000000001');
 p:=pg_temp.active_connection_payload('90c00600-0000-4000-8000-000000000301','90c00600-0000-4000-8100-000000000011','tombstoned ID title');
 p:=jsonb_set(p,'{connection,id}','"90c00600-0000-4000-8000-000000000306"');
 SET LOCAL ROLE authenticated;r:=public.sync_upsert_connection(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('existing-permanent-tombstone-fence-preserved',r->>'status'='remote-newer' AND r->>'reason'='connection_tombstone'
  AND NOT EXISTS(SELECT 1 FROM public.connections WHERE id='90c00600-0000-4000-8000-000000000306'),r::text);
 INSERT INTO active_connection_receipts VALUES('helper-private-wrapper-public',
  NOT has_function_privilege('authenticated','public.sync_upsert_connection__unguarded_20260628(jsonb)','EXECUTE')
  AND NOT has_function_privilege('service_role','public.sync_upsert_connection__unguarded_20260628(jsonb)','EXECUTE')
  AND has_function_privilege('authenticated','public.sync_upsert_connection(jsonb)','EXECUTE'),
  'the preserved helper remains owner-only and public wrapper retains caller contract');
END; $identity_and_existing_guards$;
DO $purge_and_export_compatibility$
DECLARE p jsonb;r jsonb;task_export jsonb;restored public.tasks%ROWTYPE;
BEGIN
 SELECT to_jsonb(row_task.*) INTO task_export FROM public.tasks row_task WHERE id='90c00600-0000-4000-8000-000000000202';
 SELECT * INTO restored FROM jsonb_populate_record(NULL::public.tasks,task_export);
 INSERT INTO active_connection_receipts VALUES('original-id-content-export-restore',
  restored.id='90c00600-0000-4000-8000-000000000202' AND restored.content='owner target exact evidence',
  'unrelated authoritative task content remains serializable and restorable without ID mapping');
 SELECT jsonb_build_object('operation_id','90c00600-0000-4000-8100-000000000012','protocol_version',coalesce(s.min_protocol_version,1),
  'deployment_epoch',coalesce(s.deployment_epoch,0),'project_id','90c00600-0000-4000-8000-000000000100','delete_mode','purge',
  'task_ids',jsonb_build_array('90c00600-0000-4000-8000-000000000201'),
  'base_updated_at_map',jsonb_build_object('90c00600-0000-4000-8000-000000000201',row_task.updated_at)) INTO p
  FROM public.sync_protocol_state s CROSS JOIN public.tasks row_task
  WHERE s.scope='global' AND row_task.id='90c00600-0000-4000-8000-000000000201';
 SET LOCAL ROLE authenticated;r:=public.sync_delete_tasks(p);RESET ROLE;
 INSERT INTO active_connection_receipts VALUES('active-project-purge-path-still-works',r->>'status'='applied'
  AND NOT EXISTS(SELECT 1 FROM public.tasks WHERE id='90c00600-0000-4000-8000-000000000201')
  AND NOT EXISTS(SELECT 1 FROM public.connections WHERE id='90c00600-0000-4000-8000-000000000301')
  AND EXISTS(SELECT 1 FROM public.connection_tombstones WHERE connection_id='90c00600-0000-4000-8000-000000000301')
  AND EXISTS(SELECT 1 FROM public.task_tombstones WHERE task_id='90c00600-0000-4000-8000-000000000201')
  AND EXISTS(SELECT 1 FROM public.task_change_audit WHERE task_id='90c00600-0000-4000-8000-000000000201' AND op='DELETE' AND old_content='owner source exact evidence'),r::text);
END; $purge_and_export_compatibility$;
SELECT case_name,passed,detail FROM active_connection_receipts ORDER BY case_name;
DO $verdict$ DECLARE failures integer;BEGIN
 SELECT count(*) INTO failures FROM active_connection_receipts WHERE passed IS DISTINCT FROM true;
 IF failures>0 THEN RAISE EXCEPTION 'ACTIVE_PROJECT_CONNECTION_GUARD_FAILED: % cases (see named receipts)',failures;END IF;
 RAISE NOTICE 'ACTIVE_PROJECT_CONNECTION_GUARD_GREEN';
END; $verdict$;
ROLLBACK;
