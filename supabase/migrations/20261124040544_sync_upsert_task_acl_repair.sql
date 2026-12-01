revoke all on function public.sync_upsert_task(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.sync_upsert_task__unguarded_20260628(jsonb) from public,anon,authenticated,service_role;
grant execute on function public.sync_upsert_task(jsonb) to authenticated;
notify pgrst,'reload schema';