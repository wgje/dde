-- Synthetic local Supabase-profile SQL only. Root runs with transactional:false.
-- Public seams: actual retired RPC EXECUTE and sync_operation_log SELECT/DML.
-- No function replacement, policy bypass, network or production DML.
BEGIN;
SET LOCAL statement_timeout='30s';
SET LOCAL lock_timeout='3s';
DO $local_profile$
BEGIN
 IF current_database()<>'sandbox' OR inet_server_addr() IS NOT NULL
  OR to_regprocedure('auth.uid()') IS NULL
  OR NOT EXISTS(SELECT 1 FROM pg_extension WHERE extname='supabase_vault') THEN
  RAISE EXCEPTION 'read surface ACL regression requires the root-owned local Supabase sandbox';
 END IF;
END; $local_profile$;
CREATE TEMP TABLE read_surface_acl_receipts(case_name text,actor text,passed boolean,detail jsonb);
CREATE FUNCTION pg_temp.read_surface_run(actor text,subject uuid,query text) RETURNS jsonb LANGUAGE plpgsql AS $run$
DECLARE value jsonb;state text;message text;
BEGIN
 EXECUTE format('SET LOCAL ROLE %I',actor);
 PERFORM set_config('request.jwt.claim.sub',coalesce(subject::text,''),true);
 PERFORM set_config('request.jwt.claim.role',actor,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',subject,'role',actor)::text,true);
 EXECUTE query INTO value;
 RESET ROLE;
 RETURN jsonb_build_object('ok',true,'value',value);
EXCEPTION WHEN OTHERS THEN
 GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE,message=MESSAGE_TEXT;
 RESET ROLE;
 RETURN jsonb_build_object('ok',false,'sqlState',state,'message',message);
END; $run$;
CREATE FUNCTION pg_temp.read_surface_assert(label text,actor text,subject uuid,query text,expected jsonb)
RETURNS void LANGUAGE plpgsql AS $assert$
DECLARE actual jsonb;passed boolean;
BEGIN
 actual:=pg_temp.read_surface_run(actor,subject,query);
 IF expected ? 'error' THEN passed:=actual->>'ok'='false' AND actual->>'sqlState'=expected->>'error';
 ELSE passed:=actual->>'ok'='true' AND actual->'value'=expected->'value';END IF;
 INSERT INTO read_surface_acl_receipts VALUES(label,actor,coalesce(passed,false),actual);
END; $assert$;
INSERT INTO auth.users(id) VALUES
 ('90c00800-0000-4000-8000-000000000001'),('90c00800-0000-4000-8000-000000000002');
INSERT INTO public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,result_payload,client_origin) VALUES
 ('90c00800-0000-4000-8100-000000000001','90c00800-0000-4000-8000-000000000001','task','90c00800-0000-4000-8200-000000000001','applied',
  '{"taskId":"90c00800-0000-4000-8200-000000000001","content":"original content retained","baseUpdatedAt":"2026-11-30T00:00:00Z","queueResult":"applied","lastSyncTimeEffect":"unchanged"}',
  'read-surface-acl-regression'),
 ('90c00800-0000-4000-8100-000000000002','90c00800-0000-4000-8000-000000000002','task','90c00800-0000-4000-8200-000000000002','applied',
  '{"content":"foreign audit evidence"}','read-surface-acl-regression');
DO $rpc_acl$
DECLARE query text;role_name text;subject uuid;name text;
BEGIN
 FOR name,query IN SELECT * FROM (VALUES
  ('get_all_projects_data','SELECT to_jsonb(public.get_all_projects_data(''1970-01-01''::timestamptz))'),
  ('get_dashboard_stats','SELECT to_jsonb(public.get_dashboard_stats())'),
  ('get_projects_list','SELECT to_jsonb(public.get_projects_list(1,0))'),
  ('get_user_projects_meta','SELECT to_jsonb(public.get_user_projects_meta(''1970-01-01''::timestamptz))')
 ) AS calls(name,query) LOOP
  FOR role_name,subject IN SELECT * FROM (VALUES
   ('authenticated'::text,'90c00800-0000-4000-8000-000000000001'::uuid),
   ('authenticated','90c00800-0000-4000-8000-000000000002'::uuid),
   ('anon',NULL::uuid),('service_role','90c00800-0000-4000-8000-000000000001'::uuid)
  ) AS actors(role_name,subject) LOOP
   PERFORM pg_temp.read_surface_assert('retired-execute-denied:'||name||':'||coalesce(subject::text,'no-sub'),role_name,subject,query,'{"error":"42501"}');
  END LOOP;
 END LOOP;
