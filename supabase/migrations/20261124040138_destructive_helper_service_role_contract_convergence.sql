revoke all on function public.safe_delete_tasks(uuid[],uuid) from public,anon,authenticated;
revoke all on function public.purge_tasks_v2(uuid,uuid[]) from public,anon,authenticated;
grant execute on function public.safe_delete_tasks(uuid[],uuid) to service_role;
grant execute on function public.purge_tasks_v2(uuid,uuid[]) to service_role;
comment on function public.safe_delete_tasks(uuid[],uuid) is 'Internal soft-delete circuit-breaker helper; authenticated clients must use sync_delete_tasks(JSONB).';
comment on function public.purge_tasks_v2(uuid,uuid[]) is 'Service-only legacy purge helper; authenticated clients must use sync_delete_tasks(JSONB).';
notify pgrst,'reload schema';