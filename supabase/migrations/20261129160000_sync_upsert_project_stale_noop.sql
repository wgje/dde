-- Reject stale Project operations before the entity INSERT/UPDATE path.
-- Approved inputs cover the observed public production implementation and the
-- private implementations produced by historical replay or fresh initialization.
-- Every body hash is explicit, including its reviewed LF/CRLF representation;
-- an unknown source, wrapper or already-patched function fails closed.
-- Rollback: in a surrounding transaction use ROLLBACK; after commit restore the
-- previously exported exact pg_get_functiondef for the selected implementation.
DO $migration$
DECLARE
  v_public_oid oid := pg_catalog.to_regprocedure('public.sync_upsert_project(jsonb)');
  v_private_oid oid := pg_catalog.to_regprocedure('public.sync_upsert_project__unguarded_20260628(jsonb)');
  v_oid oid;
  v_layout text;
  v_body text;
  v_expected_patched_md5 text;
  v_original record;
  v_after record;
  v_wrapper_body text;
  v_definition text;
  v_patched_body text;
  v_patched_definition text;
  v_marker constant text := '  IF v_existing_updated IS NULL THEN';
  -- Build LF explicitly: raw Windows migration bytes cannot change the inserted body.
  v_guard constant text := pg_catalog.array_to_string(ARRAY[
    '  IF v_is_stale THEN',
    '    v_result := jsonb_build_object(',
    '      ''status'', ''remote-newer'',',
    '      ''operation_id'', v_op_id,',
    '      ''project_id'', v_project_id,',
    '      ''remote_updated_at'', v_existing_updated,',
    '      ''reason'', ''stale_project_payload'',',
    '      ''stale_payload'', TRUE',
    '    );',
    '    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,',
    '      status, reject_reason, protocol_version, deployment_epoch, deployment_target,',
    '      client_git_sha, client_origin, result_payload)',
    '    VALUES (v_op_id, v_user, ''project'', v_project_id, ''remote-newer'', ''stale_project_payload'',',
    '      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);',
    '    RETURN v_result;',
    '  END IF;',
    ''
  ], pg_catalog.chr(10)) || pg_catalog.chr(10);
BEGIN
  IF v_private_oid IS NULL THEN
    v_oid := v_public_oid;
    v_layout := 'public';
  ELSE
    v_oid := v_private_oid;
    v_layout := 'private';
    SELECT p.prosrc INTO v_wrapper_body FROM pg_catalog.pg_proc p WHERE p.oid = v_public_oid;
    IF v_public_oid IS NULL OR pg_catalog.md5(v_wrapper_body) NOT IN (
      '667e26deabfc294a6b2a9bd891c6db37', '466d7ce9bba96fc9ee2bba6adc4679b0'
    ) THEN
      RAISE EXCEPTION 'project stale-noop migration wrapper drift: got %',
        COALESCE(pg_catalog.md5(v_wrapper_body), '<missing>');
    END IF;
  END IF;

  SELECT p.prosrc, p.proowner, p.proacl, p.proconfig, p.prosecdef
    INTO v_original FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
  v_body := v_original.prosrc;
  SELECT approved.patched_md5 INTO v_expected_patched_md5
    FROM (VALUES
      ('public', '0deb49ab6bc849ed4a83db07ed53823c', '5764a6bcb748ff7f70546fbcefa64873'),
      ('public', 'ce790458f6abc2acfbbc93933c8a837f', 'eef3b441fdb3118dafc4a86546e88367'),
      ('private', '10fd372c190c5e3ce0be00791d4c482c', 'f090514d5f1abd97b446b5c0286d1187'),
      ('private', '69cb2492b4bcba4384a9d4771c2cd06d', '17a5a66bc1329edf5979f4eeecc50ad3'),
      ('private', 'cf673b7a56747c874c16644f5791e447', 'cbed6e4561e6178abb8dd7dfb621bd6d'),
      ('private', '0c1887b4d3b7a68b0aac26124479290c', '26f0bdfe4138e14b9ccafcb7c81591ce')
    ) AS approved(layout, body_md5, patched_md5)
    WHERE approved.layout = v_layout AND approved.body_md5 = pg_catalog.md5(v_body);
  IF v_oid IS NULL OR v_expected_patched_md5 IS NULL THEN
    RAISE EXCEPTION 'project stale-noop migration drift for %: got %',
      v_layout, COALESCE(pg_catalog.md5(v_body), '<missing>');
  END IF;
  IF (pg_catalog.length(v_body) - pg_catalog.length(pg_catalog.replace(v_body, v_marker, '')))
      / pg_catalog.length(v_marker) <> 1
    OR position('v_is_stale := COALESCE(' IN v_body) = 0
    OR position('v_skew_grace CONSTANT INTERVAL := INTERVAL ''1 second'';' IN v_body) = 0 THEN
    RAISE EXCEPTION 'expected the reviewed Project stale predicate and one entity-write branch';
  END IF;

  v_patched_body := pg_catalog.replace(v_body, v_marker, v_guard || v_marker);
  IF pg_catalog.md5(v_patched_body) <> v_expected_patched_md5 THEN
    RAISE EXCEPTION 'project stale-noop patch byte postcondition failed';
  END IF;
  v_definition := pg_catalog.pg_get_functiondef(v_oid);
  v_patched_definition := pg_catalog.replace(v_definition, v_body, v_patched_body);
  IF v_patched_definition = v_definition THEN
    RAISE EXCEPTION 'project stale-noop function definition was not changed';
  END IF;
  EXECUTE v_patched_definition;

  SELECT p.prosrc, p.proowner, p.proacl, p.proconfig, p.prosecdef
    INTO v_after FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
  IF pg_catalog.md5(v_after.prosrc) <> v_expected_patched_md5
    OR v_after.proowner IS DISTINCT FROM v_original.proowner
    OR v_after.proacl IS DISTINCT FROM v_original.proacl
    OR v_after.proconfig IS DISTINCT FROM v_original.proconfig
    OR v_after.prosecdef IS DISTINCT FROM v_original.prosecdef THEN
    RAISE EXCEPTION 'project stale-noop source or security metadata postcondition failed';
  END IF;
  IF v_private_oid IS NOT NULL AND v_wrapper_body IS DISTINCT FROM (
    SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = v_public_oid
  ) THEN
    RAISE EXCEPTION 'project stale-noop changed the public replay wrapper';
  END IF;
END;
$migration$;
