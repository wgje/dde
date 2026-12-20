-- Synthetic-only. Run after scripts/init-supabase.sql + migration.
BEGIN;

DO $fixtures$
DECLARE
  v_owner_id uuid := '3b2f70ed-1111-4f67-9c58-0f44f39f2101';
  v_other_owner uuid := '9d2bb9ad-9999-4a4e-8d0e-df7cf3211002';
  v_project uuid := '5221d9b6-2222-4f94-b3bf-8e2c64bbd6f2';
  v_other_project uuid := 'c5f4f9e9-aaaa-4b6d-bb81-94ad2ca3b6f3';
  v_task_a uuid := '78c4ef6e-3333-4c4a-a0b8-6a57a8ff28d3';
  v_task_b uuid := '150bb3c1-4444-41a5-bb19-cfa4cf55b4e4';
  v_task_c uuid := 'e0c54fb7-5555-4e5e-a3de-7b7d3f9c1a01';
  v_task_d uuid := '42fcb733-6666-4c3b-9523-8e61f64d5902';
  v_other_a uuid := 'f8b39b92-bbbb-4d7c-8e2c-5aa3df92f0a4';
  v_other_b uuid := 'cc7f31f4-cccc-4f8d-9e20-1fd6b1239a5d';
BEGIN
  INSERT INTO auth.users(id) VALUES(v_owner_id), (v_other_owner);
  INSERT INTO public.projects(id, owner_id, title) VALUES
    (v_project, v_owner_id, 'connection identity synthetic'),
    (v_other_project, v_other_owner, 'connection identity isolated owner');
  INSERT INTO public.tasks(id, project_id, title, content, stage) VALUES
    (v_task_a, v_project, 'a', 'body a', 1),
    (v_task_b, v_project, 'b', 'body b', 1),
    (v_task_c, v_project, 'c', 'body c', 1),
    (v_task_d, v_project, 'd', 'body d', 1),
    (v_other_a, v_other_project, 'other a', 'other body a', 1),
    (v_other_b, v_other_project, 'other b', 'other body b', 1);
END;
$fixtures$;

-- ---------------------------------------------------------------------------
-- Legacy phase: v1 writes work, v2 is blocked, no floor is created.
-- ---------------------------------------------------------------------------
SELECT set_config('request.jwt.claim.sub', '3b2f70ed-1111-4f67-9c58-0f44f39f2101', true);
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'sub', '3b2f70ed-1111-4f67-9c58-0f44f39f2101', 'role', 'authenticated')::text, true);
SELECT set_config('request.headers', '{}', true);
SET LOCAL ROLE authenticated;
DO $legacy$
DECLARE
  v_project uuid := '5221d9b6-2222-4f94-b3bf-8e2c64bbd6f2';
  v_task_a uuid := '78c4ef6e-3333-4c4a-a0b8-6a57a8ff28d3';
  v_task_b uuid := '150bb3c1-4444-41a5-bb19-cfa4cf55b4e4';
  v_task_c uuid := 'e0c54fb7-5555-4e5e-a3de-7b7d3f9c1a01';
  v_task_d uuid := '42fcb733-6666-4c3b-9523-8e61f64d5902';
  v_v1 uuid := 'aef74472-5555-4f6b-8bf3-23f25f2eb685';
  v_v2 uuid := 'ea7a3a69-6666-4cb1-ae19-6dcf5d2cfe61';
  v_count integer;
