-- Synthetic Supabase sandbox only. Never run on production/auth.users.
-- Run before/after 20261201018000; root owns the sandbox/reset lifecycle.
-- Real seams: authenticated DELETE/INSERT/UPSERT/id UPDATE, triggers and batch RPC.
BEGIN;
SET LOCAL statement_timeout='30s';
SET LOCAL TIME ZONE 'UTC';
CREATE TEMP TABLE connection_insert_receipts(case_name text PRIMARY KEY,passed boolean,detail text);
INSERT INTO auth.users(id) VALUES('90c00500-0000-4000-8000-000000000001'),('90c00500-0000-4000-8000-000000000002');
SELECT set_config('request.jwt.claim.sub','90c00500-0000-4000-8000-000000000001',true);
SELECT set_config('request.jwt.claims','{"sub":"90c00500-0000-4000-8000-000000000001","role":"authenticated"}',true);
INSERT INTO public.projects(id,owner_id,title) VALUES
 ('90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000001','connection owner'),
 ('90c00500-0000-4000-8000-000000000101','90c00500-0000-4000-8000-000000000001','connection second project'),
 ('90c00500-0000-4000-8000-000000000102','90c00500-0000-4000-8000-000000000002','connection foreign'),
 ('90c00500-0000-4000-8000-000000000103','90c00500-0000-4000-8000-000000000001','physical cascade project');
INSERT INTO public.tasks(id,project_id,title,content) VALUES
 ('90c00500-0000-4000-8000-000000000201','90c00500-0000-4000-8000-000000000100','source','exact source body'),
 ('90c00500-0000-4000-8000-000000000202','90c00500-0000-4000-8000-000000000100','target','exact target body'),
 ('90c00500-0000-4000-8000-000000000203','90c00500-0000-4000-8000-000000000101','source two','exact second source'),
 ('90c00500-0000-4000-8000-000000000204','90c00500-0000-4000-8000-000000000101','target two','exact second target'),
 ('90c00500-0000-4000-8000-000000000205','90c00500-0000-4000-8000-000000000102','foreign source','exact foreign source'),
 ('90c00500-0000-4000-8000-000000000206','90c00500-0000-4000-8000-000000000102','foreign target','exact foreign target'),
 ('90c00500-0000-4000-8000-000000000207','90c00500-0000-4000-8000-000000000100','fresh source','fresh body'),
 ('90c00500-0000-4000-8000-000000000208','90c00500-0000-4000-8000-000000000100','fresh target','fresh target body'),
 ('90c00500-0000-4000-8000-000000000209','90c00500-0000-4000-8000-000000000100','hidden source','hidden test body'),
 ('90c00500-0000-4000-8000-000000000210','90c00500-0000-4000-8000-000000000100','hidden target','hidden target body'),
 ('90c00500-0000-4000-8000-000000000213','90c00500-0000-4000-8000-000000000103','cascade source','cascade source body'),
 ('90c00500-0000-4000-8000-000000000214','90c00500-0000-4000-8000-000000000103','cascade target','cascade target body');
INSERT INTO public.connections(id,project_id,source_id,target_id,title,deleted_at) VALUES
 ('90c00500-0000-4000-8000-000000000302','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000201','90c00500-0000-4000-8000-000000000202','soft-delete-only',now()),
 ('90c00500-0000-4000-8000-000000000303','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000201','90c00500-0000-4000-8000-000000000202','id-change source',NULL),
 ('90c00500-0000-4000-8000-000000000305','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000201','90c00500-0000-4000-8000-000000000202','permanent row evidence',now()),
 ('90c00500-0000-4000-8000-000000000306','90c00500-0000-4000-8000-000000000103','90c00500-0000-4000-8000-000000000213','90c00500-0000-4000-8000-000000000214','cascade connection evidence',NULL);
INSERT INTO public.connection_tombstones(connection_id,project_id,source_id,target_id,deleted_by) VALUES
 ('90c00500-0000-4000-8000-000000000305','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000201','90c00500-0000-4000-8000-000000000202','90c00500-0000-4000-8000-000000000001'),
 ('90c00500-0000-4000-8000-000000000399','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000201','90c00500-0000-4000-8000-000000000202','90c00500-0000-4000-8000-000000000001'),
 ('90c00500-0000-4000-8000-000000000397','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000201','90c00500-0000-4000-8000-000000000202','90c00500-0000-4000-8000-000000000001'),
 ('90c00500-0000-4000-8000-000000000398','90c00500-0000-4000-8000-000000000102','90c00500-0000-4000-8000-000000000205','90c00500-0000-4000-8000-000000000206','90c00500-0000-4000-8000-000000000002');
