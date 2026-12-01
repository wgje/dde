-- Close the missing-row authorization race between this SECURITY DEFINER RPC
-- and direct owner-scoped table INSERTs. No business rows or grants are changed.
DO $migration$
DECLARE
  v_oid oid := to_regprocedure('public.sync_upsert_blackbox_entry(jsonb)');
  v_body text;
  v_patched_body text;
  v_definition text;
  v_patched_definition text;
  v_returning constant text := 'RETURNING b.updated_at INTO v_written_updated;';
  v_replacement constant text := $replacement$WHERE b.user_id = v_user
  RETURNING b.updated_at INTO v_written_updated;
  IF NOT FOUND THEN
    v_result := jsonb_build_object(
      'status', 'unauthorized', 'reason', 'entry_owned_by_other',
      'operation_id', v_op_id, 'entry_id', v_entry_id
    );
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target,
      client_git_sha, client_origin, result_payload)
    VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'unauthorized', 'entry_owned_by_other',
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);
    RETURN v_result;
  END IF;$replacement$;
BEGIN
  SELECT p.prosrc INTO v_body FROM pg_proc AS p WHERE p.oid = v_oid;
  IF v_oid IS NULL OR md5(v_body) <> 'fad6d03279d5cee3943f28527c16e192' THEN
    RAISE EXCEPTION 'blackbox owner conflict migration drift: expected body md5 %, got %',
      'fad6d03279d5cee3943f28527c16e192', COALESCE(md5(v_body), '<missing>');
  END IF;
  IF (length(v_body) - length(replace(v_body, v_returning, ''))) / length(v_returning) <> 1
    OR position('ON CONFLICT (id) DO UPDATE' IN v_body) = 0 THEN
    RAISE EXCEPTION 'expected one reviewed blackbox conflict UPDATE RETURNING clause';
  END IF;

  v_patched_body := replace(v_body, v_returning, v_replacement);
  v_definition := pg_get_functiondef(v_oid);
  v_patched_definition := replace(v_definition, v_body, v_patched_body);
  IF v_patched_definition = v_definition THEN
    RAISE EXCEPTION 'failed to patch blackbox owner conflict definition';
  END IF;
  EXECUTE v_patched_definition;

  SELECT p.prosrc INTO v_body FROM pg_proc AS p WHERE p.oid = v_oid;
  IF position('WHERE b.user_id = v_user' IN v_body) = 0
    OR position('IF NOT FOUND THEN' IN v_body) = 0
    OR position('entry_owned_by_other' IN v_body) = 0 THEN
    RAISE EXCEPTION 'blackbox owner conflict migration postcondition failed';
  END IF;
END;
$migration$;