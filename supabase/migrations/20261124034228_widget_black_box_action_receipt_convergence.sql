set local lock_timeout = '5s';
set local statement_timeout = '30s';
create table if not exists public.widget_black_box_action_receipts (
  device_id uuid not null references public.widget_devices(id) on delete cascade,
  operation_id uuid not null,
  user_id uuid not null,
  entry_id uuid not null,
  action text not null check(action in ('read','complete')),
  origin_binding_generation integer not null check(origin_binding_generation>=1),
  canonical_response jsonb not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default(now()+interval '30 days'),
  primary key(device_id,operation_id),
  unique(operation_id),
  check(expires_at>created_at)
);
create index if not exists idx_widget_black_box_action_receipts_retention
  on public.widget_black_box_action_receipts(expires_at,device_id,operation_id);
alter table public.widget_black_box_action_receipts enable row level security;
alter table public.widget_black_box_action_receipts force row level security;
revoke all on table public.widget_black_box_action_receipts from public,anon,authenticated,service_role;

create or replace function public.apply_widget_black_box_action(
  p_user_id uuid,p_device_id uuid,p_entry_id uuid,p_action text,p_origin_binding_generation integer,p_operation_id uuid default null
) returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  v_now timestamptz; v_device public.widget_devices%rowtype; v_receipt public.widget_black_box_action_receipts%rowtype;
  v_entry public.black_box_entries%rowtype; v_result jsonb;
begin
  if p_user_id is null or p_device_id is null or p_entry_id is null then return pg_catalog.jsonb_build_object('ok',false,'status',400,'code','INVALID_REQUEST','error','userId, deviceId, and entryId are required'); end if;
  if p_action is distinct from 'read' and p_action is distinct from 'complete' then return pg_catalog.jsonb_build_object('ok',false,'status',400,'code','INVALID_ACTION','error','action must be read or complete'); end if;
  if p_origin_binding_generation is null or p_origin_binding_generation<1 then return pg_catalog.jsonb_build_object('ok',false,'status',400,'code','INVALID_BINDING_GENERATION','error','originBindingGeneration must be a positive integer'); end if;
  select devices.* into v_device from public.widget_devices as devices where devices.id=p_device_id for update of devices;
  if not found then return pg_catalog.jsonb_build_object('ok',false,'status',401,'code','TOKEN_INVALID','error','Widget device does not exist'); end if;
  if p_operation_id is not null then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_operation_id::text,0));
    v_now:=pg_catalog.clock_timestamp();
    delete from public.widget_black_box_action_receipts as receipts where receipts.operation_id=p_operation_id and receipts.expires_at<=v_now;
    select receipts.* into v_receipt from public.widget_black_box_action_receipts as receipts where receipts.operation_id=p_operation_id for update of receipts;
    if found then
      if v_device.user_id is distinct from p_user_id or v_receipt.device_id is distinct from p_device_id or v_receipt.user_id is distinct from p_user_id
         or v_receipt.entry_id is distinct from p_entry_id or v_receipt.action is distinct from p_action or v_receipt.origin_binding_generation is distinct from p_origin_binding_generation
      then return pg_catalog.jsonb_build_object('ok',false,'status',409,'code','OPERATION_ID_CONFLICT','error','operationId is already bound to a different Widget action'); end if;
      return v_receipt.canonical_response;
    end if;
  end if;
  v_now:=pg_catalog.clock_timestamp();
  if v_device.user_id is distinct from p_user_id then return pg_catalog.jsonb_build_object('ok',false,'status',401,'code','BINDING_MISMATCH','error','Widget device belongs to another user'); end if;
  if v_device.revoked_at is not null then return pg_catalog.jsonb_build_object('ok',false,'status',401,'code','DEVICE_REVOKED','error','Widget binding has been revoked'); end if;
  if v_device.expires_at<=v_now then return pg_catalog.jsonb_build_object('ok',false,'status',401,'code','TOKEN_EXPIRED','error','Widget token has expired'); end if;
  if v_device.binding_generation is distinct from p_origin_binding_generation then return pg_catalog.jsonb_build_object('ok',false,'status',409,'code','BINDING_GENERATION_MISMATCH','error','Widget action originated from a stale binding generation'); end if;
  if p_action='read' then
    update public.black_box_entries as entries set is_read=true where entries.id=p_entry_id and entries.user_id=p_user_id and entries.deleted_at is null returning entries.* into v_entry;
  else
    update public.black_box_entries as entries set is_completed=true,completed_at=coalesce(entries.completed_at,v_now) where entries.id=p_entry_id and entries.user_id=p_user_id and entries.deleted_at is null returning entries.* into v_entry;
  end if;
  if not found then return pg_catalog.jsonb_build_object('ok',false,'status',404,'code','ENTRY_NOT_FOUND','error','Black box entry not found for user'); end if;
  v_result:=pg_catalog.jsonb_build_object('ok',true,'entryId',v_entry.id,'action',p_action,'isRead',v_entry.is_read,'isCompleted',v_entry.is_completed,'completedAt',v_entry.completed_at,'snoozeUntil',v_entry.snooze_until,'updatedAt',v_entry.updated_at);
  if p_operation_id is not null then
    insert into public.widget_black_box_action_receipts(device_id,operation_id,user_id,entry_id,action,origin_binding_generation,canonical_response,created_at,expires_at)
    values(p_device_id,p_operation_id,p_user_id,p_entry_id,p_action,p_origin_binding_generation,v_result,v_now,v_now+interval '30 days');
  end if;
  return v_result;
end;
$$;
comment on function public.apply_widget_black_box_action(uuid,uuid,uuid,text,integer,uuid) is 'Atomically applies or replays one owner-bound Widget Gate black-box action.';
revoke all on function public.apply_widget_black_box_action(uuid,uuid,uuid,text,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function public.apply_widget_black_box_action(uuid,uuid,uuid,text,integer,uuid) to service_role;
notify pgrst,'reload schema';