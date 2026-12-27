-- Revert 20261225160000 alone or the full 20261225160000–20261225180000 Focus revision chain.
-- Roll back dependent clients and reconcile unresolved Focus commands first.
-- Apply only with focus_session_require_base_revision disabled.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path TO pg_catalog, public;
LOCK TABLE public.focus_sessions IN ACCESS EXCLUSIVE MODE;

DO $rollback$
DECLARE
  v_catalog jsonb;
  v_target record;
  v_definition text;
  v_before CONSTANT jsonb := $catalog${"trigger":["CREATE TRIGGER trg_focus_sessions_updated_at BEFORE UPDATE ON public.focus_sessions FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()","O"],"policies":null,"functions":{"sync_upsert_focus_session(jsonb)":"dec77324dd255483953aaa646e87887bf8144af65f06cd1b5ee746f767eed2bd","sync_apply_command_domain_tables()":"1d07e96457002940fc92e5844852fd92e441ee6056440cf4fde82ad125913091","sync_get_offline_command_status(jsonb)":"31650fc12855a4b66582beea3113438f0fa4ef1e19929f316169aed654a530fe","sync_retry_offline_command_domain(uuid,jsonb,text)":"8904863ca5af88398d838d7cd3f90b7d2669c210e411595a54a7cd30b910b80c"}}$catalog$;
  v_after CONSTANT jsonb := $catalog${"trigger":["CREATE TRIGGER trg_focus_sessions_updated_at BEFORE UPDATE ON public.focus_sessions FOR EACH ROW EXECUTE FUNCTION advance_focus_session_updated_at()","O"],"policies":{"focus_session_legacy_delete":["d",false,["authenticated"],"(NOT focus_session_write_requires_base())",null],"focus_session_legacy_insert":["a",false,["authenticated"],null,"(NOT focus_session_write_requires_base())"],"focus_session_legacy_update":["w",false,["authenticated"],"(NOT focus_session_write_requires_base())","(NOT focus_session_write_requires_base())"]},"functions":{"sync_upsert_focus_session(jsonb)":"634d0efc58823a7ae588feb41153ae98a22496d2195f49e1c1bc26167d8be81d","advance_focus_session_updated_at()":"edd6b50211395f4d1c644e12d2b63b510fba769deb044dc87b02474ab7c3b82a","sync_apply_command_domain_tables()":"270a42b0270d8a4117323ef7b4e2e979ca82f954ae92cde5a1ed8d7b0c71419c","focus_session_write_requires_base()":"8e0a80fbe2ec9009a2db67b977a02053b3aaab51ee7d19c50936ba37f033c664","sync_get_offline_command_status(jsonb)":"08a83dfdd18db4985eabbf3cababb38cf5727957a1e342bc407c89c87771805d","sync_retry_offline_command_domain(uuid,jsonb,text)":"e152e6de0b597e1a492548243022add1d2920885811dc698eac581fea6c5e21c","sync_offline_focus_rpc_payload(uuid,uuid,uuid,text,jsonb,jsonb)":"db1e841e105efb335b2103c44aef0d32f353bd30c1dde9edaf280b9300156d65"}}$catalog$;
  v_base_only CONSTANT jsonb := jsonb_build_object(
    'trigger', v_after->'trigger',
    'policies', v_after->'policies',
    'functions', (v_before->'functions') || jsonb_build_object(
      'sync_upsert_focus_session(jsonb)', v_after->'functions'->'sync_upsert_focus_session(jsonb)',
      'advance_focus_session_updated_at()', v_after->'functions'->'advance_focus_session_updated_at()',
      'focus_session_write_requires_base()', v_after->'functions'->'focus_session_write_requires_base()'
    )
  );
