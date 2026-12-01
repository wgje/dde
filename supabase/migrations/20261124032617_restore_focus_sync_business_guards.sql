set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.sync_upsert_focus_session(payload jsonb)
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','extensions','pg_temp'
as $$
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
begin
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
    on conflict(id) do update set started_at=excluded.started_at,ended_at=excluded.ended_at,session_state=excluded.session_state,updated_at=excluded.updated_at
    returning sessions.updated_at into v_written_updated;
  end if;
  v_result := jsonb_build_object('status','applied','operation_id',v_op_id,'focus_session_id',v_session_id,'updated_at',v_written_updated,'stale_payload',v_is_stale);
  insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
  values(v_op_id,v_user,'focus-session',v_session_id,'applied',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
  return v_result;
end;
$$;

create or replace function public.sync_upsert_routine_task(payload jsonb)
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','extensions','pg_temp'
as $$
declare
  v_user uuid := auth.uid();
  v_op_id uuid := (payload->>'operation_id')::uuid;
  v_protocol integer := coalesce((payload->>'protocol_version')::integer,0);
  v_client_epoch bigint := coalesce((payload->>'deployment_epoch')::bigint,0);
  v_deployment_target text := payload->>'deployment_target';
  v_client_git text := payload->>'client_git_sha';
  v_client_origin text := payload->>'client_origin';
  v_target_user uuid := (payload->>'user_id')::uuid;
  v_task jsonb := coalesce(payload->'routine_task','{}'::jsonb);
  v_task_id uuid := (v_task->>'id')::uuid;
  v_title text := nullif(v_task->>'title','');
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_min_protocol integer; v_min_epoch bigint; v_log_existing record; v_result jsonb;
  v_max_times_per_day integer; v_is_enabled boolean; v_local_updated_text text; v_local_updated timestamptz;
  v_existing_owner uuid; v_existing_updated timestamptz; v_written_updated timestamptz; v_is_stale boolean := false;
begin
  if v_user is null then return jsonb_build_object('status','unauthorized','reason','no auth'); end if;
  if v_op_id is null or v_task_id is null or v_target_user is null or v_target_user is distinct from v_user then
    return jsonb_build_object('status','unauthorized','reason','missing_or_mismatched_user');
  end if;
  if v_title is null then return jsonb_build_object('status','unauthorized','reason','invalid_routine_task'); end if;
  v_max_times_per_day := coalesce((v_task->>'max_times_per_day')::integer,1);
  v_is_enabled := coalesce((v_task->>'is_enabled')::boolean,true);
  v_local_updated_text := nullif(v_task->>'updated_at','');
  v_local_updated := coalesce(v_local_updated_text::timestamptz,now());
  perform pg_advisory_xact_lock(hashtext('sync_upsert_routine_task'),hashtext(v_task_id::text));
  perform set_config('app.payload_digest',v_payload_digest,true);
  select user_id,payload_digest,result_payload,status,reject_reason into v_log_existing from public.sync_operation_log where operation_id=v_op_id;
  if found then
    if v_log_existing.user_id <> v_user then return jsonb_build_object('status','unauthorized','reason','operation_id owned by other user'); end if;
    if v_log_existing.payload_digest is not null and v_log_existing.payload_digest is distinct from v_payload_digest then return jsonb_build_object('status','unauthorized','reason','operation_id_payload_mismatch','operation_id',v_op_id,'existing_payload_digest',v_log_existing.payload_digest,'payload_digest',v_payload_digest); end if;
    return coalesce(v_log_existing.result_payload,jsonb_build_object('status',v_log_existing.status,'reason',v_log_existing.reject_reason));
  end if;
  select min_protocol_version,deployment_epoch into v_min_protocol,v_min_epoch from public.sync_protocol_state where scope='global';
  if v_protocol < coalesce(v_min_protocol,1) or v_client_epoch < coalesce(v_min_epoch,0) then
    v_result := jsonb_build_object('status','client-version-rejected','reason',case when v_protocol < coalesce(v_min_protocol,1) then 'protocol_version_below_min' else 'deployment_epoch_below_min' end,'minProtocolVersion',v_min_protocol,'deploymentEpoch',coalesce(v_min_epoch,0));
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'routine-task',v_task_id,'client-version-rejected',v_result->>'reason',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  select user_id,updated_at into v_existing_owner,v_existing_updated from public.routine_tasks where id=v_task_id for update;
  if v_existing_owner is not null and v_existing_owner is distinct from v_user then
    v_result := jsonb_build_object('status','unauthorized','reason','routine_task_owned_by_other_user');
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'routine-task',v_task_id,'unauthorized','routine_task_owned_by_other_user',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  if v_existing_owner=v_user and (v_local_updated_text is null or v_existing_updated > v_local_updated) then
    v_is_stale := true; v_written_updated := v_existing_updated;
  else
    insert into public.routine_tasks as tasks(id,user_id,title,max_times_per_day,is_enabled,updated_at)
    values(v_task_id,v_target_user,v_title,v_max_times_per_day,v_is_enabled,v_local_updated)
    on conflict(id) do update set title=excluded.title,max_times_per_day=excluded.max_times_per_day,is_enabled=excluded.is_enabled,updated_at=excluded.updated_at
    returning tasks.updated_at into v_written_updated;
  end if;
  v_result := jsonb_build_object('status','applied','operation_id',v_op_id,'routine_task_id',v_task_id,'updated_at',v_written_updated,'stale_payload',v_is_stale);
  insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
  values(v_op_id,v_user,'routine-task',v_task_id,'applied',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
  return v_result;
end;
$$;

revoke all on function public.sync_upsert_focus_session(jsonb) from public,anon;
revoke all on function public.sync_upsert_routine_task(jsonb) from public,anon;
grant execute on function public.sync_upsert_focus_session(jsonb) to authenticated;
grant execute on function public.sync_upsert_routine_task(jsonb) to authenticated;
comment on function public.sync_upsert_focus_session(jsonb) is 'Operation-id and payload-digest guarded focus session upsert.';
comment on function public.sync_upsert_routine_task(jsonb) is 'Operation-id and payload-digest guarded routine task upsert.';
notify pgrst, 'reload schema';