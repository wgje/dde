set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.external_source_links
  add column if not exists operation_id uuid;

create unique index if not exists external_source_links_operation_id_unique_idx
  on public.external_source_links (operation_id)
  where operation_id is not null;

comment on column public.external_source_links.operation_id is
  'Client-generated idempotency key for the latest local-first external source link sync operation.';

create or replace function public.prevent_external_source_links_stale_write()
returns trigger language plpgsql security definer
set search_path to 'pg_catalog','public'
as $$
begin
  if tg_op <> 'UPDATE' then return new; end if;
  if old.operation_id is not null and new.operation_id = old.operation_id then
    if row(old.id,old.user_id,old.task_id,old.source_type,old.target_id,old.uri,old.label,old.hpath,old.role,old.sort_order,old.deleted_at,old.created_at,old.updated_at)
       is distinct from
       row(new.id,new.user_id,new.task_id,new.source_type,new.target_id,new.uri,new.label,new.hpath,new.role,new.sort_order,new.deleted_at,new.created_at,new.updated_at)
    then
      raise exception 'external_source_links operation replay payload mismatch' using errcode='22023';
    end if;
    return old;
  end if;
  if old.updated_at is not null and new.updated_at is not null and old.updated_at > new.updated_at + interval '1 second' then return old; end if;
  if old.deleted_at is not null and new.deleted_at is null and old.updated_at is not null and new.updated_at is not null
     and old.updated_at >= new.updated_at - interval '1 second' then return old; end if;
  return new;
end;
$$;

revoke all on function public.prevent_external_source_links_stale_write() from public,anon,authenticated;

drop policy if exists external_source_links_owner_update on public.external_source_links;
create policy external_source_links_owner_update on public.external_source_links
  for update to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.tasks task_row
      join public.projects project_row on project_row.id = task_row.project_id
      where task_row.id = external_source_links.task_id
        and project_row.owner_id = (select auth.uid())
    )
  )
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.tasks task_row
      join public.projects project_row on project_row.id = task_row.project_id
      where task_row.id = external_source_links.task_id
        and project_row.owner_id = (select auth.uid())
    )
  );

create index if not exists idx_quarantined_files_quarantined_by
  on public.quarantined_files (quarantined_by);

notify pgrst, 'reload schema';