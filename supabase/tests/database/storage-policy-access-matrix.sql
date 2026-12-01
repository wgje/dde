-- SYNTHETIC LOCAL METADATA ONLY. Root executes in its existing managed sandbox.
-- Run transactional:false; this file owns BEGIN/ROLLBACK. No Storage HTTP API,
-- physical blob, credentials, production DML, policy replacement or trigger bypass.
-- Actual local metadata source: storage-access-prerequisites-result.json SHA256
-- 6cf0207bbbc2d87652f1f94b7d0c684cab9de9b6185965fd1470290678b3d712.
-- That profile has 7 real object policies, buckets/objects with 5/8 columns and
-- zero noninternal Storage triggers. Production direct-delete guard is therefore
-- NOT_COVERED here; if present in a later profile, its natural refusal is retained.
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout='45s';
SET LOCAL lock_timeout='3s';
SET LOCAL TIME ZONE 'UTC';
DO $local_profile$
BEGIN
 IF current_database()<>'sandbox' OR inet_server_addr() IS NOT NULL
  OR to_regprocedure('auth.uid()') IS NULL
  OR NOT EXISTS(SELECT 1 FROM pg_extension WHERE extname='supabase_vault') THEN
  RAISE EXCEPTION 'storage policy matrix requires the root-owned real local Supabase/Vault sandbox';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='storage.objects'::regclass AND relrowsecurity)
  OR (SELECT count(*) FROM pg_policies WHERE schemaname='storage' AND tablename='objects'
   AND policyname IN ('attachment_objects_delete_requires_retirement','attachment_objects_insert_not_retired','attachment_objects_update_not_retired') AND permissive='RESTRICTIVE')<>3 THEN
  RAISE EXCEPTION 'actual attachment restrictive policies missing; do not simulate or replace them';
 END IF;
END; $local_profile$;
CREATE TEMP TABLE storage_matrix_receipts(layer text,case_name text,actor text,verdict text,detail text);
CREATE TEMP TABLE storage_matrix_platform AS
 SELECT md5(coalesce(string_agg(pg_get_triggerdef(t.oid),E'\n' ORDER BY t.oid),'')) AS trigger_digest,
  count(t.oid) AS trigger_count,
  coalesce(bool_or(p.proname='protect_delete' AND t.tgrelid='storage.objects'::regclass AND (t.tgtype&8)=8),false) AS has_delete_guard
 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
 WHERE t.tgrelid IN ('storage.objects'::regclass,'storage.buckets'::regclass) AND NOT t.tgisinternal;
CREATE TEMP TABLE storage_matrix_policy_preimage AS
 SELECT md5(jsonb_agg(to_jsonb(p.*) ORDER BY p.tablename,p.policyname)::text) AS digest
 FROM pg_policies p WHERE p.schemaname='storage';