BEGIN
  INSERT INTO public.connections(id, project_id, source_id, target_id, updated_at)
    VALUES(v_v1, v_project, v_task_a, v_task_b, now());
  SELECT count(*) INTO v_count FROM public.connections;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'legacy v1 insert was not visible: %', v_count;
  END IF;

  PERFORM set_config('request.headers', '{"x-nanoflow-connection-identity":"2"}', true);
  BEGIN
    INSERT INTO public.connections(id, project_id, source_id, target_id, updated_at, identity_version)
      VALUES(v_v2, v_project, v_task_c, v_task_d, now(), 2);
    RAISE EXCEPTION 'legacy phase accepted v2 insert';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'CONNECTION_IDENTITY_NOT_ENABLED' THEN RAISE; END IF;
  END;
  PERFORM set_config('request.headers', '{}', true);

  BEGIN
    INSERT INTO public.connections(id, project_id, source_id, target_id, updated_at)
      VALUES('6f7b8d78-2222-4cb3-9e56-1a3f7b4c9d21', v_project, v_task_a, v_task_b, now());
    RAISE EXCEPTION 'legacy v1 endpoint uniqueness was not enforced';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    PERFORM public.set_connection_identity_rollout(
      '3b2f70ed-1111-4f67-9c58-0f44f39f2101', 'dual', 'unauthorized');
    RAISE EXCEPTION 'authenticated caller changed rollout';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  IF (SELECT count(*) FROM public.connections WHERE identity_version = 2) <> 0 THEN
    RAISE EXCEPTION 'legacy phase persisted v2 data';
  END IF;
  RAISE NOTICE 'PASS: legacy v1 works; v2 and rollout changes are blocked';
END;
$legacy$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Explicit service_role dual rollout. No floor is written.
-- ---------------------------------------------------------------------------
SELECT set_config('request.jwt.claim.sub', '3b2f70ed-1111-4f67-9c58-0f44f39f2101', true);
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'sub', '3b2f70ed-1111-4f67-9c58-0f44f39f2101', 'role', 'service_role')::text, true);
SELECT set_config('request.headers', '{}', true);
SET LOCAL ROLE service_role;
DO $dual_enable$
DECLARE v_result jsonb;
BEGIN
  SELECT public.set_connection_identity_rollout(
    '3b2f70ed-1111-4f67-9c58-0f44f39f2101', 'dual', 'synthetic rollout') INTO v_result;
  IF v_result->>'mode' <> 'dual' OR (v_result->>'floor')::integer <> 1 THEN
    RAISE EXCEPTION 'dual rollout result mismatch: %', v_result;
  END IF;
END;
$dual_enable$;
RESET ROLE;

DO $dual_floor_check$
BEGIN
  IF EXISTS (SELECT 1 FROM public.connection_identity_owner_floors WHERE owner_id='3b2f70ed-1111-4f67-9c58-0f44f39f2101') THEN
    RAISE EXCEPTION 'dual rollout created a floor row';
  END IF;
END;
$dual_floor_check$;

-- ---------------------------------------------------------------------------
-- Dual phase under authenticated RLS: v2 coexists, legacy cannot see or mutate
-- v2 rows, and cross-version endpoint writes are rejected.
-- ---------------------------------------------------------------------------
SELECT set_config('request.jwt.claim.sub', '3b2f70ed-1111-4f67-9c58-0f44f39f2101', true);
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'sub', '3b2f70ed-1111-4f67-9c58-0f44f39f2101', 'role', 'authenticated')::text, true);
SET LOCAL ROLE authenticated;
DO $dual$
DECLARE
  v_project uuid := '5221d9b6-2222-4f94-b3bf-8e2c64bbd6f2';
  v_task_a uuid := '78c4ef6e-3333-4c4a-a0b8-6a57a8ff28d3';
  v_task_b uuid := '150bb3c1-4444-41a5-bb19-cfa4cf55b4e4';
  v_task_c uuid := 'e0c54fb7-5555-4e5e-a3de-7b7d3f9c1a01';
  v_task_d uuid := '42fcb733-6666-4c3b-9523-8e61f64d5902';
  v_v1 uuid := 'aef74472-5555-4f6b-8bf3-23f25f2eb685';
  v_v2_a uuid := 'ea7a3a69-6666-4cb1-ae19-6dcf5d2cfe61';
  v_v2_b uuid := '7d2a58d4-7777-4d2d-b556-2f0aebfe32c4';
  v_v1_collision uuid := 'b39d48e5-8888-4f1f-8ef0-27a7bf10ea45';
  v_count integer;
  v_title text;
  v_capability jsonb;
  v_protocol integer;
  v_epoch bigint;
  v_result jsonb;
