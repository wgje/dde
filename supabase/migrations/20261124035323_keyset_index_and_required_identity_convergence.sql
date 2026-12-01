set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$ begin
  if exists(select 1 from public.black_box_entries where user_id is null) then raise exception 'black_box_entries contains null user_id'; end if;
  if exists(select 1 from public.transcription_usage where user_id is null) then raise exception 'transcription_usage contains null user_id'; end if;
  if exists(select 1 from public.tasks where created_at is null) then raise exception 'tasks contains null created_at'; end if;
end $$;
alter table public.black_box_entries alter column user_id set not null;
alter table public.transcription_usage alter column user_id set not null;
alter table public.tasks alter column created_at set not null;

create index if not exists idx_task_tombstones_project_deleted_task on public.task_tombstones(project_id,deleted_at,task_id);
create index if not exists idx_routine_tasks_user_updated_id on public.routine_tasks(user_id,updated_at,id);
create index if not exists idx_tasks_created_at_id on public.tasks(created_at,id);
create index if not exists idx_projects_owner_updated_id on public.projects(owner_id,updated_at,id);
create index if not exists idx_widget_notify_events_retention on public.widget_notify_events(processed_at,webhook_id);
create index if not exists idx_widget_request_rate_limits_retention on public.widget_request_rate_limits(updated_at,scope_type,scope_key);
notify pgrst,'reload schema';