END; $rpc_acl$;
DO $audit_access$
DECLARE owner_id constant uuid:='90c00800-0000-4000-8000-000000000001';
 foreign_id constant uuid:='90c00800-0000-4000-8000-000000000002';
 owner_query constant text:='SELECT result_payload FROM public.sync_operation_log WHERE operation_id=''90c00800-0000-4000-8100-000000000001''';
 target_count constant text:='SELECT to_jsonb(count(*)) FROM public.sync_operation_log WHERE operation_id=''90c00800-0000-4000-8100-000000000001''';
 both_count constant text:='SELECT to_jsonb(count(*)) FROM public.sync_operation_log WHERE client_origin=''read-surface-acl-regression''';
BEGIN
 PERFORM pg_temp.read_surface_assert('owner-can-export-original-audit-evidence','authenticated',owner_id,owner_query,
  '{"value":{"taskId":"90c00800-0000-4000-8200-000000000001","content":"original content retained","baseUpdatedAt":"2026-11-30T00:00:00Z","queueResult":"applied","lastSyncTimeEffect":"unchanged"}}');
 PERFORM pg_temp.read_surface_assert('foreign-cannot-read-owner-audit','authenticated',foreign_id,target_count,'{"value":0}');
 PERFORM pg_temp.read_surface_assert('foreign-owner-can-read-own-audit','authenticated',foreign_id,both_count,'{"value":1}');
 PERFORM pg_temp.read_surface_assert('authenticated-no-sub-cannot-read-audit','authenticated',NULL,both_count,'{"value":0}');
 PERFORM pg_temp.read_surface_assert('anon-audit-select-denied','anon',NULL,target_count,'{"error":"42501"}');
 PERFORM pg_temp.read_surface_assert('service-audit-contract-preserved','service_role',NULL,both_count,'{"value":2}');
 PERFORM pg_temp.read_surface_assert('owner-audit-insert-denied','authenticated',owner_id,
  'WITH changed AS (INSERT INTO public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status) VALUES(''90c00800-0000-4000-8100-000000000003'',''90c00800-0000-4000-8000-000000000001'',''task'',''90c00800-0000-4000-8200-000000000001'',''applied'') RETURNING *) SELECT to_jsonb(count(*)) FROM changed','{"error":"42501"}');
 PERFORM pg_temp.read_surface_assert('owner-audit-update-denied','authenticated',owner_id,
  'WITH changed AS (UPDATE public.sync_operation_log SET result_payload=''{}''::jsonb WHERE operation_id=''90c00800-0000-4000-8100-000000000001'' RETURNING *) SELECT to_jsonb(count(*)) FROM changed','{"error":"42501"}');
 PERFORM pg_temp.read_surface_assert('owner-audit-delete-denied','authenticated',owner_id,
  'WITH changed AS (DELETE FROM public.sync_operation_log WHERE operation_id=''90c00800-0000-4000-8100-000000000001'' RETURNING *) SELECT to_jsonb(count(*)) FROM changed','{"error":"42501"}');
 PERFORM pg_temp.read_surface_assert('owner-audit-content-survives-denied-mutations','authenticated',owner_id,owner_query,
  '{"value":{"taskId":"90c00800-0000-4000-8200-000000000001","content":"original content retained","baseUpdatedAt":"2026-11-30T00:00:00Z","queueResult":"applied","lastSyncTimeEffect":"unchanged"}}');
END; $audit_access$;
SELECT * FROM read_surface_acl_receipts ORDER BY case_name,actor;
DO $verdict$
BEGIN
 IF (SELECT count(*) FROM read_surface_acl_receipts)<>26
  OR EXISTS(SELECT 1 FROM read_surface_acl_receipts WHERE NOT passed) THEN
  RAISE EXCEPTION 'READ_SURFACE_ACL_REGRESSION_FAILED: %',
   (SELECT jsonb_agg(to_jsonb(r.*)) FROM read_surface_acl_receipts r WHERE NOT passed);
 END IF;
END; $verdict$;
ROLLBACK;
