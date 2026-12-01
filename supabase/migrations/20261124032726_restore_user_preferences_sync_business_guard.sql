set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.sync_upsert_user_preferences(payload jsonb)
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
  v_base_updated_at timestamptz := nullif(payload->>'base_updated_at','')::timestamptz;
  v_preferences jsonb := coalesce(payload->'preferences','{}'::jsonb);
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_min_protocol integer;
  v_min_epoch bigint;
  v_log_existing record;
  v_existing_preferences record;
  v_result jsonb;
  v_written_updated timestamptz;
begin
  if v_user is null then return jsonb_build_object('status','unauthorized','reason','no auth'); end if;
  if v_op_id is null or v_target_user is null or v_target_user is distinct from v_user then
    return jsonb_build_object('status','unauthorized','reason','missing_or_mismatched_user');
  end if;
  if jsonb_typeof(v_preferences) is distinct from 'object' then
    return jsonb_build_object('status','unauthorized','reason','invalid_preferences');
  end if;
  perform pg_advisory_xact_lock(hashtext('sync_upsert_user_preferences'),hashtext(v_target_user::text));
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
    values(v_op_id,v_user,'user-preferences',v_target_user,'client-version-rejected',v_result->>'reason',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  select updated_at into v_existing_preferences from public.user_preferences where user_id=v_target_user for update;
  if found and (v_base_updated_at is null or v_existing_preferences.updated_at > v_base_updated_at + interval '1 second') then
    v_result := jsonb_build_object('status','remote-newer','remote_updated_at',v_existing_preferences.updated_at,'reason',case when v_base_updated_at is null then 'missing_base_updated_at' else 'remote_updated_at_after_base' end);
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'user-preferences',v_target_user,'remote-newer',v_result->>'reason',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  insert into public.user_preferences as prefs(id,user_id,theme,layout_direction,floating_window_pref,color_mode,auto_resolve_conflicts,local_backup_enabled,local_backup_interval_ms,last_backup_proof_at,focus_preferences,updated_at)
  values(v_target_user,v_target_user,coalesce(nullif(v_preferences->>'theme',''),'default'),coalesce(nullif(v_preferences->>'layout_direction',''),'ltr'),coalesce(nullif(v_preferences->>'floating_window_pref',''),'auto'),coalesce(nullif(v_preferences->>'color_mode',''),'system'),coalesce((v_preferences->>'auto_resolve_conflicts')::boolean,true),coalesce((v_preferences->>'local_backup_enabled')::boolean,false),coalesce((v_preferences->>'local_backup_interval_ms')::integer,3600000),nullif(v_preferences->>'last_backup_proof_at','')::timestamptz,case when v_preferences ? 'focus_preferences' then v_preferences->'focus_preferences' else '{"gateEnabled":true,"strataEnabled":true,"blackBoxEnabled":true,"maxSnoozePerDay":3}'::jsonb end,now())
  on conflict(user_id) do update set
    theme=case when v_preferences ? 'theme' then excluded.theme else prefs.theme end,
    layout_direction=case when v_preferences ? 'layout_direction' then excluded.layout_direction else prefs.layout_direction end,
    floating_window_pref=case when v_preferences ? 'floating_window_pref' then excluded.floating_window_pref else prefs.floating_window_pref end,
    color_mode=case when v_preferences ? 'color_mode' then excluded.color_mode else prefs.color_mode end,
    auto_resolve_conflicts=case when v_preferences ? 'auto_resolve_conflicts' then excluded.auto_resolve_conflicts else prefs.auto_resolve_conflicts end,
    local_backup_enabled=case when v_preferences ? 'local_backup_enabled' then excluded.local_backup_enabled else prefs.local_backup_enabled end,
    local_backup_interval_ms=case when v_preferences ? 'local_backup_interval_ms' then excluded.local_backup_interval_ms else prefs.local_backup_interval_ms end,
    last_backup_proof_at=case when v_preferences ? 'last_backup_proof_at' then excluded.last_backup_proof_at else prefs.last_backup_proof_at end,
    focus_preferences=case when v_preferences ? 'focus_preferences' then excluded.focus_preferences else prefs.focus_preferences end,
    updated_at=now()
  returning prefs.updated_at into v_written_updated;
  v_result := jsonb_build_object('status','applied','operation_id',v_op_id,'user_id',v_target_user,'updated_at',v_written_updated);
  insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
  values(v_op_id,v_user,'user-preferences',v_target_user,'applied',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
  return v_result;
end;
$$;

revoke all on function public.sync_upsert_user_preferences(jsonb) from public,anon;
grant execute on function public.sync_upsert_user_preferences(jsonb) to authenticated;
comment on function public.sync_upsert_user_preferences(jsonb) is 'Operation-id and payload-digest guarded user preference upsert.';
notify pgrst, 'reload schema';