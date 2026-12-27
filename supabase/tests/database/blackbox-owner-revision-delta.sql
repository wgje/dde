-- Synthetic auth, legacy restore, pagination and deletion regression.
BEGIN;
DO $guard$
BEGIN
  IF current_database() <> 'sandbox' OR inet_server_addr() IS NOT NULL THEN
    RAISE EXCEPTION 'managed local sandbox required';
  END IF;
END;
$guard$;

DO $verify_private_feed$
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_class
      WHERE oid IN ('public.black_box_sync_heads'::regclass, 'public.black_box_sync_changes'::regclass)
        AND relrowsecurity AND relforcerowsecurity) <> 2 THEN
    RAISE EXCEPTION 'internal Black Box feed tables must force RLS';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc
      WHERE oid IN ('public.capture_black_box_sync_changes()'::regprocedure,
                     'public.get_black_box_sync_delta(bigint,bigint,integer)'::regprocedure)
        AND (NOT prosecdef OR pg_get_userbyid(proowner) <> 'postgres')) THEN
    RAISE EXCEPTION 'Black Box feed functions must run as their reviewed owner';
  END IF;
END;
$verify_private_feed$;

INSERT INTO auth.users (id) VALUES
  ('a0000000-0000-4000-8000-000000000001'), ('a0000000-0000-4000-8000-000000000002');

INSERT INTO public.projects (id, owner_id, title)
VALUES ('a0000000-0000-4000-8000-000000000010', 'a0000000-0000-4000-8000-000000000001', 'Synthetic project');

INSERT INTO public.black_box_entries (id, user_id, project_id, content, updated_at) VALUES
  ('a0000000-0000-4000-8000-000000000011', 'a0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000010', 'historical restore', '2024-01-01 00:00:00+00'),
  ('a0000000-0000-4000-8000-000000000012', 'a0000000-0000-4000-8000-000000000001',
   NULL, 'second owned entry', '2025-01-01 00:00:00+00'),
  ('a0000000-0000-4000-8000-000000000013', 'a0000000-0000-4000-8000-000000000002',
   NULL, 'foreign entry', '2026-01-01 00:00:00+00');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000001', true);

DO $verify_pages$
DECLARE
  first_page jsonb := public.get_black_box_sync_delta(0, NULL, 1);
  second_page jsonb := public.get_black_box_sync_delta(1, 2, 1);
BEGIN
  IF first_page->>'until' IS DISTINCT FROM '2' OR first_page->>'next' IS DISTINCT FROM '1'
      OR first_page#>>'{changes,0,entry,content}' IS DISTINCT FROM 'historical restore'
      OR (first_page#>>'{changes,0,entry,updated_at}')::timestamptz
        IS DISTINCT FROM TIMESTAMPTZ '2024-01-01 00:00:00+00'
      OR second_page->>'next' IS DISTINCT FROM '2'
      OR jsonb_array_length(second_page->'changes') <> 1
      OR second_page#>>'{changes,0,entry,content}' IS DISTINCT FROM 'second owned entry'
      OR has_table_privilege('public.black_box_sync_changes', 'SELECT')
      OR has_function_privilege('anon', 'public.get_black_box_sync_delta(bigint,bigint,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'unexpected owner page, historical restore or ACL';
  END IF;
  BEGIN
    PERFORM public.get_black_box_sync_delta(0, 3, 1);
    RAISE EXCEPTION 'future cursor bound accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
END;
$verify_pages$;

RESET ROLE;
INSERT INTO public.black_box_entries (id, user_id, content)
VALUES ('a0000000-0000-4000-8000-000000000012', 'a0000000-0000-4000-8000-000000000001', 'updated payload')
ON CONFLICT (id) DO UPDATE SET content = excluded.content;

DELETE FROM public.projects WHERE id = 'a0000000-0000-4000-8000-000000000010';

SET LOCAL ROLE authenticated;
DO $verify_resume$
DECLARE
  delta jsonb := public.get_black_box_sync_delta(2, NULL, 200);
BEGIN
  IF delta->>'until' IS DISTINCT FROM '4' OR delta->>'next' IS DISTINCT FROM '4'
      OR jsonb_array_length(delta->'changes') <> 2
      OR delta#>>'{changes,0,entry,content}' IS DISTINCT FROM 'updated payload'
      OR delta#>>'{changes,1,id}' IS DISTINCT FROM 'a0000000-0000-4000-8000-000000000011'
      OR delta#>>'{changes,1,removed}' IS DISTINCT FROM 'true'
      OR delta#>'{changes,1,entry}' IS DISTINCT FROM 'null'::jsonb
      OR public.get_black_box_sync_delta(0, 2, 200)->'changes' IS DISTINCT FROM '[]'::jsonb THEN
    RAISE EXCEPTION 'coalescing, cascade deletion or bounded replay failed: %', delta;
  END IF;
END;
$verify_resume$;

RESET ROLE;
DELETE FROM auth.users WHERE id = 'a0000000-0000-4000-8000-000000000001';
DO $verify_owner_delete$
BEGIN
  IF EXISTS (SELECT 1 FROM public.black_box_sync_heads WHERE user_id = 'a0000000-0000-4000-8000-000000000001')
      OR EXISTS (SELECT 1 FROM public.black_box_sync_changes WHERE user_id = 'a0000000-0000-4000-8000-000000000001')
      OR NOT EXISTS (SELECT 1 FROM public.black_box_sync_changes WHERE user_id = 'a0000000-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'owner deletion did not purge exactly its feed';
  END IF;
END;
$verify_owner_delete$;

SELECT 'Black Box owner revision feed and deletion markers' AS passed;
ROLLBACK;