INSERT INTO public.task_tombstones(task_id,project_id,deleted_by) VALUES
 ('90c00500-0000-4000-8000-000000000211','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000001'),
 ('90c00500-0000-4000-8000-000000000212','90c00500-0000-4000-8000-000000000102','90c00500-0000-4000-8000-000000000002');

DO $direct_insert_seams$
DECLARE rows integer;before_tombstone jsonb;after_tombstone jsonb;before_row jsonb;actual boolean;detail text;
BEGIN
 SET LOCAL ROLE authenticated;
 INSERT INTO public.connections(id,project_id,source_id,target_id,title) VALUES
  ('90c00500-0000-4000-8000-000000000301','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000207','90c00500-0000-4000-8000-000000000208','fresh legitimate insert');
 GET DIAGNOSTICS rows=ROW_COUNT;RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('fresh-legitimate-insert',rows=1,'owner same-project fresh ID');
 SET LOCAL ROLE authenticated;
 DELETE FROM public.connections WHERE id='90c00500-0000-4000-8000-000000000301';
 SELECT to_jsonb(t) INTO before_tombstone FROM public.connection_tombstones t WHERE connection_id='90c00500-0000-4000-8000-000000000301';
 PERFORM set_config('app.allow_tombstone_writes','true',true);
 INSERT INTO public.connections(id,project_id,source_id,target_id,title) VALUES
  ('90c00500-0000-4000-8000-000000000301','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000207','90c00500-0000-4000-8000-000000000208','stale client resurrection');
 GET DIAGNOSTICS rows=ROW_COUNT;
 SELECT to_jsonb(t) INTO after_tombstone FROM public.connection_tombstones t WHERE connection_id='90c00500-0000-4000-8000-000000000301';RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('delete-then-same-id-insert',rows=0 AND before_tombstone IS NOT NULL AND before_tombstone IS NOT DISTINCT FROM after_tombstone,'expected zero rows and exact durable tombstone evidence');
 SET LOCAL ROLE authenticated;
 INSERT INTO public.connections(id,project_id,source_id,target_id) VALUES
  ('90c00500-0000-4000-8000-000000000399','90c00500-0000-4000-8000-000000000101','90c00500-0000-4000-8000-000000000203','90c00500-0000-4000-8000-000000000204');
 GET DIAGNOSTICS rows=ROW_COUNT;RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('same-id-other-owned-project',rows=0,'global UUID tombstone cannot move to a different owned project');
 SET LOCAL ROLE authenticated;
 SELECT EXISTS(SELECT 1 FROM public.connection_tombstones WHERE connection_id='90c00500-0000-4000-8000-000000000398') INTO actual;
 RESET ROLE;INSERT INTO connection_insert_receipts VALUES('foreign-tombstone-hidden-by-rls',NOT actual,'actor cannot SELECT the foreign tombstone');
 SET LOCAL ROLE authenticated;
 INSERT INTO public.connections(id,project_id,source_id,target_id) VALUES
  ('90c00500-0000-4000-8000-000000000398','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000209','90c00500-0000-4000-8000-000000000210');
 GET DIAGNOSTICS rows=ROW_COUNT;RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('foreign-hidden-tombstone-id-insert',rows=0,'SECURITY DEFINER must enforce hidden global ID tombstone');
 SELECT to_jsonb(c) INTO before_row FROM public.connections c WHERE id='90c00500-0000-4000-8000-000000000305';
 BEGIN
  SET LOCAL ROLE authenticated;
  INSERT INTO public.connections(id,project_id,source_id,target_id,title,deleted_at) VALUES
   ('90c00500-0000-4000-8000-000000000305','90c00500-0000-4000-8000-000000000100','90c00500-0000-4000-8000-000000000201','90c00500-0000-4000-8000-000000000202','forged upsert',NULL)
   ON CONFLICT(id) DO UPDATE SET title=excluded.title,deleted_at=excluded.deleted_at;
  RESET ROLE;
  actual:=(SELECT to_jsonb(c) FROM public.connections c WHERE id='90c00500-0000-4000-8000-000000000305') IS NOT DISTINCT FROM before_row;
  detail:='permanent tombstone canceled INSERT before conflict update';
 EXCEPTION WHEN OTHERS THEN RESET ROLE;actual:=false;detail:='INSERT reached conflict UPDATE instead of tombstone guard: '||SQLSTATE;
 END;
 INSERT INTO connection_insert_receipts VALUES('insert-on-conflict-tombstone',actual,detail);
 BEGIN
  SET LOCAL ROLE authenticated;
  UPDATE public.connections SET deleted_at=NULL WHERE id='90c00500-0000-4000-8000-000000000302';
  RESET ROLE;actual:=false;
 EXCEPTION WHEN raise_exception THEN RESET ROLE;actual:=true;
 END;
 INSERT INTO connection_insert_receipts VALUES('existing-soft-delete-update-guard',actual,'existing UPDATE deleted_at=NULL remains rejected');
 SET LOCAL ROLE authenticated;
 UPDATE public.connections SET title='soft evidence still editable' WHERE id='90c00500-0000-4000-8000-000000000302';
 GET DIAGNOSTICS rows=ROW_COUNT;RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('ordinary-soft-row-non-resurrection-update',rows=1 AND (SELECT deleted_at IS NOT NULL FROM public.connections WHERE id='90c00500-0000-4000-8000-000000000302'),'existing non-resurrection UPDATE semantics remain');
 SET LOCAL ROLE authenticated;
 UPDATE public.connections SET id='90c00500-0000-4000-8000-000000000397' WHERE id='90c00500-0000-4000-8000-000000000303';
 GET DIAGNOSTICS rows=ROW_COUNT;RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('id-change-to-permanent-tombstone',rows=0,'a second identity mutation seam must not recreate a permanently deleted ID');
