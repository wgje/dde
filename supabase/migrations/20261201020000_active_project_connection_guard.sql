-- Align the preserved connection RPC with the existing active-project REST
-- policy: user_is_project_owner(project_id) excludes deleted projects.
-- Change only the existing project-owner SELECT and connection row-lock target.
-- Keep the current wrapper, resolver, LWW/tombstone guards, receipts and purge
-- definitions byte-for-byte. Two exact installed source shapes are reviewed.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $active_project_connection$
DECLARE
  v_function record;
  v_before text;
  v_body text;
  v_definition text;
  v_patched text;
  v_expected_post text;
  v_metadata_before jsonb;
  v_metadata_after jsonb;
  v_wrapper_before text;
  v_old_owner constant text := '  SELECT p.owner_id INTO v_existing_owner FROM public.projects p WHERE p.id = v_project_id;';
  v_new_owner constant text := E'  SELECT p.owner_id INTO v_existing_owner FROM public.projects p\n    WHERE p.id = v_project_id AND p.deleted_at IS NULL\n    FOR SHARE NOWAIT;';
  v_old_row constant text := E'    WHERE c.id = v_conn_id\n    FOR UPDATE;';
  v_new_row constant text := E'    WHERE c.id = v_conn_id\n    FOR UPDATE OF c;';
BEGIN
  SELECT p.*, r.rolname AS owner_name INTO v_function FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = to_regprocedure('public.sync_upsert_connection__unguarded_20260628(jsonb)');
  IF NOT FOUND OR v_function.owner_name <> 'postgres' OR NOT v_function.prosecdef
    OR v_function.prorettype <> 'jsonb'::regtype
    OR v_function.proconfig IS NULL OR cardinality(v_function.proconfig) <> 1
    OR NOT (v_function.proconfig @> ARRAY['search_path=public, pg_temp']
      OR v_function.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'])
    OR has_function_privilege('authenticated',v_function.oid,'EXECUTE')
    OR has_function_privilege('anon',v_function.oid,'EXECUTE')
    OR has_function_privilege('service_role',v_function.oid,'EXECUTE') THEN
    RAISE EXCEPTION 'connection helper owner/search_path/ACL source gate failed';
  END IF;
  v_before := replace(v_function.prosrc,E'\r\n',E'\n');
  SELECT to_jsonb(p.*)-'prosrc' INTO v_metadata_before FROM pg_proc p WHERE p.oid = v_function.oid;
  SELECT md5(pg_get_functiondef(p.oid)) INTO v_wrapper_before FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.sync_upsert_connection(jsonb)'::regprocedure
      AND p.prosecdef AND r.rolname = 'postgres'
      AND md5(replace(p.prosrc,E'\r\n',E'\n')) = 'd60e468523b33219ba0aa44dfd747864';
  IF v_wrapper_before IS NULL THEN RAISE EXCEPTION 'unreviewed connection replay wrapper'; END IF;

  CASE md5(v_before)
    WHEN 'd900a39d071de0e2f454dab0b2fe09e3' THEN v_expected_post := 'fdcb737166c84f502f2a1f4c551bd8f2';
    WHEN 'bf6f7770fe76796c16c08e9ba60293ab' THEN v_expected_post := '63cd1187056cc0614d66ccc7d899905b';
    WHEN 'fdcb737166c84f502f2a1f4c551bd8f2' THEN v_expected_post := 'fdcb737166c84f502f2a1f4c551bd8f2';
    WHEN '63cd1187056cc0614d66ccc7d899905b' THEN v_expected_post := '63cd1187056cc0614d66ccc7d899905b';
    ELSE RAISE EXCEPTION 'unreviewed connection helper body %, preserve current source for review',md5(v_before);
  END CASE;
  IF md5(v_before) <> v_expected_post THEN
    IF (length(v_before)-length(replace(v_before,v_old_owner,''))) / length(v_old_owner) <> 1
      OR (length(v_before)-length(replace(v_before,v_old_row,''))) / length(v_old_row) <> 1 THEN
      RAISE EXCEPTION 'reviewed connection owner/row-lock markers not unique';
    END IF;
    -- A shared project row lock holds the active owner decision through the
    -- domain write. NOWAIT produces retryable 55P03 rather than a new wait edge.
    -- FOR UPDATE OF c avoids upgrading the joined project lock and deadlocking
    -- two independent connection writes which share the same project.
    v_patched := replace(replace(v_before,v_old_owner,v_new_owner),v_old_row,v_new_row);
    IF md5(v_patched) <> v_expected_post THEN RAISE EXCEPTION 'connection active-project patch postimage mismatch'; END IF;
    v_definition := pg_get_functiondef(v_function.oid);
    IF (length(v_definition)-length(replace(v_definition,v_function.prosrc,''))) / length(v_function.prosrc) <> 1 THEN
      RAISE EXCEPTION 'connection helper exact body is not unique in definition';
    END IF;
    EXECUTE replace(v_definition,v_function.prosrc,v_patched);
  END IF;
  SELECT replace(p.prosrc,E'\r\n',E'\n'),to_jsonb(p.*)-'prosrc' INTO v_body,v_metadata_after
    FROM pg_proc p WHERE p.oid = v_function.oid;
  IF md5(v_body) <> v_expected_post OR v_metadata_after IS DISTINCT FROM v_metadata_before
    OR (SELECT md5(pg_get_functiondef('public.sync_upsert_connection(jsonb)'::regprocedure))) IS DISTINCT FROM v_wrapper_before THEN
    RAISE EXCEPTION 'connection helper/wrapper metadata or postimage changed beyond reviewed patch';
  END IF;
  RAISE NOTICE 'active-project connection body pre=% post=%; wrapper and helper metadata unchanged',md5(v_before),md5(v_body);
END;
$active_project_connection$;
COMMIT;

-- Rollback is an individually reviewed restoration of this helper's archived
-- exact definition/metadata under a controlled write pause. It reopens the
-- deleted-project write path; prefer a forward repair. No purge/replay/RLS
-- migration is replayed or altered by this narrowly bound source patch.
