-- Root executes transactional:false. Synthetic local metadata only; ROLLBACK.
-- Public seam: actual authenticated/foreign/anon/service table RLS and CRUD.
-- The first two cases expose the independent fresh/production counterexamples.
BEGIN;
SET LOCAL statement_timeout='45s';
SET LOCAL lock_timeout='3s';
DO $local_profile$
BEGIN
 IF current_database()<>'sandbox' OR inet_server_addr() IS NOT NULL
  OR to_regprocedure('auth.uid()') IS NULL OR NOT EXISTS(SELECT 1 FROM pg_extension WHERE extname='supabase_vault') THEN
  RAISE EXCEPTION 'synthetic regression requires the root-owned local Supabase sandbox';
 END IF;
END; $local_profile$;
CREATE TEMP TABLE bb_lifecycle_receipts(case_name text,passed boolean,detail jsonb);
CREATE FUNCTION pg_temp.bb_run(actor text,subject uuid,query text) RETURNS jsonb LANGUAGE plpgsql AS $run$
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
CREATE FUNCTION pg_temp.bb_assert(label text,actor text,subject uuid,query text,expected jsonb)
RETURNS void LANGUAGE plpgsql AS $assert$
DECLARE actual jsonb;passed boolean;
BEGIN
 actual:=pg_temp.bb_run(actor,subject,query);
 IF expected ? 'error' THEN passed:=actual->>'ok'='false' AND actual->>'sqlState'=expected->>'error';
 ELSE passed:=actual->>'ok'='true' AND actual->'value'=expected->'value';END IF;
 INSERT INTO bb_lifecycle_receipts VALUES(label,coalesce(passed,false),actual);
END; $assert$;
INSERT INTO auth.users(id) VALUES
 ('90c00900-0000-4000-8000-000000000001'),('90c00900-0000-4000-8000-000000000002');
INSERT INTO public.projects(id,owner_id,title,deleted_at) VALUES
 ('90c00900-0000-4000-8000-000000000100','90c00900-0000-4000-8000-000000000001','owner active',NULL),
 ('90c00900-0000-4000-8000-000000000101','90c00900-0000-4000-8000-000000000001','owner deleted','2026-11-30'),
 ('90c00900-0000-4000-8000-000000000102','90c00900-0000-4000-8000-000000000002','foreign active',NULL);
INSERT INTO public.black_box_entries(id,user_id,project_id,content) VALUES
 ('90c00900-0000-4000-8000-000000000201','90c00900-0000-4000-8000-000000000001','90c00900-0000-4000-8000-000000000101','original owner content in deleted project remains exportable'),
 ('90c00900-0000-4000-8000-000000000202','90c00900-0000-4000-8000-000000000002','90c00900-0000-4000-8000-000000000100','foreign owner content must not leak through project membership'),
 ('90c00900-0000-4000-8000-000000000203','90c00900-0000-4000-8000-000000000001',NULL,'unlinked original owner content'),
 ('90c00900-0000-4000-8000-000000000204','90c00900-0000-4000-8000-000000000002','90c00900-0000-4000-8000-000000000102','foreign active project original content');
CREATE TEMP TABLE bb_original_export AS SELECT to_jsonb(row_entry.*) AS payload FROM public.black_box_entries row_entry
 WHERE id='90c00900-0000-4000-8000-000000000201';
DO $cases$
DECLARE owner_id constant uuid:='90c00900-0000-4000-8000-000000000001';
 foreign_id constant uuid:='90c00900-0000-4000-8000-000000000002';
 target constant text:='''90c00900-0000-4000-8000-000000000201''';
 count_prefix constant text:='SELECT to_jsonb(count(*)) FROM public.black_box_entries WHERE id=';
 exported jsonb;restore_query text;
