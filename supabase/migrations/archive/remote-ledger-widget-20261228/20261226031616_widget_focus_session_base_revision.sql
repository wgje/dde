-- Conditional Focus snapshot writes and staged retirement of legacy table writers.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

DO $guard$
DECLARE
  v_body text;
BEGIN
  SELECT prosrc INTO v_body FROM pg_proc
  WHERE oid = to_regprocedure('public.sync_upsert_focus_session(jsonb)');
  IF v_body IS NULL OR md5(v_body) NOT IN (
    'e4d3b628b8b6cde57b36f73edd9bd7c7', -- verified production preimage
    'f06dcfb0cbd77fab18597d884b9b7dfe'  -- this migration, when reapplied
  ) THEN
    RAISE EXCEPTION 'Unexpected sync_upsert_focus_session preimage';
  END IF;
END;
$guard$;

-- Use a server-managed, strictly increasing timestamp for conditional Focus writes.
CREATE OR REPLACE FUNCTION public.advance_focus_session_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog
AS $function$
BEGIN
  NEW.updated_at := GREATEST(clock_timestamp(), OLD.updated_at + interval '1 microsecond');
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.advance_focus_session_updated_at() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS trg_focus_sessions_updated_at ON public.focus_sessions;
CREATE TRIGGER trg_focus_sessions_updated_at
  BEFORE UPDATE ON public.focus_sessions
  FOR EACH ROW EXECUTE FUNCTION public.advance_focus_session_updated_at();

-- Gate legacy writer retirement until both durable clients have been verified.
CREATE OR REPLACE FUNCTION public.focus_session_write_requires_base()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.app_config
    WHERE key = 'focus_session_require_base_revision' AND value = 'true'::jsonb
  );
$function$;

REVOKE ALL ON FUNCTION public.focus_session_write_requires_base() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.focus_session_write_requires_base() TO authenticated;

DROP POLICY IF EXISTS focus_session_legacy_insert ON public.focus_sessions;
CREATE POLICY focus_session_legacy_insert ON public.focus_sessions AS RESTRICTIVE
  FOR INSERT TO authenticated WITH CHECK (NOT public.focus_session_write_requires_base());
DROP POLICY IF EXISTS focus_session_legacy_update ON public.focus_sessions;
CREATE POLICY focus_session_legacy_update ON public.focus_sessions AS RESTRICTIVE
  FOR UPDATE TO authenticated USING (NOT public.focus_session_write_requires_base())
  WITH CHECK (NOT public.focus_session_write_requires_base());
DROP POLICY IF EXISTS focus_session_legacy_delete ON public.focus_sessions;
CREATE POLICY focus_session_legacy_delete ON public.focus_sessions AS RESTRICTIVE
  FOR DELETE TO authenticated USING (NOT public.focus_session_write_requires_base());