CREATE FUNCTION pg_temp.storage_claims(subject uuid,claim_role text) RETURNS void LANGUAGE plpgsql AS $claims$
BEGIN
 PERFORM set_config('request.jwt.claim.sub',coalesce(subject::text,''),true);
 PERFORM set_config('request.jwt.claim.role',claim_role,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',subject,'role',claim_role)::text,true);
END; $claims$;
CREATE FUNCTION pg_temp.storage_run(query text,actor text,subject uuid) RETURNS jsonb LANGUAGE plpgsql AS $run$
DECLARE value jsonb;state text;message text;context text;constraint_name text;
BEGIN
 EXECUTE format('SET LOCAL ROLE %I',actor);
 PERFORM pg_temp.storage_claims(subject,actor);
 EXECUTE query INTO value;
 RESET ROLE;
 RETURN jsonb_build_object('ok',true,'value',value);
EXCEPTION WHEN OTHERS THEN
 GET STACKED DIAGNOSTICS state=RETURNED_SQLSTATE,message=MESSAGE_TEXT,context=PG_EXCEPTION_CONTEXT,constraint_name=CONSTRAINT_NAME;
 RESET ROLE;
 RETURN jsonb_build_object('ok',false,'sqlState',state,'message',message,'context',context,'constraint',constraint_name);
END; $run$;
CREATE FUNCTION pg_temp.storage_check(layer text,label text,actor text,subject uuid,query text,expected jsonb)
RETURNS jsonb LANGUAGE plpgsql AS $check$
DECLARE result jsonb;ok boolean;verdict text;
BEGIN
 result:=pg_temp.storage_run(query,actor,subject);
 -- Historical service EXECUTE is optional. With no JWT subject, an allowed
 -- helper must still return false; no other error or successful value is safe.
 IF expected ? 'deniedOrFalse' THEN
  ok:=(result->>'ok'='false' AND result->>'sqlState'='42501')
   OR (result->>'ok'='true' AND result->'value'='false'::jsonb);
 ELSIF expected ? 'error' THEN ok:=result->>'ok'='false' AND result->>'sqlState'=expected->>'error';
 ELSIF expected ? 'status' THEN ok:=result->>'ok'='true' AND result#>>'{value,status}'=expected->>'status';
 ELSIF expected ? 'rows' THEN ok:=result->>'ok'='true' AND result#>'{value,count}'=expected->'rows';
 ELSE ok:=result->>'ok'='true' AND result->'value'=expected->'value';END IF;
 verdict:=CASE WHEN ok IS TRUE THEN 'PASS' ELSE 'FAIL' END;
 -- Never disable a real platform guard to reach DELETE RLS. Its rejection is a
 -- separate observed boundary; it cannot certify that the row policy executed.
 IF layer='metadata-delete' AND result->>'ok'='false'
  AND EXISTS(SELECT 1 FROM storage_matrix_platform WHERE has_delete_guard)
  AND position('protect_delete' IN coalesce(result->>'context',''))>0 THEN
  verdict:='PLATFORM_BLOCKED';
 END IF;
 INSERT INTO storage_matrix_receipts VALUES(layer,label,actor,verdict,result::text);
 RETURN result;
END; $check$;
CREATE FUNCTION pg_temp.storage_query_path(bucket text,path text) RETURNS text LANGUAGE sql AS $path$
 SELECT quote_literal(bucket)||','||quote_literal(path);
$path$;
CREATE FUNCTION pg_temp.storage_objects_count(bucket text,path text) RETURNS text LANGUAGE sql AS $count$
 SELECT 'SELECT jsonb_build_object(''count'',count(*)) FROM storage.objects WHERE bucket_id='||quote_literal(bucket)||' AND name='||quote_literal(path);
$count$;
CREATE FUNCTION pg_temp.storage_insert_sql(id uuid,bucket text,path text,owner_id uuid) RETURNS text LANGUAGE sql AS $insert$
 SELECT 'WITH changed AS (INSERT INTO storage.objects(id,bucket_id,name,owner,metadata) VALUES ('||quote_literal(id)||','||quote_literal(bucket)||','||quote_literal(path)||','||quote_literal(owner_id)||',''{"synthetic":true}''::jsonb) RETURNING id) SELECT jsonb_build_object(''count'',count(*)) FROM changed';
$insert$;
CREATE FUNCTION pg_temp.storage_update_sql(id uuid,new_name text DEFAULT NULL) RETURNS text LANGUAGE sql AS $update$
 SELECT 'WITH changed AS (UPDATE storage.objects SET '||CASE WHEN new_name IS NULL THEN 'metadata=''{"synthetic":"updated"}''::jsonb' ELSE 'name='||quote_literal(new_name) END||' WHERE id='||quote_literal(id)||' RETURNING id) SELECT jsonb_build_object(''count'',count(*)) FROM changed';
$update$;
CREATE FUNCTION pg_temp.storage_delete_sql(id uuid) RETURNS text LANGUAGE sql AS $delete$
 SELECT 'WITH changed AS (DELETE FROM storage.objects WHERE id='||quote_literal(id)||' RETURNING id) SELECT jsonb_build_object(''count'',count(*)) FROM changed';
$delete$;

INSERT INTO auth.users(id) VALUES('90c00700-0000-4000-8000-000000000001'),('90c00700-0000-4000-8000-000000000002');
SELECT pg_temp.storage_claims('90c00700-0000-4000-8000-000000000001','authenticated');
INSERT INTO public.projects(id,owner_id,title) VALUES
 ('90c00700-0000-4000-8000-000000000100','90c00700-0000-4000-8000-000000000001','synthetic storage owner'),
 ('90c00700-0000-4000-8000-000000000101','90c00700-0000-4000-8000-000000000002','synthetic storage foreign');
INSERT INTO public.tasks(id,project_id,title,content,attachments) VALUES
 ('90c00700-0000-4000-8000-000000000201','90c00700-0000-4000-8000-000000000100','storage owner task','owner exact content',
  '[{"id":"90c00700-0000-4000-8000-000000000301","name":"live.png"}]'),
 ('90c00700-0000-4000-8000-000000000202','90c00700-0000-4000-8000-000000000101','storage foreign task','foreign exact content',
  '[{"id":"90c00700-0000-4000-8000-000000000305","name":"foreign.png"}]');
-- Minimal columns come from the actual pinned local schema, not production
-- owner_id/generated-path assumptions. Existing buckets are never overwritten.
INSERT INTO storage.buckets(id,name,owner) VALUES('attachments','attachments','90c00700-0000-4000-8000-000000000001'),
 ('storage-matrix-other','storage-matrix-other','90c00700-0000-4000-8000-000000000001') ON CONFLICT(id) DO NOTHING;
CREATE TEMP TABLE storage_matrix_paths AS SELECT
 '90c00700-0000-4000-8000-000000000001'::uuid AS owner_id,
 '90c00700-0000-4000-8000-000000000002'::uuid AS foreign_id,
 '90c00700-0000-4000-8000-000000000001/90c00700-0000-4000-8000-000000000100/90c00700-0000-4000-8000-000000000201/'::text AS owner_prefix,
 '90c00700-0000-4000-8000-000000000002/90c00700-0000-4000-8000-000000000101/90c00700-0000-4000-8000-000000000202/'::text AS foreign_prefix;
INSERT INTO storage.objects(id,bucket_id,name,owner,metadata)
 SELECT '90c00700-0000-4000-8000-000000000401'::uuid,'attachments',owner_prefix||'90c00700-0000-4000-8000-000000000301.png',owner_id,'{"synthetic":true}'::jsonb FROM storage_matrix_paths UNION ALL
 SELECT '90c00700-0000-4000-8000-000000000402'::uuid,'attachments',owner_prefix||'90c00700-0000-4000-8000-000000000302.png',owner_id,'{"synthetic":true}'::jsonb FROM storage_matrix_paths UNION ALL
 SELECT '90c00700-0000-4000-8000-000000000405'::uuid,'attachments',foreign_prefix||'90c00700-0000-4000-8000-000000000305.png',foreign_id,'{"synthetic":true}'::jsonb FROM storage_matrix_paths UNION ALL
 SELECT '90c00700-0000-4000-8000-000000000410'::uuid,'storage-matrix-other',owner_prefix||'90c00700-0000-4000-8000-000000000310.png',owner_id,'{"synthetic":true}'::jsonb FROM storage_matrix_paths;

DO $helper_and_metadata_before_retirement$
DECLARE x record;live text;draft text;foreign_path text;fresh text;other_path text;r jsonb;
BEGIN
 SELECT * INTO STRICT x FROM storage_matrix_paths;
 live:=x.owner_prefix||'90c00700-0000-4000-8000-000000000301.png';
 draft:=x.owner_prefix||'90c00700-0000-4000-8000-000000000302.png';
 fresh:=x.owner_prefix||'90c00700-0000-4000-8000-000000000304.png';
 foreign_path:=x.foreign_prefix||'90c00700-0000-4000-8000-000000000305.png';
 other_path:=x.owner_prefix||'90c00700-0000-4000-8000-000000000310.png';
 PERFORM pg_temp.storage_check('helper','owner-upload-live','authenticated',x.owner_id,
  'SELECT to_jsonb(public.attachment_object_upload_allowed('||pg_temp.storage_query_path('attachments',live)||'))','{"value":true}');
 PERFORM pg_temp.storage_check('helper','owner-delete-unretired','authenticated',x.owner_id,
  'SELECT to_jsonb(public.attachment_object_delete_allowed('||pg_temp.storage_query_path('attachments',draft)||'))','{"value":false}');
 PERFORM pg_temp.storage_check('helper','foreign-upload-owner-path','authenticated',x.foreign_id,
  'SELECT to_jsonb(public.attachment_object_upload_allowed('||pg_temp.storage_query_path('attachments',live)||'))','{"value":false}');
 PERFORM pg_temp.storage_check('helper','foreign-delete-owner-path','authenticated',x.foreign_id,
  'SELECT to_jsonb(public.attachment_object_delete_allowed('||pg_temp.storage_query_path('attachments',draft)||'))','{"value":false}');
 PERFORM pg_temp.storage_check('helper','other-bucket-upload-neutral','authenticated',x.owner_id,
  'SELECT to_jsonb(public.attachment_object_upload_allowed('||pg_temp.storage_query_path('storage-matrix-other',other_path)||'))','{"value":true}');
 PERFORM pg_temp.storage_check('helper','other-bucket-delete-neutral','authenticated',x.owner_id,
  'SELECT to_jsonb(public.attachment_object_delete_allowed('||pg_temp.storage_query_path('storage-matrix-other',other_path)||'))','{"value":true}');
 PERFORM pg_temp.storage_check('helper','anon-upload-helper-execute-denied','anon',NULL,
  'SELECT to_jsonb(public.attachment_object_upload_allowed('||pg_temp.storage_query_path('attachments',live)||'))','{"error":"42501"}');
 PERFORM pg_temp.storage_check('helper','anon-delete-helper-execute-denied','anon',NULL,
  'SELECT to_jsonb(public.attachment_object_delete_allowed('||pg_temp.storage_query_path('attachments',draft)||'))','{"error":"42501"}');
 PERFORM pg_temp.storage_check('helper','service-upload-helper-no-sub-fails-closed','service_role',NULL,
  'SELECT to_jsonb(public.attachment_object_upload_allowed('||pg_temp.storage_query_path('attachments',live)||'))','{"deniedOrFalse":true}');
 PERFORM pg_temp.storage_check('helper','service-delete-helper-no-sub-fails-closed','service_role',NULL,
  'SELECT to_jsonb(public.attachment_object_delete_allowed('||pg_temp.storage_query_path('attachments',draft)||'))','{"deniedOrFalse":true}');
 PERFORM pg_temp.storage_check('metadata-select','owner-can-see-own','authenticated',x.owner_id,
  pg_temp.storage_objects_count('attachments',live),'{"rows":1}');
 PERFORM pg_temp.storage_check('metadata-select','foreign-cannot-see-owner','authenticated',x.foreign_id,
  pg_temp.storage_objects_count('attachments',live),'{"rows":0}');
 PERFORM pg_temp.storage_check('metadata-select','owner-cannot-see-foreign','authenticated',x.owner_id,
  pg_temp.storage_objects_count('attachments',foreign_path),'{"rows":0}');
 PERFORM pg_temp.storage_check('metadata-select','anon-has-no-object-policy','anon',NULL,
  pg_temp.storage_objects_count('attachments',live),'{"rows":0}');
 PERFORM pg_temp.storage_check('metadata-select','service-is-privileged-bypass','service_role',NULL,
  pg_temp.storage_objects_count('attachments',foreign_path),'{"rows":1}');
 PERFORM pg_temp.storage_check('metadata-select','nonattachment-bucket-not-granted-by-neutral-helper','authenticated',x.owner_id,
  pg_temp.storage_objects_count('storage-matrix-other',other_path),'{"rows":0}');
 PERFORM pg_temp.storage_check('metadata-insert','owner-fresh-path','authenticated',x.owner_id,
  pg_temp.storage_insert_sql('90c00700-0000-4000-8000-000000000404','attachments',fresh,x.owner_id),'{"rows":1}');
 PERFORM pg_temp.storage_check('metadata-insert','foreign-cannot-insert-owner-prefix','authenticated',x.foreign_id,
  pg_temp.storage_insert_sql('90c00700-0000-4000-8000-000000000406','attachments',x.owner_prefix||'90c00700-0000-4000-8000-000000000306.png',x.foreign_id),'{"error":"42501"}');
 PERFORM pg_temp.storage_check('metadata-insert','anon-cannot-insert','anon',NULL,
  pg_temp.storage_insert_sql('90c00700-0000-4000-8000-000000000407','attachments',x.owner_prefix||'90c00700-0000-4000-8000-000000000307.png',x.owner_id),'{"error":"42501"}');
 PERFORM pg_temp.storage_check('metadata-insert','bucket-permissive-boundary','authenticated',x.owner_id,
  pg_temp.storage_insert_sql('90c00700-0000-4000-8000-000000000408','storage-matrix-other',x.owner_prefix||'90c00700-0000-4000-8000-000000000308.png',x.owner_id),'{"error":"42501"}');
 PERFORM pg_temp.storage_check('metadata-update','owner-unretired-update','authenticated',x.owner_id,
  pg_temp.storage_update_sql('90c00700-0000-4000-8000-000000000404'),'{"rows":1}');
 PERFORM pg_temp.storage_check('metadata-update','foreign-update-returns-no-row','authenticated',x.foreign_id,
  pg_temp.storage_update_sql('90c00700-0000-4000-8000-000000000404'),'{"rows":0}');
 PERFORM pg_temp.storage_check('metadata-update','anon-update-returns-no-row','anon',NULL,
  pg_temp.storage_update_sql('90c00700-0000-4000-8000-000000000404'),'{"rows":0}');
 PERFORM pg_temp.storage_check('metadata-delete','owner-unretired-delete-requires-proof','authenticated',x.owner_id,
  pg_temp.storage_delete_sql('90c00700-0000-4000-8000-000000000402'),'{"rows":0}');
END; $helper_and_metadata_before_retirement$;

CREATE FUNCTION pg_temp.storage_retire_sql(owner_id uuid,objects jsonb,reason text DEFAULT 'local-storage-policy-matrix') RETURNS text LANGUAGE sql AS $retire$
 SELECT 'SELECT public.retire_attachment_objects('||quote_literal(owner_id)||'::uuid,'||quote_literal(objects::text)||'::jsonb,'||quote_literal(reason)||')';
$retire$;
DO $real_retirement_rpc$
DECLARE x record;live text;draft text;absent_path text;service_path text;wrong_project_path text;
 request jsonb;r jsonb;first_row jsonb;replayed_row jsonb;
BEGIN
 SELECT * INTO STRICT x FROM storage_matrix_paths;
 live:=x.owner_prefix||'90c00700-0000-4000-8000-000000000301.png';
 draft:=x.owner_prefix||'90c00700-0000-4000-8000-000000000302.png';
 absent_path:=x.owner_prefix||'90c00700-0000-4000-8000-000000000303.png';
 service_path:=x.foreign_prefix||'90c00700-0000-4000-8000-000000000306.png';
 wrong_project_path:=x.owner_id::text||'/90c00700-0000-4000-8000-000000000101/90c00700-0000-4000-8000-000000000202/90c00700-0000-4000-8000-000000000306.png';
 request:=jsonb_build_array(jsonb_build_object('object_path',live,'operation_id','90c00700-0000-4000-8100-000000000001'));
 PERFORM pg_temp.storage_check('retire-rpc','live-reference-refuses-retirement','authenticated',x.owner_id,
  pg_temp.storage_retire_sql(x.owner_id,request),'{"status":"referenced"}');
 INSERT INTO storage_matrix_receipts VALUES('durable-proof','live-path-not-retired','postgres','PASS',
  CASE WHEN NOT EXISTS(SELECT 1 FROM public.attachment_object_retirements WHERE bucket='attachments' AND object_path=live)
   THEN 'no durable retirement row written for an authoritative live attachment' ELSE 'FAIL: referenced path acquired retirement row' END);
 UPDATE storage_matrix_receipts SET verdict='FAIL' WHERE case_name='live-path-not-retired' AND detail LIKE 'FAIL:%';
 request:=jsonb_build_array(
  jsonb_build_object('object_path',absent_path,'operation_id','90c00700-0000-4000-8100-000000000002'),
  jsonb_build_object('object_path',live,'operation_id','90c00700-0000-4000-8100-000000000003'));
 PERFORM pg_temp.storage_check('retire-rpc','mixed-batch-referenced-is-atomic','authenticated',x.owner_id,
  pg_temp.storage_retire_sql(x.owner_id,request),'{"status":"referenced"}');
 INSERT INTO storage_matrix_receipts VALUES('durable-proof','mixed-batch-no-partial-proof','postgres',
  CASE WHEN NOT EXISTS(SELECT 1 FROM public.attachment_object_retirements WHERE object_path=absent_path) THEN 'PASS' ELSE 'FAIL' END,
  'an unreferenced first element must not be retired when another element remains referenced');
 request:=jsonb_build_array(jsonb_build_object('object_path',draft,'operation_id','90c00700-0000-4000-8100-000000000004'));
 PERFORM pg_temp.storage_check('retire-rpc','foreign-cannot-claim-owner','authenticated',x.foreign_id,
  pg_temp.storage_retire_sql(x.owner_id,request),'{"status":"unauthorized"}');
 PERFORM pg_temp.storage_check('retire-rpc','anon-wrapper-execute-denied','anon',NULL,
  pg_temp.storage_retire_sql(x.owner_id,request),'{"error":"42501"}');
 PERFORM pg_temp.storage_check('retire-rpc','actual-project-owner-mismatch','authenticated',x.owner_id,
  pg_temp.storage_retire_sql(x.owner_id,jsonb_build_array(jsonb_build_object('object_path',wrong_project_path,'operation_id','90c00700-0000-4000-8100-000000000005'))),'{"status":"unauthorized"}');
 PERFORM pg_temp.storage_check('retire-rpc','malformed-path-rejected','authenticated',x.owner_id,
  pg_temp.storage_retire_sql(x.owner_id,'[{"object_path":"not/a/canonical/path.png","operation_id":"90c00700-0000-4000-8100-000000000006"}]'),'{"error":"22023"}');
 PERFORM pg_temp.storage_check('retire-rpc','empty-object-list-rejected','authenticated',x.owner_id,
  pg_temp.storage_retire_sql(x.owner_id,'[]'),'{"error":"22023"}');
 PERFORM pg_temp.storage_check('retire-rpc','internal-helper-not-exposed-to-owner','authenticated',x.owner_id,
  'SELECT public.retire_attachment_objects_internal('||quote_literal(x.owner_id)||'::uuid,'||quote_literal(request::text)||'::jsonb,''local-storage-policy-matrix'')','{"error":"42501"}');
 PERFORM pg_temp.storage_check('retire-rpc','internal-helper-not-exposed-to-service','service_role',NULL,
  'SELECT public.retire_attachment_objects_internal('||quote_literal(x.owner_id)||'::uuid,'||quote_literal(request::text)||'::jsonb,''local-storage-policy-matrix'')','{"error":"42501"}');
 r:=pg_temp.storage_check('retire-rpc','owner-unreferenced-path-retires','authenticated',x.owner_id,
  pg_temp.storage_retire_sql(x.owner_id,request),'{"status":"retired"}');
 SELECT to_jsonb(proof.*) INTO first_row FROM public.attachment_object_retirements proof WHERE bucket='attachments' AND object_path=draft;
 INSERT INTO storage_matrix_receipts VALUES('durable-proof','owner-exact-path-operation-bound','postgres',
  CASE WHEN first_row->>'owner_id'=x.owner_id::text
   AND first_row->>'project_id'='90c00700-0000-4000-8000-000000000100'
   AND first_row->>'task_id'='90c00700-0000-4000-8000-000000000201'
   AND first_row->>'operation_id'='90c00700-0000-4000-8100-000000000004'
   AND r#>>'{value,objects,0,path}'=draft
   AND r#>>'{value,objects,0,operationId}'='90c00700-0000-4000-8100-000000000004' THEN 'PASS' ELSE 'FAIL' END,
  'durable row and public receipt bind original owner/project/task/path/operation');
 request:=jsonb_set(request,'{0,operation_id}','"90c00700-0000-4000-8100-000000000007"');
 r:=pg_temp.storage_check('retire-rpc','repeat-returns-persisted-identity','authenticated',x.owner_id,
  pg_temp.storage_retire_sql(x.owner_id,request),'{"status":"retired"}');
 SELECT to_jsonb(proof.*) INTO replayed_row FROM public.attachment_object_retirements proof WHERE bucket='attachments' AND object_path=draft;
 INSERT INTO storage_matrix_receipts VALUES('durable-proof','replay-never-relabels-proof','postgres',
  CASE WHEN replayed_row IS NOT DISTINCT FROM first_row
   AND r#>>'{value,objects,0,status}'='already-retired'
   AND r#>>'{value,objects,0,operationId}'='90c00700-0000-4000-8100-000000000004' THEN 'PASS' ELSE 'FAIL' END,
  'changed caller operation ID cannot replace the durable retirement identity');
 PERFORM pg_temp.storage_check('retire-rpc','retire-absent-metadata-path','authenticated',x.owner_id,
  pg_temp.storage_retire_sql(x.owner_id,jsonb_build_array(jsonb_build_object('object_path',absent_path,'operation_id','90c00700-0000-4000-8100-000000000008'))),'{"status":"retired"}');
 PERFORM pg_temp.storage_check('retire-rpc','trusted-service-can-retire-owner-scoped-path','service_role',NULL,
  pg_temp.storage_retire_sql(x.foreign_id,jsonb_build_array(jsonb_build_object('object_path',service_path,'operation_id','90c00700-0000-4000-8100-000000000009'))),'{"status":"retired"}');
 PERFORM pg_temp.storage_check('durable-proof','owner-cannot-update-retirement-table','authenticated',x.owner_id,
  'WITH changed AS(UPDATE public.attachment_object_retirements SET reason=''forged'' WHERE object_path='||quote_literal(draft)||' RETURNING object_path) SELECT jsonb_build_object(''count'',count(*)) FROM changed','{"error":"42501"}');
END; $real_retirement_rpc$;

DO $retired_path_rls_and_task_boundary$
DECLARE x record;draft text;absent_path text;fresh text;other_path text;r jsonb;before_task jsonb;restored public.tasks%ROWTYPE;
BEGIN
 SELECT * INTO STRICT x FROM storage_matrix_paths;
 draft:=x.owner_prefix||'90c00700-0000-4000-8000-000000000302.png';
 absent_path:=x.owner_prefix||'90c00700-0000-4000-8000-000000000303.png';
 fresh:=x.owner_prefix||'90c00700-0000-4000-8000-000000000304.png';
 other_path:=x.owner_prefix||'90c00700-0000-4000-8000-000000000310.png';
 PERFORM pg_temp.storage_check('helper','retired-owner-upload-fails-closed','authenticated',x.owner_id,
  'SELECT to_jsonb(public.attachment_object_upload_allowed('||pg_temp.storage_query_path('attachments',draft)||'))','{"value":false}');
 PERFORM pg_temp.storage_check('helper','retired-owner-delete-proof-allowed','authenticated',x.owner_id,
  'SELECT to_jsonb(public.attachment_object_delete_allowed('||pg_temp.storage_query_path('attachments',draft)||'))','{"value":true}');
 PERFORM pg_temp.storage_check('helper','retired-foreign-delete-cannot-use-owner-proof','authenticated',x.foreign_id,
  'SELECT to_jsonb(public.attachment_object_delete_allowed('||pg_temp.storage_query_path('attachments',draft)||'))','{"value":false}');
 PERFORM pg_temp.storage_check('metadata-select','retirement-keeps-owner-readability','authenticated',x.owner_id,
  pg_temp.storage_objects_count('attachments',draft),'{"rows":1}');
 PERFORM pg_temp.storage_check('metadata-insert','retired-absent-path-cannot-reupload','authenticated',x.owner_id,
  pg_temp.storage_insert_sql('90c00700-0000-4000-8000-000000000403','attachments',absent_path,x.owner_id),'{"error":"42501"}');
 PERFORM pg_temp.storage_check('metadata-update','retired-current-row-update-filtered','authenticated',x.owner_id,
  pg_temp.storage_update_sql('90c00700-0000-4000-8000-000000000402'),'{"rows":0}');
 PERFORM pg_temp.storage_check('metadata-update','fresh-row-cannot-rename-to-retired-path','authenticated',x.owner_id,
  pg_temp.storage_update_sql('90c00700-0000-4000-8000-000000000404',absent_path),'{"error":"42501"}');
 PERFORM pg_temp.storage_check('metadata-update','fresh-row-cannot-rename-to-foreign-prefix','authenticated',x.owner_id,
  pg_temp.storage_update_sql('90c00700-0000-4000-8000-000000000404',x.foreign_prefix||'90c00700-0000-4000-8000-000000000308.png'),'{"error":"42501"}');
 PERFORM pg_temp.storage_check('metadata-update','other-bucket-owner-prefix-still-filtered','authenticated',x.owner_id,
  pg_temp.storage_update_sql('90c00700-0000-4000-8000-000000000410'),'{"rows":0}');
 PERFORM pg_temp.storage_check('metadata-update','trusted-service-bypasses-object-policy','service_role',NULL,
  pg_temp.storage_update_sql('90c00700-0000-4000-8000-000000000410'),'{"rows":1}');
 PERFORM pg_temp.storage_check('metadata-delete','foreign-cannot-delete-retired-owner-row','authenticated',x.foreign_id,
  pg_temp.storage_delete_sql('90c00700-0000-4000-8000-000000000402'),'{"rows":0}');
 PERFORM pg_temp.storage_check('metadata-delete','anon-cannot-delete-retired-owner-row','anon',NULL,
  pg_temp.storage_delete_sql('90c00700-0000-4000-8000-000000000402'),'{"rows":0}');
 PERFORM pg_temp.storage_check('metadata-delete','wrong-bucket-neutral-helper-does-not-grant-delete','authenticated',x.owner_id,
  pg_temp.storage_delete_sql('90c00700-0000-4000-8000-000000000410'),'{"rows":0}');
 r:=pg_temp.storage_check('metadata-delete','owner-retired-row-policy-or-platform-boundary','authenticated',x.owner_id,
  pg_temp.storage_delete_sql('90c00700-0000-4000-8000-000000000402'),'{"rows":1}');
 IF r->>'ok'='true' THEN
  INSERT INTO storage_matrix_receipts VALUES('durable-proof','metadata-delete-keeps-retirement','postgres',
   CASE WHEN NOT EXISTS(SELECT 1 FROM storage.objects WHERE id='90c00700-0000-4000-8000-000000000402')
    AND EXISTS(SELECT 1 FROM public.attachment_object_retirements WHERE bucket='attachments' AND object_path=draft
     AND operation_id='90c00700-0000-4000-8100-000000000004') THEN 'PASS' ELSE 'FAIL' END,
   'SQL metadata removal did not erase permanent retirement; no physical blob exists or was deleted');
 END IF;
 SELECT to_jsonb(row_task.*) INTO before_task FROM public.tasks row_task WHERE id='90c00700-0000-4000-8000-000000000201';
 r:=pg_temp.storage_check('task-metadata','retired-path-cannot-reenter-authoritative-attachments','authenticated',x.owner_id,
  'WITH changed AS(UPDATE public.tasks SET attachments=attachments||''[{"id":"90c00700-0000-4000-8000-000000000303","name":"retired.png"}]''::jsonb WHERE id=''90c00700-0000-4000-8000-000000000201'' RETURNING id) SELECT jsonb_build_object(''count'',count(*)) FROM changed',
  '{"error":"23514"}');
 INSERT INTO storage_matrix_receipts VALUES('task-metadata','exact-retired-path-constraint-and-preimage','postgres',
  CASE WHEN r->>'constraint'='attachment_object_path_retired'
   AND (SELECT to_jsonb(row_task.*) FROM public.tasks row_task WHERE id='90c00700-0000-4000-8000-000000000201')=before_task THEN 'PASS' ELSE 'FAIL' END,
  'the actual retired-path trigger rejected the statement and preserved content/attachments/timestamp by original ID');
 SELECT * INTO restored FROM jsonb_populate_record(NULL::public.tasks,before_task);
 INSERT INTO storage_matrix_receipts VALUES('data-safety','original-task-export-remains-restorable','postgres',
  CASE WHEN restored.id='90c00700-0000-4000-8000-000000000201'
   AND restored.content='owner exact content'
   AND restored.attachments='[{"id":"90c00700-0000-4000-8000-000000000301","name":"live.png"}]'::jsonb THEN 'PASS' ELSE 'FAIL' END,
  'synthetic SQL metadata tests retain complete domain JSON and original IDs');
END; $retired_path_rls_and_task_boundary$;

DO $unchanged_platform_contract$
DECLARE now_trigger_digest text;now_policy_digest text;guards boolean;trigger_count bigint;
BEGIN
 SELECT md5(coalesce(string_agg(pg_get_triggerdef(t.oid),E'\n' ORDER BY t.oid),'')) INTO now_trigger_digest
  FROM pg_trigger t WHERE t.tgrelid IN ('storage.objects'::regclass,'storage.buckets'::regclass) AND NOT t.tgisinternal;
 SELECT md5(jsonb_agg(to_jsonb(p.*) ORDER BY p.tablename,p.policyname)::text) INTO now_policy_digest
  FROM pg_policies p WHERE p.schemaname='storage';
 INSERT INTO storage_matrix_receipts VALUES('platform','actual-policy-and-trigger-definitions-unchanged','postgres',
  CASE WHEN now_trigger_digest=(SELECT trigger_digest FROM storage_matrix_platform)
   AND now_policy_digest=(SELECT digest FROM storage_matrix_policy_preimage) THEN 'PASS' ELSE 'FAIL' END,
  'no platform trigger/policy disabled, replaced, simulated or bypassed');
 SELECT p.has_delete_guard,p.trigger_count INTO guards,trigger_count FROM storage_matrix_platform p;
 INSERT INTO storage_matrix_receipts VALUES('platform','direct-delete-platform-guard-coverage','postgres',
  CASE WHEN guards THEN 'PLATFORM_PRESENT' ELSE 'NOT_COVERED' END,
  format('actual local noninternal Storage trigger count=%s; direct-delete guard present=%s; no production equivalence claim',trigger_count,guards));
END; $unchanged_platform_contract$;
INSERT INTO storage_matrix_receipts VALUES
 ('remaining','physical-blob-storage-api-delete','all','NOT_COVERED','no HTTP Storage API, uploaded blob, network or physical deletion was exercised'),
 ('remaining','production-storage-platform-trigger-parity','all','NOT_COVERED','local pinned Storage profile metadata differs from modern deployed platform; source metadata/RLS proof stays local'),
 ('remaining','storage-request-token-runtime','all','NOT_COVERED','SQL SET LOCAL ROLE plus synthetic verified-claim fixtures do not verify real gateway/JWT/Storage service routing'),
 ('remaining','concurrent-retirement-and-upload','all','COMPANION_REQUIRED','this matrix is sequential READ COMMITTED; task-bound concurrency receipts are separate');
SELECT layer,case_name,actor,verdict,detail FROM storage_matrix_receipts ORDER BY layer,case_name,actor;
SELECT layer,verdict,count(*) AS cases FROM storage_matrix_receipts GROUP BY layer,verdict ORDER BY layer,verdict;
DO $verdict$
DECLARE failures integer;
BEGIN
 SELECT count(*) INTO failures FROM storage_matrix_receipts WHERE verdict='FAIL';
 IF failures>0 THEN RAISE EXCEPTION 'STORAGE_POLICY_ACCESS_MATRIX_FAILED: % named cases',failures;END IF;
 RAISE NOTICE 'STORAGE_POLICY_ACCESS_MATRIX_GREEN: local named metadata/helper/RPC cases only; platform/API/blob NOT_COVERED stays open';
END; $verdict$;
ROLLBACK;