BEGIN
  PERFORM set_config('request.headers', jsonb_build_object('x-nanoflow-connection-identity','2')::text, true);
  SELECT public.get_connection_identity_capability() INTO v_capability;
  IF v_capability->>'mode' <> 'dual' OR (v_capability->>'v2_write_allowed')::boolean IS NOT TRUE
     OR (v_capability->>'floor')::integer <> 1 THEN
    RAISE EXCEPTION 'dual capability mismatch: %', v_capability;
  END IF;

  INSERT INTO public.connections(id, project_id, source_id, target_id, title, updated_at, identity_version)
    VALUES(v_v2_a, v_project, v_task_c, v_task_d, 'v2-a', now(), 2);
  INSERT INTO public.connections(id, project_id, source_id, target_id, title, updated_at, identity_version)
    VALUES(v_v2_b, v_project, v_task_c, v_task_d, 'v2-b', now(), 2);

  PERFORM set_config('request.headers', '{}', true);
  SELECT count(*) INTO v_count FROM public.connections;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'legacy RLS exposed v2 rows: %', v_count;
  END IF;

  UPDATE public.connections SET title='legacy-overwrite' WHERE id=v_v2_a;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'legacy RLS updated v2 row';
  END IF;
  DELETE FROM public.connections WHERE id=v_v2_a;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'legacy RLS deleted v2 row';
  END IF;
  SELECT title INTO v_title FROM public.connections WHERE id=v_v2_a;
  IF v_title <> 'v2-a' THEN
    RAISE EXCEPTION 'legacy RLS mutated v2 title: %', v_title;
  END IF;

  BEGIN
    INSERT INTO public.connections(id, project_id, source_id, target_id, updated_at)
      VALUES(v_v1_collision, v_project, v_task_c, v_task_d, now());
    RAISE EXCEPTION 'legacy insert collapsed an active v2 endpoint';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE public.connections SET source_id=v_task_c, target_id=v_task_d, updated_at=now()
      WHERE id=v_v1;
    RAISE EXCEPTION 'legacy relink collapsed an active v2 endpoint';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  PERFORM set_config('request.headers', jsonb_build_object('x-nanoflow-connection-identity','2')::text, true);
  SELECT count(*) INTO v_count FROM public.connections;
  IF v_count <> 3 THEN
    RAISE EXCEPTION 'v2 RLS did not see v1+v2 rows: %', v_count;
  END IF;

  BEGIN
    UPDATE public.connections SET identity_version=1 WHERE id=v_v2_a;
    RAISE EXCEPTION 'v2 identity downgrade was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  BEGIN
    UPDATE public.connections SET identity_version=2 WHERE id=v_v1;
    RAISE EXCEPTION 'v1 identity promotion was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  SELECT min_protocol_version, deployment_epoch INTO v_protocol, v_epoch
    FROM public.sync_protocol_state WHERE scope='global';

  PERFORM set_config('request.headers', '{}', true);
  BEGIN
    PERFORM public.sync_upsert_connection(jsonb_build_object(
      'operation_id','4d2fbade-7777-4c3d-9dee-f2c97ff35e66',
      'protocol_version', coalesce(v_protocol,1),
      'deployment_epoch', coalesce(v_epoch,0),
      'client_git_sha','synthetic-connection-identity',
      'client_origin','https://synthetic.invalid',
      'connection', jsonb_build_object(
        'id', v_v2_a, 'project_id', v_project, 'source_id', v_task_c, 'target_id', v_task_d,
        'title', 'legacy-rpc-overwrite', 'identity_version', 1, 'updated_at', now() + interval '2 seconds'
      )
    ));
    RAISE EXCEPTION 'legacy RPC updated v2 row';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'UPGRADE_REQUIRED' THEN RAISE; END IF;
  END;
  SELECT title INTO v_title FROM public.connections WHERE id=v_v2_a;
  IF v_title <> 'v2-a' THEN
    RAISE EXCEPTION 'legacy RPC mutated v2 title: %', v_title;
  END IF;

  BEGIN
    PERFORM public.sync_upsert_connection(jsonb_build_object(
      'operation_id','7a5d7d7a-9999-4e4e-8c62-0a2f5b85c9b8',
      'protocol_version', coalesce(v_protocol,1),
      'deployment_epoch', coalesce(v_epoch,0),
      'client_git_sha','synthetic-connection-identity',
      'client_origin','https://synthetic.invalid',
      'connection', jsonb_build_object(
        'id', v_v1_collision, 'project_id', v_project, 'source_id', v_task_c, 'target_id', v_task_d,
        'identity_version', 1, 'updated_at', now() + interval '2 seconds'
      )
    ));
    RAISE EXCEPTION 'legacy RPC inserted an endpoint collision';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- A legacy delete creates its own tombstone. A v2 relation on the same
  -- endpoint must remain insertable and must not be swallowed by that tombstone.
  PERFORM set_config('request.headers', '{}', true);
  DELETE FROM public.connections WHERE id=v_v1;
  IF NOT EXISTS (SELECT 1 FROM public.connection_tombstones WHERE connection_id=v_v1) THEN
    RAISE EXCEPTION 'legacy delete did not retain its tombstone';
  END IF;
  PERFORM set_config('request.headers', jsonb_build_object('x-nanoflow-connection-identity','2')::text, true);
  SELECT public.sync_upsert_connection(jsonb_build_object(
    'operation_id','5f6a0b3e-8888-4c3d-9dee-f2c97ff35e66',
    'protocol_version', coalesce(v_protocol,1),
    'deployment_epoch', coalesce(v_epoch,0),
    'client_git_sha','synthetic-connection-identity',
    'client_origin','https://synthetic.invalid',
    'connection', jsonb_build_object(
      'id', '1b8a1b7e-aaaa-4c3d-9dee-f2c97ff35e66',
      'project_id', v_project, 'source_id', v_task_a, 'target_id', v_task_b,
      'title', 'v2-after-legacy-tombstone', 'identity_version', 2,
      'updated_at', now() + interval '2 seconds'
    )
  )) INTO v_result;
  IF v_result->>'status' <> 'applied' THEN
    RAISE EXCEPTION 'v2 RPC inherited legacy endpoint tombstone: %', v_result;
  END IF;

  RAISE NOTICE 'PASS: dual keeps v1/v2 isolated and protects v2 identity';