CREATE OR REPLACE FUNCTION public.sync_upsert_focus_session(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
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
  v_has_revision_base boolean := payload ? 'base_updated_at';
  v_has_operation_base boolean := payload ? 'base_operation_id';
  v_has_base boolean := v_has_revision_base OR v_has_operation_base;
  v_base_operation uuid;
  v_base_result jsonb;
  v_base_text text := payload->>'base_updated_at';
  v_base timestamptz;
  v_defer_reason text;
  v_require_base boolean;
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
  v_require_base := public.focus_session_write_requires_base();
  IF v_has_operation_base THEN
    IF v_has_revision_base
      OR jsonb_typeof(payload->'base_operation_id') IS DISTINCT FROM 'string'
      OR NOT pg_input_is_valid(payload->>'base_operation_id', 'uuid') THEN
      v_defer_reason := 'focus-base-revision-invalid';
    ELSE
      v_base_operation := (payload->>'base_operation_id')::uuid;
      IF v_base_operation = v_op_id THEN
        v_defer_reason := 'focus-base-revision-invalid';
      ELSE
        SELECT result_payload INTO v_base_result
        FROM public.sync_operation_log
        WHERE operation_id = v_base_operation
          AND user_id = v_user AND entity_type = 'focus-session' AND entity_id = v_session_id;
        IF NOT FOUND THEN
          -- The predecessor may arrive later. Leave this operation unclaimed.
          RETURN jsonb_build_object(
            'status', 'reconciliation-pending', 'reason', 'focus-base-operation-pending',
            'operation_id', v_op_id, 'focus_session_id', v_session_id,
            'decision', 'preserve-local-operation', 'reconciliation_required', true, 'retryable', true
          );
        END IF;
        IF v_base_result @> jsonb_build_object(
             'status', 'applied', 'operation_id', v_base_operation, 'focus_session_id', v_session_id,
             'focus_revision_committed', true, 'stale_payload', false
           )
           AND pg_input_is_valid(v_base_result->>'updated_at', 'timestamp with time zone') THEN
          v_base := (v_base_result->>'updated_at')::timestamptz;
        ELSE
          -- A stale or quarantined receipt is not an applied predecessor.
          v_defer_reason := 'focus-base-revision-changed';
        END IF;
      END IF;
    END IF;
  ELSIF v_has_revision_base AND payload->'base_updated_at' <> 'null'::jsonb THEN
    IF jsonb_typeof(payload->'base_updated_at') <> 'string'
      OR v_base_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
      OR NOT pg_input_is_valid(v_base_text, 'timestamp with time zone') THEN
      v_defer_reason := 'focus-base-revision-invalid';
    ELSE
      v_base := v_base_text::timestamptz;
    END IF;
  END IF;

  IF v_defer_reason IS NULL THEN
    IF NOT v_has_base AND v_require_base THEN
      v_defer_reason := 'focus-base-revision-required';
    ELSIF v_has_base AND v_base IS DISTINCT FROM v_existing_updated THEN
      v_defer_reason := 'focus-base-revision-changed';
    END IF;
  END IF;

  IF v_defer_reason IS NULL THEN
    if NOT v_has_base AND v_existing_owner=v_user and greatest(v_existing_updated,coalesce(v_existing_saved_at,v_existing_updated)) > greatest(v_local_updated,coalesce(v_local_saved_at,v_local_updated)) then
      v_is_stale := true; v_written_updated := v_existing_updated;
    else
      insert into public.focus_sessions as sessions(id,user_id,started_at,ended_at,session_state,updated_at)
      values(v_session_id,v_target_user,v_started_at,v_ended_at,v_session_state,
        CASE WHEN v_has_base THEN clock_timestamp() ELSE v_local_updated END)
      ON CONFLICT (id) DO UPDATE SET started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at, session_state = EXCLUDED.session_state, updated_at = EXCLUDED.updated_at
      WHERE sessions.user_id = v_user
        AND (NOT (v_has_base OR v_require_base) OR sessions.updated_at = v_base)
      RETURNING sessions.updated_at INTO v_written_updated;
      IF NOT FOUND THEN
        -- An insert outside this RPC may have won between the lookup and upsert.
        SELECT user_id, updated_at INTO v_existing_owner, v_existing_updated
        FROM public.focus_sessions WHERE id = v_session_id FOR UPDATE;
        IF v_existing_owner IS NOT NULL AND v_existing_owner IS DISTINCT FROM v_user THEN
          v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'focus_session_owned_by_other_user');
          INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id, status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, payload_digest, result_payload)
          VALUES (v_op_id, v_user, 'focus-session', v_session_id, 'unauthorized', 'focus_session_owned_by_other_user', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_payload_digest, v_result);
          RETURN v_result;
        END IF;
        v_defer_reason := 'focus-base-revision-changed';
      END IF;
    end if;
  END IF;

  IF v_defer_reason IS NOT NULL THEN
    v_result := jsonb_build_object(
      'status', 'reconciliation-pending', 'reason', v_defer_reason,
      'operation_id', v_op_id, 'focus_session_id', v_session_id,
      'updated_at', v_existing_updated, 'decision', 'preserve-local-operation',
      'reconciliation_required', true
    );
    INSERT INTO public.sync_operation_log(
      operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,
      deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload
    ) VALUES (
      v_op_id,v_user,'focus-session',v_session_id,'quarantined',v_defer_reason,v_protocol,
      v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result
    );
    RETURN v_result;
  END IF;
  v_result := jsonb_build_object('status','applied','operation_id',v_op_id,'focus_session_id',v_session_id,'updated_at',v_written_updated,'stale_payload',v_is_stale);
  IF v_has_base AND NOT v_is_stale THEN
    v_result := v_result || jsonb_build_object('focus_revision_committed', true);
  END IF;
  insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
  values(v_op_id,v_user,'focus-session',v_session_id,'applied',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
  return v_result;
end;
$$;

REVOKE ALL ON FUNCTION public.sync_upsert_focus_session(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_focus_session(jsonb) TO authenticated, service_role;

COMMIT;