BEGIN
  SELECT jsonb_build_object('functions',(SELECT jsonb_object_agg(oid::regprocedure::text,encode(sha256(convert_to(pg_get_functiondef(oid),'UTF8')),'hex')) FROM pg_proc WHERE oid IN (SELECT to_regprocedure(s) FROM unnest(ARRAY['public.sync_apply_command_domain_tables()','public.sync_get_offline_command_status(jsonb)','public.sync_retry_offline_command_domain(uuid,jsonb,text)','public.sync_upsert_focus_session(jsonb)','public.advance_focus_session_updated_at()','public.focus_session_write_requires_base()','public.sync_offline_focus_rpc_payload(uuid,uuid,uuid,text,jsonb,jsonb)']) AS s)), 'policies', (SELECT jsonb_object_agg(polname, jsonb_build_array(polcmd::text, polpermissive, (SELECT jsonb_agg(r.rolname ORDER BY r.rolname) FROM pg_roles r WHERE r.oid=ANY(polroles)), pg_get_expr(polqual,polrelid),pg_get_expr(polwithcheck,polrelid))) FROM pg_policy WHERE polrelid='public.focus_sessions'::regclass AND polname IN ('focus_session_legacy_insert', 'focus_session_legacy_update', 'focus_session_legacy_delete')), 'trigger', (SELECT jsonb_build_array(pg_get_triggerdef(oid), tgenabled) FROM pg_trigger WHERE tgrelid='public.focus_sessions'::regclass AND tgname='trg_focus_sessions_updated_at')) INTO v_catalog;
  IF v_catalog = v_before THEN
    RETURN;
  END IF;
  IF v_catalog IS DISTINCT FROM v_after AND v_catalog IS DISTINCT FROM v_base_only THEN
    RAISE EXCEPTION 'Unexpected Focus revision rollback definitions';
  END IF;
  IF public.focus_session_write_requires_base() THEN
    RAISE EXCEPTION 'Disable Focus revision enforcement before rollback';
  END IF;

  FOR v_target IN
    SELECT * FROM (VALUES
      ('public.sync_get_offline_command_status(jsonb)', $after$    AND v_domain_result->>'operation_id'=v_operation_id::TEXT
    AND (v_domain_result->>'reason'='operation_in_progress'
      OR (v_entity_type='focus_session'
        AND v_domain_result->>'reason'='focus-base-operation-pending'
        AND v_domain_result->>'focus_session_id'=v_entity_id::TEXT
        AND v_domain_result->'retryable'='true'::jsonb)),false);$after$, $before$    AND v_domain_result->>'reason'='operation_in_progress'
    AND v_domain_result->>'operation_id'=v_operation_id::TEXT,false);$before$),
      ('public.sync_retry_offline_command_domain(uuid,jsonb,text)', $after$      AND v_domain.result->>'operation_id'=p_operation_id::TEXT
      AND (v_domain.result->>'reason'='operation_in_progress'
        OR (v_command.entity_type='focus_session'
          AND v_domain.result->>'reason'='focus-base-operation-pending'
          AND v_domain.result->>'focus_session_id'=v_command.entity_id::TEXT
          AND v_domain.result->'retryable'='true'::jsonb))),false) THEN$after$, $before$      AND v_domain.result->>'reason'='operation_in_progress'
      AND v_domain.result->>'operation_id'=p_operation_id::TEXT),false) THEN$before$),
      ('public.sync_apply_command_domain_tables()', $after$public.sync_upsert_focus_session(public.sync_offline_focus_rpc_payload(
          NEW.operation_id, NEW.entity_id, NEW.user_id, NEW.base_updated_at, NEW.envelope, NEW.normalized_result_patch
        ))$after$, $before$public.sync_upsert_focus_session(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'focus_session',COALESCE(NEW.normalized_result_patch->'focus_session',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'))$before$)
    ) AS targets(signature, candidate, original)
    WHERE v_catalog = v_after
  LOOP
    v_definition := pg_get_functiondef(to_regprocedure(v_target.signature));
    IF length(v_definition) - length(replace(v_definition, v_target.candidate, '')) <> length(v_target.candidate) THEN
      RAISE EXCEPTION 'Expected one Focus rollback patch for %', v_target.signature;
    END IF;
    EXECUTE replace(v_definition, v_target.candidate, v_target.original);
  END LOOP;

  EXECUTE $focus_definition$CREATE OR REPLACE FUNCTION public.sync_upsert_focus_session(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $function$
declare
  v_user uuid := auth.uid();
  v_op_id uuid := (payload->>'operation_id')::uuid;
  v_protocol integer := coalesce((payload->>'protocol_version')::integer,0);
  v_client_epoch bigint := coalesce((payload->>'deployment_epoch')::bigint,0);
  v_deployment_target text := payload->>'deployment_target';
  v_client_git text := payload->>'client_git_sha';
  v_client_origin text := payload->>'client_origin';
  v_record jsonb := coalesce(payload->'focus_session','{}'::jsonb);
  v_session_id uuid := (v_record->>'id')::uuid;
  v_target_user uuid := (v_record->>'user_id')::uuid;
  v_session_state jsonb := coalesce(v_record->'session_state','{}'::jsonb);
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_min_protocol integer;
  v_min_epoch bigint;
  v_log_existing record;
  v_result jsonb;
  v_started_at timestamptz;
  v_ended_at timestamptz;
  v_local_updated timestamptz;
  v_local_saved_at timestamptz;
  v_existing_owner uuid;
  v_existing_updated timestamptz;
  v_existing_saved_at timestamptz;
  v_written_updated timestamptz;
  v_is_stale boolean := false;
  v_identity_replay_result JSONB;
BEGIN
  v_identity_replay_result:=public.sync_resolve_operation_replay(v_op_id,v_user,payload);
  IF v_identity_replay_result IS NOT NULL THEN RETURN v_identity_replay_result; END IF;
  if v_user is null then return jsonb_build_object('status','unauthorized','reason','no auth'); end if;
  if v_op_id is null or v_session_id is null or v_target_user is null or v_target_user is distinct from v_user then
    return jsonb_build_object('status','unauthorized','reason','missing_or_mismatched_user');
  end if;
  if jsonb_typeof(v_session_state) is distinct from 'object' then
    return jsonb_build_object('status','unauthorized','reason','invalid_focus_session');
  end if;
  v_started_at := coalesce(nullif(v_record->>'started_at','')::timestamptz,now());
  v_ended_at := nullif(v_record->>'ended_at','')::timestamptz;
  v_local_updated := coalesce(nullif(v_record->>'updated_at','')::timestamptz,now());
  v_local_saved_at := nullif(v_record #>> '{session_state,savedAt}','')::timestamptz;
  perform pg_advisory_xact_lock(hashtext('sync_upsert_focus_session'),hashtext(v_session_id::text));
  perform set_config('app.payload_digest',v_payload_digest,true);
  select user_id,payload_digest,result_payload,status,reject_reason into v_log_existing
  from public.sync_operation_log where operation_id=v_op_id;
  if found then
    if v_log_existing.user_id <> v_user then return jsonb_build_object('status','unauthorized','reason','operation_id owned by other user'); end if;
    if v_log_existing.payload_digest is not null and v_log_existing.payload_digest is distinct from v_payload_digest then
      return jsonb_build_object('status','unauthorized','reason','operation_id_payload_mismatch','operation_id',v_op_id,'existing_payload_digest',v_log_existing.payload_digest,'payload_digest',v_payload_digest);
    end if;
    return coalesce(v_log_existing.result_payload,jsonb_build_object('status',v_log_existing.status,'reason',v_log_existing.reject_reason));
  end if;
  select min_protocol_version,deployment_epoch into v_min_protocol,v_min_epoch from public.sync_protocol_state where scope='global';
  if v_protocol < coalesce(v_min_protocol,1) or v_client_epoch < coalesce(v_min_epoch,0) then
    v_result := jsonb_build_object('status','client-version-rejected','reason',case when v_protocol < coalesce(v_min_protocol,1) then 'protocol_version_below_min' else 'deployment_epoch_below_min' end,'minProtocolVersion',v_min_protocol,'deploymentEpoch',coalesce(v_min_epoch,0));
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'focus-session',v_session_id,'client-version-rejected',v_result->>'reason',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  select user_id,updated_at,nullif(session_state->>'savedAt','')::timestamptz into v_existing_owner,v_existing_updated,v_existing_saved_at
  from public.focus_sessions where id=v_session_id for update;
  if v_existing_owner is not null and v_existing_owner is distinct from v_user then
    v_result := jsonb_build_object('status','unauthorized','reason','focus_session_owned_by_other_user');
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'focus-session',v_session_id,'unauthorized','focus_session_owned_by_other_user',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  if v_existing_owner=v_user and greatest(v_existing_updated,coalesce(v_existing_saved_at,v_existing_updated)) > greatest(v_local_updated,coalesce(v_local_saved_at,v_local_updated)) then
    v_is_stale := true; v_written_updated := v_existing_updated;
  else
    insert into public.focus_sessions as sessions(id,user_id,started_at,ended_at,session_state,updated_at)
    values(v_session_id,v_target_user,v_started_at,v_ended_at,v_session_state,v_local_updated)
    ON CONFLICT (id) DO UPDATE SET started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at, session_state = EXCLUDED.session_state, updated_at = EXCLUDED.updated_at WHERE sessions.user_id = v_user
    RETURNING sessions.updated_at INTO v_written_updated;
  IF NOT FOUND THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'focus_session_owned_by_other_user');
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id, status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'focus-session', v_session_id, 'unauthorized', 'focus_session_owned_by_other_user', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_payload_digest, v_result);
    RETURN v_result;
  END IF;
  end if;
  v_result := jsonb_build_object('status','applied','operation_id',v_op_id,'focus_session_id',v_session_id,'updated_at',v_written_updated,'stale_payload',v_is_stale);
  insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
  values(v_op_id,v_user,'focus-session',v_session_id,'applied',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
  return v_result;
end;
$function$$focus_definition$;

  DROP TRIGGER trg_focus_sessions_updated_at ON public.focus_sessions;
  CREATE TRIGGER trg_focus_sessions_updated_at
    BEFORE UPDATE ON public.focus_sessions
    FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

  DROP POLICY focus_session_legacy_delete ON public.focus_sessions;
  DROP POLICY focus_session_legacy_update ON public.focus_sessions;
  DROP POLICY focus_session_legacy_insert ON public.focus_sessions;

  IF v_catalog = v_after THEN
    DROP FUNCTION public.sync_offline_focus_rpc_payload(uuid, uuid, uuid, text, jsonb, jsonb) RESTRICT;
  END IF;
  DROP FUNCTION public.focus_session_write_requires_base() RESTRICT;
  DROP FUNCTION public.advance_focus_session_updated_at() RESTRICT;

  SELECT jsonb_build_object('functions',(SELECT jsonb_object_agg(oid::regprocedure::text,encode(sha256(convert_to(pg_get_functiondef(oid),'UTF8')),'hex')) FROM pg_proc WHERE oid IN (SELECT to_regprocedure(s) FROM unnest(ARRAY['public.sync_apply_command_domain_tables()','public.sync_get_offline_command_status(jsonb)','public.sync_retry_offline_command_domain(uuid,jsonb,text)','public.sync_upsert_focus_session(jsonb)','public.advance_focus_session_updated_at()','public.focus_session_write_requires_base()','public.sync_offline_focus_rpc_payload(uuid,uuid,uuid,text,jsonb,jsonb)']) AS s)), 'policies', (SELECT jsonb_object_agg(polname, jsonb_build_array(polcmd::text, polpermissive, (SELECT jsonb_agg(r.rolname ORDER BY r.rolname) FROM pg_roles r WHERE r.oid=ANY(polroles)), pg_get_expr(polqual,polrelid),pg_get_expr(polwithcheck,polrelid))) FROM pg_policy WHERE polrelid='public.focus_sessions'::regclass AND polname IN ('focus_session_legacy_insert', 'focus_session_legacy_update', 'focus_session_legacy_delete')), 'trigger', (SELECT jsonb_build_array(pg_get_triggerdef(oid), tgenabled) FROM pg_trigger WHERE tgrelid='public.focus_sessions'::regclass AND tgname='trg_focus_sessions_updated_at')) INTO v_catalog;
  IF v_catalog IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION 'Focus revision rollback did not restore the reviewed definitions';
  END IF;
END;
$rollback$;
COMMIT;
