revoke all on function public.current_user_id() from public,anon,authenticated,service_role;
revoke all on function public.user_accessible_project_ids() from public,anon,authenticated,service_role;
grant execute on function public.current_user_id() to authenticated,service_role;
grant execute on function public.user_accessible_project_ids() to authenticated,service_role;
notify pgrst,'reload schema';