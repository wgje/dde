set local lock_timeout = '5s';
set local statement_timeout = '30s';
do $$ declare v_definition text; v_source regprocedure; begin
  v_source := to_regprocedure('public.sync_upsert_task__unguarded_20260628(jsonb)');
  if v_source is null then
    v_source := to_regprocedure('public.sync_upsert_task(jsonb)');
    if v_source is null then raise exception 'sync_upsert_task source missing'; end if;
    v_definition := pg_get_functiondef(v_source);
    if position('sync_upsert_task__unguarded_20260628' in v_definition)>0 then raise exception 'sync_upsert_task wrapper already materialized'; end if;
    execute 'alter function public.sync_upsert_task(jsonb) rename to sync_upsert_task__unguarded_20260628';
  end if;
end $$;

create or replace function public.sync_upsert_task(payload jsonb)
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','extensions','pg_temp'
as $$
declare
  v_user uuid := auth.uid();
  v_op_id uuid := nullif(payload->>'operation_id','')::uuid;
  v_task jsonb := coalesce(payload->'task','{}'::jsonb);
  v_task_id uuid := nullif(v_task->>'id','')::uuid;
  v_project_id uuid := nullif(v_task->>'project_id','')::uuid;
  v_write_intent text := coalesce(nullif(v_task->>'write_intent',''),nullif(v_task->>'writeIntent',''));
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_replay_payload_digest text := public.sync_rpc_replay_payload_digest(payload);
  v_changed_fields jsonb;
  v_replay_result jsonb;
  v_result jsonb;
  v_quarantine_id bigint;
begin
  if v_task_id is not null then perform pg_advisory_xact_lock(hashtext('sync_upsert_task'),hashtext(v_task_id::text)); end if;
  v_replay_result := public.sync_resolve_operation_replay(v_op_id,v_user,payload);
  if v_replay_result is not null then return v_replay_result; end if;
  if v_task_id is not null then v_changed_fields := public.sync_task_changed_fields(v_task_id,v_task); end if;
  if v_user is not null and v_op_id is not null and v_task_id is not null and v_project_id is not null and v_changed_fields is not null and v_write_intent is null then
    v_quarantine_id := public.record_sync_write_quarantine(v_op_id,v_user,'task',v_task_id,payload->>'client_git_sha',payload->>'client_origin','task_write_intent_required',payload);
    v_result := jsonb_build_object('status','quarantined','decision','quarantined','reason','task_write_intent_required','operation_id',v_op_id,'task_id',v_task_id,'changed_fields',v_changed_fields,'write_intent',v_write_intent,'quarantine_id',v_quarantine_id,'audit_id',null);
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,replay_payload_digest,result_payload)
    values(v_op_id,v_user,'task',v_task_id,'quarantined','task_write_intent_required',coalesce((payload->>'protocol_version')::integer,0),coalesce((payload->>'deployment_epoch')::bigint,0),payload->>'deployment_target',payload->>'client_git_sha',payload->>'client_origin',v_payload_digest,v_replay_payload_digest,v_result);
    return v_result;
  end if;
  v_result := public.sync_upsert_task__unguarded_20260628(payload);
  if v_changed_fields is not null and v_result->>'status' in ('applied','remote-newer','quarantined') then
    v_result := jsonb_set(v_result,'{changed_fields}',v_changed_fields,true);
    if v_user is not null and v_op_id is not null then update public.sync_operation_log set result_payload=v_result where operation_id=v_op_id and user_id=v_user; end if;
  end if;
  return v_result;
end;$$;

revoke all on function public.sync_upsert_task(jsonb) from public,service_role;
grant execute on function public.sync_upsert_task(jsonb) to authenticated;
revoke all on function public.batch_upsert_tasks(jsonb[],uuid) from public,anon,authenticated,service_role;
comment on function public.sync_upsert_task(jsonb) is 'Replay-stable task upsert that quarantines existing-row writes without an explicit write intent.';
notify pgrst,'reload schema';