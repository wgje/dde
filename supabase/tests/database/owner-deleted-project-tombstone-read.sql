-- Synthetic isolated Supabase sandbox only. Never run on production/auth.users.
-- Root executes before/after the fresh-only SELECT policy correction; no production DDL.
-- Direct authenticated SELECT must retain owned deleted-project connection tombstones.
-- batch_get_tombstones keeps its existing subject-owner filter even for service_role.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL TIME ZONE 'UTC';
CREATE TEMP TABLE deleted_project_tombstone_receipts (
  case_name text PRIMARY KEY, passed boolean NOT NULL, detail text NOT NULL
);
INSERT INTO auth.users(id) VALUES
 ('90c09900-0000-4000-8000-000000000001'),
 ('90c09900-0000-4000-8000-000000000002');
INSERT INTO public.projects(id,owner_id,title,deleted_at) VALUES
 ('90c09900-0000-4000-8000-000000000100','90c09900-0000-4000-8000-000000000001','synthetic owner active',NULL),
 ('90c09900-0000-4000-8000-000000000101','90c09900-0000-4000-8000-000000000001','synthetic owner deleted','2026-11-30T00:00:00Z'),
 ('90c09900-0000-4000-8000-000000000102','90c09900-0000-4000-8000-000000000002','synthetic other active',NULL),
 ('90c09900-0000-4000-8000-000000000103','90c09900-0000-4000-8000-000000000002','synthetic other deleted','2026-11-30T00:00:00Z');
INSERT INTO public.connection_tombstones(connection_id,project_id,deleted_by) VALUES
 ('90c09900-0000-4000-8000-000000000300','90c09900-0000-4000-8000-000000000100','90c09900-0000-4000-8000-000000000001'),
 ('90c09900-0000-4000-8000-000000000301','90c09900-0000-4000-8000-000000000101','90c09900-0000-4000-8000-000000000001'),
 ('90c09900-0000-4000-8000-000000000302','90c09900-0000-4000-8000-000000000102','90c09900-0000-4000-8000-000000000002'),
 ('90c09900-0000-4000-8000-000000000303','90c09900-0000-4000-8000-000000000103','90c09900-0000-4000-8000-000000000002');
INSERT INTO public.task_tombstones(task_id,project_id,deleted_by) VALUES
 ('90c09900-0000-4000-8000-000000000200','90c09900-0000-4000-8000-000000000100','90c09900-0000-4000-8000-000000000001'),
 ('90c09900-0000-4000-8000-000000000201','90c09900-0000-4000-8000-000000000101','90c09900-0000-4000-8000-000000000001'),
 ('90c09900-0000-4000-8000-000000000202','90c09900-0000-4000-8000-000000000102','90c09900-0000-4000-8000-000000000002'),
 ('90c09900-0000-4000-8000-000000000203','90c09900-0000-4000-8000-000000000103','90c09900-0000-4000-8000-000000000002');

DO $owner_subjects$
DECLARE
 actor record; actual_connections uuid[]; actual_tasks uuid[]; result jsonb;
 deleted_visible boolean; foreign_visible integer;
 requested uuid[] := ARRAY[
  '90c09900-0000-4000-8000-000000000100'::uuid,'90c09900-0000-4000-8000-000000000101'::uuid,
  '90c09900-0000-4000-8000-000000000102'::uuid,'90c09900-0000-4000-8000-000000000103'::uuid];