END;
$dual$;
RESET ROLE;

DO $dual_floor$
BEGIN
  IF EXISTS (SELECT 1 FROM public.connection_identity_owner_floors WHERE owner_id='3b2f70ed-1111-4f67-9c58-0f44f39f2101') THEN
    RAISE EXCEPTION 'dual/v2 writes created a floor row';
  END IF;
END;
$dual_floor$;

-- ---------------------------------------------------------------------------
-- Hard is an explicit service_role action, never an ordinary write.
-- ---------------------------------------------------------------------------
SELECT set_config('request.jwt.claim.sub', '3b2f70ed-1111-4f67-9c58-0f44f39f2101', true);
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'sub', '3b2f70ed-1111-4f67-9c58-0f44f39f2101', 'role', 'service_role')::text, true);
SELECT set_config('request.headers', '{}', true);
SET LOCAL ROLE service_role;
DO $hard_enable$
DECLARE v_result jsonb;
BEGIN
  SELECT public.set_connection_identity_rollout(
    '3b2f70ed-1111-4f67-9c58-0f44f39f2101', 'hard', 'synthetic hard') INTO v_result;
  IF v_result->>'mode' <> 'hard' OR (v_result->>'floor')::integer <> 2 THEN
    RAISE EXCEPTION 'hard rollout result mismatch: %', v_result;
  END IF;
  BEGIN
    PERFORM public.set_connection_identity_rollout(
      '3b2f70ed-1111-4f67-9c58-0f44f39f2101', 'dual', 'illegal downgrade');
    RAISE EXCEPTION 'hard rollout downgraded to dual';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$hard_enable$;
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', '3b2f70ed-1111-4f67-9c58-0f44f39f2101', true);
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'sub', '3b2f70ed-1111-4f67-9c58-0f44f39f2101', 'role', 'authenticated')::text, true);
SET LOCAL ROLE authenticator;
DO $hard_gate$
BEGIN
  PERFORM set_config('request.headers', '{}', true);
  BEGIN
    PERFORM public.enforce_connection_identity_request();
    RAISE EXCEPTION 'hard gate admitted legacy request';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'UPGRADE_REQUIRED' THEN RAISE; END IF;
  END;
  PERFORM set_config('request.headers', jsonb_build_object('x-nanoflow-connection-identity','2')::text, true);
  PERFORM public.enforce_connection_identity_request();
  RAISE NOTICE 'PASS: explicit hard blocks legacy and admits v2';