BEGIN
 -- RED on old fresh: project lifecycle must never hide an owned entry.
 PERFORM pg_temp.bb_assert('owner-deleted-project-entry-remains-visible','authenticated',owner_id,count_prefix||target,'{"value":1}');
 -- RED on production: owning a project must never reveal another user's entry.
 PERFORM pg_temp.bb_assert('project-owner-cannot-read-foreign-entry','authenticated',owner_id,count_prefix||'''90c00900-0000-4000-8000-000000000202''','{"value":0}');
 PERFORM pg_temp.bb_assert('foreign-user-can-read-own-entry-linked-to-other-project','authenticated',foreign_id,count_prefix||'''90c00900-0000-4000-8000-000000000202''','{"value":1}');
 PERFORM pg_temp.bb_assert('owner-unlinked-entry-visible','authenticated',owner_id,count_prefix||'''90c00900-0000-4000-8000-000000000203''','{"value":1}');
 PERFORM pg_temp.bb_assert('anon-select-denied','anon',NULL,count_prefix||target,'{"error":"42501"}');
 PERFORM pg_temp.bb_assert('service-existing-audit-scope-preserved','service_role',NULL,
  'SELECT to_jsonb(count(*)) FROM public.black_box_entries WHERE id::text LIKE ''90c00900-%''','{"value":4}');
 PERFORM pg_temp.bb_assert('owner-update-in-deleted-project','authenticated',owner_id,
  'WITH changed AS (UPDATE public.black_box_entries SET is_read=true WHERE id='||target||' RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"value":1}');
 PERFORM pg_temp.bb_assert('owner-update-preserves-original-content','authenticated',owner_id,
  'SELECT to_jsonb(content=''original owner content in deleted project remains exportable'' AND is_read) FROM public.black_box_entries WHERE id='||target,'{"value":true}');
 PERFORM pg_temp.bb_assert('foreign-update-owner-entry-has-no-effect','authenticated',foreign_id,
  'WITH changed AS (UPDATE public.black_box_entries SET is_read=false WHERE id='||target||' RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"value":0}');
 PERFORM pg_temp.bb_assert('foreign-delete-owner-entry-has-no-effect','authenticated',foreign_id,
  'WITH changed AS (DELETE FROM public.black_box_entries WHERE id='||target||' RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"value":0}');
 PERFORM pg_temp.bb_assert('owner-cannot-transfer-user-id','authenticated',owner_id,
  'WITH changed AS (UPDATE public.black_box_entries SET user_id='''||foreign_id||''' WHERE id='||target||' RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"error":"42501"}');
 PERFORM pg_temp.bb_assert('owner-insert-into-deleted-project','authenticated',owner_id,
  'WITH changed AS (INSERT INTO public.black_box_entries(id,user_id,project_id,content) VALUES(''90c00900-0000-4000-8000-000000000205'','''||owner_id||''',''90c00900-0000-4000-8000-000000000101'',''new original owner content'') RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"value":1}');
 PERFORM pg_temp.bb_assert('owner-delete-inserted-deleted-project-entry','authenticated',owner_id,
  'WITH changed AS (DELETE FROM public.black_box_entries WHERE id=''90c00900-0000-4000-8000-000000000205'' RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"value":1}');
 PERFORM pg_temp.bb_assert('foreign-cannot-insert-for-owner','authenticated',foreign_id,
  'WITH changed AS (INSERT INTO public.black_box_entries(id,user_id,content) VALUES(''90c00900-0000-4000-8000-000000000206'','''||owner_id||''',''forged owner content'') RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"error":"42501"}');
 PERFORM pg_temp.bb_assert('owner-cannot-insert-for-foreign-user','authenticated',owner_id,
  'WITH changed AS (INSERT INTO public.black_box_entries(id,user_id,content) VALUES(''90c00900-0000-4000-8000-000000000207'','''||foreign_id||''',''forged foreign content'') RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"error":"42501"}');
 PERFORM pg_temp.bb_assert('foreign-own-entry-independent-of-other-project-lifecycle','authenticated',foreign_id,
  'WITH changed AS (INSERT INTO public.black_box_entries(id,user_id,project_id,content) VALUES(''90c00900-0000-4000-8000-000000000208'','''||foreign_id||''',''90c00900-0000-4000-8000-000000000101'',''foreign-owned independent content'') RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"value":1}');
 PERFORM pg_temp.bb_assert('project-owner-cannot-read-new-foreign-entry','authenticated',owner_id,count_prefix||'''90c00900-0000-4000-8000-000000000208''','{"value":0}');
 PERFORM pg_temp.bb_assert('foreign-can-delete-own-cross-project-entry','authenticated',foreign_id,
  'WITH changed AS (DELETE FROM public.black_box_entries WHERE id=''90c00900-0000-4000-8000-000000000208'' RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"value":1}');
 PERFORM pg_temp.bb_assert('owner-delete-original-deleted-project-entry','authenticated',owner_id,
  'WITH changed AS (DELETE FROM public.black_box_entries WHERE id='||target||' RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"value":1}');
 SELECT payload INTO exported FROM bb_original_export;
 restore_query:=format('WITH changed AS (INSERT INTO public.black_box_entries SELECT * FROM jsonb_populate_record(NULL::public.black_box_entries,%L::jsonb) RETURNING id) SELECT to_jsonb(count(*)) FROM changed',exported::text);
 PERFORM pg_temp.bb_assert('owner-restore-original-id-from-export','authenticated',owner_id,restore_query,'{"value":1}');
 PERFORM pg_temp.bb_assert('restored-original-content-and-owner-exact','authenticated',owner_id,
  'SELECT to_jsonb(content=''original owner content in deleted project remains exportable'' AND user_id='''||owner_id||''' AND project_id=''90c00900-0000-4000-8000-000000000101'') FROM public.black_box_entries WHERE id='||target,'{"value":true}');
 PERFORM pg_temp.bb_assert('anon-insert-denied','anon',NULL,
  'WITH changed AS (INSERT INTO public.black_box_entries(id,user_id,content) VALUES(''90c00900-0000-4000-8000-000000000209'','''||owner_id||''',''anonymous forged content'') RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"error":"42501"}');
 PERFORM pg_temp.bb_assert('anon-update-denied','anon',NULL,
  'WITH changed AS (UPDATE public.black_box_entries SET is_read=true WHERE id='||target||' RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"error":"42501"}');
 PERFORM pg_temp.bb_assert('anon-delete-denied','anon',NULL,
  'WITH changed AS (DELETE FROM public.black_box_entries WHERE id='||target||' RETURNING id) SELECT to_jsonb(count(*)) FROM changed','{"error":"42501"}');
 PERFORM pg_temp.bb_assert('authenticated-no-sub-sees-no-entry','authenticated',NULL,count_prefix||target,'{"value":0}');
 PERFORM pg_temp.bb_assert('owner-cannot-read-foreign-project-entry','authenticated',owner_id,count_prefix||'''90c00900-0000-4000-8000-000000000204''','{"value":0}');
END; $cases$;
SELECT * FROM bb_lifecycle_receipts ORDER BY case_name;
DO $verdict$
BEGIN
 IF (SELECT count(*) FROM bb_lifecycle_receipts)<>26 OR EXISTS(SELECT 1 FROM bb_lifecycle_receipts WHERE NOT passed) THEN
  RAISE EXCEPTION 'BLACKBOX_OWNER_LIFECYCLE_FAILED: %',(SELECT jsonb_agg(to_jsonb(r.*)) FROM bb_lifecycle_receipts r WHERE NOT passed);
 END IF;
END; $verdict$;
ROLLBACK;