END; $direct_insert_seams$;

DO $recorder_privilege_and_cascade$
DECLARE actual boolean; rows integer; detail text;
BEGIN
 INSERT INTO connection_insert_receipts VALUES('recorder-direct-execute-denied',
  NOT has_function_privilege('authenticated','public.record_connection_tombstone()','EXECUTE')
  AND NOT has_function_privilege('anon','public.record_connection_tombstone()','EXECUTE')
  AND NOT has_function_privilege('service_role','public.record_connection_tombstone()','EXECUTE'),
  'only attached trigger execution, no direct API EXECUTE');
 BEGIN
  SET LOCAL ROLE authenticated;
  UPDATE public.connection_tombstones SET deleted_at=now() WHERE connection_id='90c00500-0000-4000-8000-000000000301';
  RESET ROLE;actual:=false;
 EXCEPTION WHEN insufficient_privilege THEN RESET ROLE;actual:=true;
 END;
 INSERT INTO connection_insert_receipts VALUES('recorder-no-table-update-grant',actual,
  'authenticated retains no tombstone UPDATE even while trigger UPSERT succeeds');
 SET LOCAL ROLE authenticated;
 DELETE FROM public.connections WHERE id='90c00500-0000-4000-8000-000000000305';
 GET DIAGNOSTICS rows=ROW_COUNT;RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('recorder-existing-tombstone-upsert',
  rows=1 AND EXISTS(SELECT 1 FROM public.connection_tombstones
   WHERE connection_id='90c00500-0000-4000-8000-000000000305'
    AND source_id='90c00500-0000-4000-8000-000000000201'
    AND target_id='90c00500-0000-4000-8000-000000000202'
    AND deleted_by='90c00500-0000-4000-8000-000000000001'),
  'real authenticated DELETE with existing tombstone preserves endpoint and actor evidence');
 BEGIN
  -- Physical internal cascade runs after its project row is removed; the
  -- recorder must not require owner visibility or insert an invalid parent FK.
  DELETE FROM public.projects WHERE id='90c00500-0000-4000-8000-000000000103';
  actual:=NOT EXISTS(SELECT 1 FROM public.connections WHERE id='90c00500-0000-4000-8000-000000000306')
   AND NOT EXISTS(SELECT 1 FROM public.tasks WHERE project_id='90c00500-0000-4000-8000-000000000103')
   AND NOT EXISTS(SELECT 1 FROM public.connection_tombstones WHERE project_id='90c00500-0000-4000-8000-000000000103');
  detail:='internal physical cascade completed without tombstone parent-FK violation';
 EXCEPTION WHEN OTHERS THEN actual:=false;detail:=SQLSTATE||': '||SQLERRM;
 END;
 INSERT INTO connection_insert_receipts VALUES('recorder-project-cascade',actual,detail);
END; $recorder_privilege_and_cascade$;

