-- Retire widget instances whose device was revoked or whose registration expired.
-- The established 30-day operational retention bounded notify events and rate-limit
-- rows only; dead device instances stayed active forever and inflated active lookups.
-- Re-registering the same device + host instance resets uninstalled_at in the
-- widget register RPC, so retirement is reversible by a legitimate rebind.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.cleanup_widget_operational_state(
  p_retention interval default interval '30 days',
  p_batch_size integer default 5000
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_notify_events_deleted integer := 0;
  v_rate_limits_deleted integer := 0;
  v_widget_instances_retired integer := 0;
  v_result jsonb;
begin
  if p_retention is null
    or p_retention < interval '1 day'
    or p_retention > interval '365 days'
  then
    raise exception 'widget retention must be between 1 and 365 days'
      using errcode = '22023';
  end if;

  if p_batch_size is null or p_batch_size < 1 or p_batch_size > 10000 then
    raise exception 'widget retention batch size must be between 1 and 10000'
      using errcode = '22023';
  end if;

  with expired_events as materialized (
    select events.ctid as row_ctid
    from public.widget_notify_events as events
    where events.processed_at < v_now - p_retention
    order by events.processed_at, events.webhook_id
    for update of events skip locked
    limit p_batch_size
  ),
  deleted as (
    delete from public.widget_notify_events as events
    where events.ctid in (select row_ctid from expired_events)
    returning 1
  )
  select count(*)::integer into v_notify_events_deleted from deleted;

  with expired_limits as materialized (
    select limits.ctid as row_ctid
    from public.widget_request_rate_limits as limits
    where limits.updated_at < v_now - p_retention
      and (limits.blocked_until is null or limits.blocked_until <= v_now)
    order by limits.updated_at, limits.scope_type, limits.scope_key
    for update of limits skip locked
    limit p_batch_size
  ),
  deleted as (
    delete from public.widget_request_rate_limits as limits
    where limits.ctid in (select row_ctid from expired_limits)
    returning 1
  )
  select count(*)::integer into v_rate_limits_deleted from deleted;

  with dead_instances as materialized (
    select instance.ctid as row_ctid
    from public.widget_instances as instance
    join public.widget_devices as device on device.id = instance.device_id
    where instance.uninstalled_at is null
      and (device.revoked_at is not null or device.expires_at <= v_now)
    order by instance.updated_at, instance.id
    for update of instance skip locked
    limit p_batch_size
  ),
  retired as (
    update public.widget_instances as instance
       set uninstalled_at = v_now,
           updated_at = v_now
      from dead_instances
     where instance.ctid = dead_instances.row_ctid
    returning 1
  )
  select count(*)::integer into v_widget_instances_retired from retired;

  v_result := pg_catalog.jsonb_build_object(
    'widget_notify_events_deleted', v_notify_events_deleted,
    'widget_request_rate_limits_deleted', v_rate_limits_deleted,
    'widget_instances_retired', v_widget_instances_retired,
    'retention_seconds', extract(epoch from p_retention)::bigint,
    'batch_limit', p_batch_size,
    'cleanup_time', v_now
  );

  if v_notify_events_deleted + v_rate_limits_deleted + v_widget_instances_retired > 0 then
    insert into public.cleanup_logs(type, details, created_at)
    values ('widget_operational_retention', v_result, v_now);
  end if;

  return v_result;
end;
$$;

comment on function public.cleanup_widget_operational_state(interval, integer) is
  'Deletes bounded Widget operational state, retires instances owned by revoked or expired devices, and is callable only by the database owner/pg_cron.';

revoke all on function public.cleanup_widget_operational_state(interval, integer) from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';