END;
$hard_gate$;
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', '9d2bb9ad-9999-4a4e-8d0e-df7cf3211002', true);
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'sub', '9d2bb9ad-9999-4a4e-8d0e-df7cf3211002', 'role', 'authenticated')::text, true);
SELECT set_config('request.headers', '{}', true);
SET LOCAL ROLE authenticated;
DO $isolated$
DECLARE v_capability jsonb;
BEGIN
  SELECT public.get_connection_identity_capability() INTO v_capability;
  IF v_capability->>'mode' <> 'legacy' OR (v_capability->>'floor')::integer <> 1 THEN
    RAISE EXCEPTION 'owner rollout leaked: %', v_capability;
  END IF;
  RAISE NOTICE 'PASS: rollout is isolated per owner';
END;
$isolated$;
RESET ROLE;

DO $forward_state$
DECLARE
  v_oid oid := pg_catalog.to_regprocedure('public.sync_upsert_connection__unguarded_20260628(jsonb)');
  v_wrapper_oid oid := pg_catalog.to_regprocedure('public.sync_upsert_connection(jsonb)');
  v_body text;
  v_hash text;
  v_owner oid;
  v_secdef boolean;
  v_config text[];
  v_acl aclitem[];
  v_wrapper_body text;
BEGIN
  IF v_oid IS NULL OR v_wrapper_oid IS NULL THEN
    RAISE EXCEPTION '090 connection helper/wrapper missing';
  END IF;
  SELECT replace(p.prosrc, chr(13) || chr(10), chr(10)),
    md5(replace(p.prosrc, chr(13) || chr(10), chr(10))),
    p.proowner, p.prosecdef, p.proconfig, p.proacl
    INTO v_body, v_hash, v_owner, v_secdef, v_config, v_acl
    FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
  IF v_hash <> 'b6baaad032e7d3a55a5c3ceaa397b804' THEN
    RAISE EXCEPTION 'relation-kind helper is not the reviewed final body: %', v_hash;
  END IF;
  IF position('v_relation_kind TEXT' IN v_body) = 0
     OR position('relation_kind = CASE WHEN v_relation_kind IS NOT NULL AND NOT v_is_stale' IN v_body) = 0 THEN
    RAISE EXCEPTION 'relation-kind RPC semantics missing';
  END IF;
  IF v_owner IS DISTINCT FROM 'postgres'::regrole
     OR v_secdef IS DISTINCT FROM true
     OR v_config IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
     OR v_acl IS NULL THEN
    RAISE EXCEPTION '090 helper metadata drift';
  END IF;
  IF has_function_privilege('anon', v_oid, 'EXECUTE')
     OR has_function_privilege('authenticated', v_oid, 'EXECUTE')
     OR has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION '090 helper is executable outside its owner';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.aclexplode(v_acl) acl
    WHERE acl.privilege_type = 'EXECUTE' AND acl.grantee <> v_owner
  ) THEN
    RAISE EXCEPTION '090 helper ACL exposes EXECUTE to another role';
  END IF;
  SELECT replace(p.prosrc, chr(13) || chr(10), chr(10)) INTO v_wrapper_body
    FROM pg_catalog.pg_proc p WHERE p.oid = v_wrapper_oid;
  IF position('sync_upsert_connection__unguarded_20260628' IN v_wrapper_body) = 0
     OR position('v_identity_version' IN v_wrapper_body) > 0 THEN
    RAISE EXCEPTION '090 wrapper was patched instead of delegating to the reviewed helper';
  END IF;
  IF has_function_privilege('anon', 'public.enforce_connection_identity_request()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.enforce_connection_identity_request()', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.enforce_connection_identity_request()', 'EXECUTE') THEN
    RAISE EXCEPTION '090 pre-request gate is exposed as a direct RPC';
  END IF;
  IF NOT has_function_privilege('authenticator', 'public.enforce_connection_identity_request()', 'EXECUTE') THEN
    RAISE EXCEPTION '090 pre-request gate is not executable by authenticator';
  END IF;
  RAISE NOTICE 'PASS: 090 pre-request gate ACL is authenticator-only';
  RAISE NOTICE 'PASS: 090 exact helper body/metadata and unchanged wrapper delegation';
END;
$forward_state$;
ROLLBACK;