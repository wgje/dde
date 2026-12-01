set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.sync_upsert_user_preferences(payload jsonb)
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','extensions','pg_temp'
as $$
declare
  v_user uuid := auth.uid();
  v_op_id uuid := (payload->>'operation_id')::uuid;
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_log_existing record;
begin
  perform set_config('app.payload_digest',v_payload_digest,true);
  if v_user is not null and v_op_id is not null then
    select user_id,payload_digest,result_payload,status,reject_reason into v_log_existing
    from public.sync_operation_log where operation_id=v_op_id;
    if found then
      if v_log_existing.user_id is distinct from v_user then
        return jsonb_build_object('status','unauthorized','reason','operation_id owned by other user');
      end if;
      if v_log_existing.payload_digest is not null and v_log_existing.payload_digest is distinct from v_payload_digest then
        return jsonb_build_object('status','unauthorized','reason','operation_id_payload_mismatch','operation_id',v_op_id,'existing_payload_digest',v_log_existing.payload_digest,'payload_digest',v_payload_digest);
      end if;
      return coalesce(v_log_existing.result_payload,jsonb_build_object('status',v_log_existing.status,'reason',v_log_existing.reject_reason));
    end if;
  end if;
  return public.sync_upsert_user_preferences__unguarded_20260628(payload);
end;
$$;

create or replace function public.sync_upsert_focus_session(payload jsonb)
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','extensions','pg_temp'
as $$
declare
  v_user uuid := auth.uid();
  v_op_id uuid := (payload->>'operation_id')::uuid;
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_log_existing record;
begin
  perform set_config('app.payload_digest',v_payload_digest,true);
  if v_user is not null and v_op_id is not null then
    select user_id,payload_digest,result_payload,status,reject_reason into v_log_existing
    from public.sync_operation_log where operation_id=v_op_id;
    if found then
      if v_log_existing.user_id is distinct from v_user then
        return jsonb_build_object('status','unauthorized','reason','operation_id owned by other user');
      end if;
      if v_log_existing.payload_digest is not null and v_log_existing.payload_digest is distinct from v_payload_digest then
        return jsonb_build_object('status','unauthorized','reason','operation_id_payload_mismatch','operation_id',v_op_id,'existing_payload_digest',v_log_existing.payload_digest,'payload_digest',v_payload_digest);
      end if;
      return coalesce(v_log_existing.result_payload,jsonb_build_object('status',v_log_existing.status,'reason',v_log_existing.reject_reason));
    end if;
  end if;
  return public.sync_upsert_focus_session__unguarded_20260628(payload);
end;
$$;

create or replace function public.sync_upsert_routine_task(payload jsonb)
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','extensions','pg_temp'
as $$
declare
  v_user uuid := auth.uid();
  v_op_id uuid := (payload->>'operation_id')::uuid;
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_log_existing record;
begin
  perform set_config('app.payload_digest',v_payload_digest,true);
  if v_user is not null and v_op_id is not null then
    select user_id,payload_digest,result_payload,status,reject_reason into v_log_existing
    from public.sync_operation_log where operation_id=v_op_id;
    if found then
      if v_log_existing.user_id is distinct from v_user then
        return jsonb_build_object('status','unauthorized','reason','operation_id owned by other user');
      end if;
      if v_log_existing.payload_digest is not null and v_log_existing.payload_digest is distinct from v_payload_digest then
        return jsonb_build_object('status','unauthorized','reason','operation_id_payload_mismatch','operation_id',v_op_id,'existing_payload_digest',v_log_existing.payload_digest,'payload_digest',v_payload_digest);
      end if;
      return coalesce(v_log_existing.result_payload,jsonb_build_object('status',v_log_existing.status,'reason',v_log_existing.reject_reason));
    end if;
  end if;
  return public.sync_upsert_routine_task__unguarded_20260628(payload);
end;
$$;

revoke all on function public.sync_upsert_user_preferences(jsonb) from public,anon;
revoke all on function public.sync_upsert_focus_session(jsonb) from public,anon;
revoke all on function public.sync_upsert_routine_task(jsonb) from public,anon;
grant execute on function public.sync_upsert_user_preferences(jsonb) to authenticated;
grant execute on function public.sync_upsert_focus_session(jsonb) to authenticated;
grant execute on function public.sync_upsert_routine_task(jsonb) to authenticated;
comment on function public.sync_upsert_user_preferences(jsonb) is 'Operation-id and payload-digest guarded user preference upsert.';
comment on function public.sync_upsert_focus_session(jsonb) is 'Operation-id and payload-digest guarded focus session upsert.';
comment on function public.sync_upsert_routine_task(jsonb) is 'Operation-id and payload-digest guarded routine task upsert.';

revoke insert,update,delete,truncate,references,trigger on table public.active_connections from authenticated;
grant select on table public.active_connections to authenticated;
notify pgrst, 'reload schema';