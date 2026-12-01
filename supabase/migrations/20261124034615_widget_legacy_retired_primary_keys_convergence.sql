set local lock_timeout = '5s';
set local statement_timeout = '30s';
do $$ begin
  if not exists(select 1 from pg_constraint where conrelid='public.widget_devices_legacy_retired'::regclass and contype='p') then
    alter table public.widget_devices_legacy_retired alter column id set not null;
    alter table public.widget_devices_legacy_retired add constraint widget_devices_legacy_retired_pkey primary key using index idx_widget_devices_legacy_retired_id;
  end if;
  if not exists(select 1 from pg_constraint where conrelid='public.widget_instances_legacy_retired'::regclass and contype='p') then
    alter table public.widget_instances_legacy_retired alter column id set not null;
    alter table public.widget_instances_legacy_retired add constraint widget_instances_legacy_retired_pkey primary key using index idx_widget_instances_legacy_retired_id;
  end if;
end $$;
notify pgrst,'reload schema';