BEGIN
 FOR actor IN SELECT * FROM (VALUES
  ('authenticated','owner-a','90c09900-0000-4000-8000-000000000001'::uuid,
    ARRAY['90c09900-0000-4000-8000-000000000300'::uuid,'90c09900-0000-4000-8000-000000000301'::uuid],
    ARRAY['90c09900-0000-4000-8000-000000000200'::uuid,'90c09900-0000-4000-8000-000000000201'::uuid],
    '90c09900-0000-4000-8000-000000000101'::uuid,'90c09900-0000-4000-8000-000000000103'::uuid),
  ('authenticated','owner-b','90c09900-0000-4000-8000-000000000002'::uuid,
    ARRAY['90c09900-0000-4000-8000-000000000302'::uuid,'90c09900-0000-4000-8000-000000000303'::uuid],
    ARRAY['90c09900-0000-4000-8000-000000000202'::uuid,'90c09900-0000-4000-8000-000000000203'::uuid],
    '90c09900-0000-4000-8000-000000000103'::uuid,'90c09900-0000-4000-8000-000000000101'::uuid),
  ('service_role','service-sub-a','90c09900-0000-4000-8000-000000000001'::uuid,
    ARRAY['90c09900-0000-4000-8000-000000000300'::uuid,'90c09900-0000-4000-8000-000000000301'::uuid],
    ARRAY['90c09900-0000-4000-8000-000000000200'::uuid,'90c09900-0000-4000-8000-000000000201'::uuid],
    '90c09900-0000-4000-8000-000000000101'::uuid,'90c09900-0000-4000-8000-000000000103'::uuid),
  ('service_role','service-sub-b','90c09900-0000-4000-8000-000000000002'::uuid,
    ARRAY['90c09900-0000-4000-8000-000000000302'::uuid,'90c09900-0000-4000-8000-000000000303'::uuid],
    ARRAY['90c09900-0000-4000-8000-000000000202'::uuid,'90c09900-0000-4000-8000-000000000203'::uuid],
    '90c09900-0000-4000-8000-000000000103'::uuid,'90c09900-0000-4000-8000-000000000101'::uuid)
 ) AS cases(db_role,label,subject,expected_connections,expected_tasks,deleted_project,foreign_deleted_project)
 LOOP
  PERFORM set_config('request.jwt.claim.sub',actor.subject::text,true);
  PERFORM set_config('request.jwt.claim.role',actor.db_role,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',actor.subject,'role',actor.db_role)::text,true);
  IF actor.db_role = 'authenticated' THEN
   SET LOCAL ROLE authenticated;
   IF current_user <> 'authenticated' THEN RAISE EXCEPTION 'direct RLS probe used incorrect role'; END IF;
   SELECT COALESCE(array_agg(connection_id ORDER BY connection_id),ARRAY[]::uuid[])
    INTO actual_connections FROM public.connection_tombstones WHERE project_id = ANY(requested);
   SELECT EXISTS(SELECT 1 FROM public.connection_tombstones WHERE project_id=actor.deleted_project) INTO deleted_visible;
   SELECT count(*) INTO foreign_visible FROM public.connection_tombstones WHERE project_id=actor.foreign_deleted_project;
   RESET ROLE;
   INSERT INTO deleted_project_tombstone_receipts VALUES
    (actor.label||'-direct-exact-owned-set',actual_connections=actor.expected_connections,'active plus deleted owned evidence; no foreign rows'),
    (actor.label||'-direct-deleted-visible',deleted_visible,'owned soft-deleted project retains direct connection tombstone evidence'),
    (actor.label||'-direct-foreign-deleted-denied',foreign_visible=0,'foreign deleted-project evidence remains private');
  END IF;
  EXECUTE format('SET LOCAL ROLE %I',actor.db_role);
  IF current_user <> actor.db_role THEN RAISE EXCEPTION 'batch probe used incorrect role'; END IF;
  result := public.batch_get_tombstones(requested)::jsonb;
  RESET ROLE;
  SELECT COALESCE(array_agg((entry->>'connection_id')::uuid ORDER BY (entry->>'connection_id')::uuid),ARRAY[]::uuid[])
   INTO actual_connections FROM jsonb_array_elements(result->'connection_tombstones') AS entries(entry);
  SELECT COALESCE(array_agg((entry->>'task_id')::uuid ORDER BY (entry->>'task_id')::uuid),ARRAY[]::uuid[])
   INTO actual_tasks FROM jsonb_array_elements(result->'task_tombstones') AS entries(entry);
  INSERT INTO deleted_project_tombstone_receipts VALUES
   (actor.label||'-batch-subject-filter',
    actual_connections=actor.expected_connections AND actual_tasks=actor.expected_tasks,
    'batch includes owned deleted projects and excludes foreign projects, including service_role with a subject');
 END LOOP;
END; $owner_subjects$;

DO $missing_subjects$
DECLARE actor text; visible integer; denied boolean; result jsonb;
BEGIN
 PERFORM set_config('request.jwt.claim.sub','',true);
 PERFORM set_config('request.jwt.claims','{"role":"authenticated"}',true);
 SET LOCAL ROLE authenticated;
 SELECT count(*) INTO visible FROM public.connection_tombstones
  WHERE project_id IN ('90c09900-0000-4000-8000-000000000100','90c09900-0000-4000-8000-000000000101',
    '90c09900-0000-4000-8000-000000000102','90c09900-0000-4000-8000-000000000103');
 RESET ROLE;
 INSERT INTO deleted_project_tombstone_receipts VALUES
  ('authenticated-no-sub-direct-denied',visible=0,'authenticated role without subject has no owner identity');
 FOREACH actor IN ARRAY ARRAY['authenticated','service_role'] LOOP
  PERFORM set_config('request.jwt.claim.role',actor,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('role',actor)::text,true);
  denied := false;
  BEGIN
   EXECUTE format('SET LOCAL ROLE %I',actor);
   result := public.batch_get_tombstones(ARRAY['90c09900-0000-4000-8000-000000000101'::uuid])::jsonb;
   RESET ROLE;
  EXCEPTION WHEN SQLSTATE 'P0001' THEN RESET ROLE; denied := SQLERRM = 'Not authenticated';
  END;
  INSERT INTO deleted_project_tombstone_receipts VALUES
   (actor||'-no-sub-batch-denied',denied,'batch still requires auth.uid(), including service_role');
 END LOOP;
 denied := false;
 BEGIN
  SET LOCAL ROLE anon;
  PERFORM public.batch_get_tombstones(ARRAY['90c09900-0000-4000-8000-000000000101'::uuid]);
  RESET ROLE;
 EXCEPTION WHEN insufficient_privilege THEN RESET ROLE; denied := true;
 END;
 INSERT INTO deleted_project_tombstone_receipts VALUES
  ('anon-batch-execute-denied',denied,'fresh SELECT parity does not expand RPC ACL');
END; $missing_subjects$;

SELECT case_name,passed,detail FROM deleted_project_tombstone_receipts ORDER BY case_name;
DO $verdict$
DECLARE failures integer;
BEGIN
 SELECT count(*) INTO failures FROM deleted_project_tombstone_receipts WHERE passed IS DISTINCT FROM true;
 IF failures>0 THEN
  RAISE EXCEPTION 'OWNER_DELETED_PROJECT_TOMBSTONE_READ_FAILED: % scenarios (receipts above)',failures;
 END IF;
 RAISE NOTICE 'OWNER_DELETED_PROJECT_TOMBSTONE_READ_GREEN';
END; $verdict$;
ROLLBACK;