DO $batch_seams$
DECLARE result jsonb;actual boolean;detail text;
BEGIN
 SET LOCAL ROLE authenticated;
 result:=public.batch_get_tombstones(ARRAY['90c00500-0000-4000-8000-000000000100'::uuid,'90c00500-0000-4000-8000-000000000102'::uuid])::jsonb;
 RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('batch-strict-owner',
  result::text LIKE '%90c00500-0000-4000-8000-000000000211%'
  AND result::text NOT LIKE '%90c00500-0000-4000-8000-000000000212%'
  AND result::text NOT LIKE '%90c00500-0000-4000-8000-000000000398%',
  'mixed owner/foreign IDs return only the authenticated owner tombstones');
 SET LOCAL ROLE authenticated;
 result:=public.batch_get_tombstones(NULL)::jsonb;RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('batch-null-empty-result',result='{"task_tombstones":[],"connection_tombstones":[]}'::jsonb,'NULL is empty; no broadened scan');
 SET LOCAL ROLE authenticated;
 result:=public.batch_get_tombstones(ARRAY[]::uuid[])::jsonb;RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('batch-empty-array-result',result='{"task_tombstones":[],"connection_tombstones":[]}'::jsonb,'empty array is empty');
 SET LOCAL ROLE authenticated;
 result:=public.batch_get_tombstones(array_fill('90c00500-0000-4000-8000-000000000100'::uuid,ARRAY[100]))::jsonb;RESET ROLE;
 INSERT INTO connection_insert_receipts VALUES('batch-exact-100',jsonb_array_length(result->'task_tombstones')=1,'100 repeated project IDs accepted without duplicate tombstone rows');
 BEGIN
  SET LOCAL ROLE authenticated;
  PERFORM public.batch_get_tombstones(array_fill('90c00500-0000-4000-8000-000000000100'::uuid,ARRAY[101]));
  RESET ROLE;actual:=false;detail:='101 project IDs were accepted';
 EXCEPTION WHEN invalid_parameter_value THEN RESET ROLE;actual:=true;detail:='101 IDs rejected with SQLSTATE 22023';
 END;
 INSERT INTO connection_insert_receipts VALUES('batch-101-cap',actual,detail);
 BEGIN
  SET LOCAL ROLE authenticated;
  PERFORM public.batch_get_tombstones(array_fill('90c00500-0000-4000-8000-000000000100'::uuid,ARRAY[11,10]));
  RESET ROLE;actual:=false;detail:='110 multidimensional entries accepted';
 EXCEPTION WHEN invalid_parameter_value THEN RESET ROLE;actual:=true;detail:='cardinality caps all dimensions';
 END;
 INSERT INTO connection_insert_receipts VALUES('batch-multidimensional-cap',actual,detail);
 BEGIN
  SET LOCAL ROLE anon;
  PERFORM public.batch_get_tombstones(ARRAY[]::uuid[]);RESET ROLE;actual:=false;
 EXCEPTION WHEN insufficient_privilege THEN RESET ROLE;actual:=true;
 END;
 INSERT INTO connection_insert_receipts VALUES('batch-anon-execute-denied',actual,'PUBLIC/anon do not execute owner tombstone read RPC');
 SELECT set_config('request.jwt.claim.sub','',true) INTO detail;
 SELECT set_config('request.jwt.claims','{"role":"authenticated"}',true) INTO detail;
 BEGIN
  SET LOCAL ROLE authenticated;
  PERFORM public.batch_get_tombstones(ARRAY[]::uuid[]);RESET ROLE;actual:=false;
 EXCEPTION WHEN raise_exception THEN RESET ROLE;actual:=true;
 END;
 INSERT INTO connection_insert_receipts VALUES('batch-authenticated-missing-sub-denied',actual,'role alone is not owner identity');
END; $batch_seams$;
SELECT case_name,passed,detail FROM connection_insert_receipts ORDER BY case_name;
DO $verdict$ DECLARE failures integer;BEGIN
 SELECT count(*) INTO failures FROM connection_insert_receipts WHERE passed IS DISTINCT FROM true;
 IF failures>0 THEN RAISE EXCEPTION 'CONNECTION_TOMBSTONE_INSERT_GUARD_FAILED: % scenarios (receipts above)',failures;END IF;
 RAISE NOTICE 'CONNECTION_TOMBSTONE_INSERT_GUARD_GREEN';
END; $verdict$;
ROLLBACK;
