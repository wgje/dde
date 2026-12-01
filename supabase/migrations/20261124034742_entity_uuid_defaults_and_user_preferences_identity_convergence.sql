set local lock_timeout = '5s';
set local statement_timeout = '30s';

lock table public.user_preferences in share row exclusive mode;
do $$ declare v_collisions bigint; begin
  select count(*) into v_collisions from public.user_preferences p
  where p.id is distinct from p.user_id
    and exists(select 1 from public.user_preferences c where c.id=p.user_id);
  if v_collisions>0 then raise exception 'user_preferences identity rewrite has primary-key collisions: %',v_collisions; end if;
end $$;
update public.user_preferences set id=user_id where id is distinct from user_id;
do $$ declare v_mismatched bigint; begin
  select count(*) into v_mismatched from public.user_preferences where id is distinct from user_id;
  if v_mismatched>0 then raise exception 'user_preferences identity rewrite left mismatched rows: %',v_mismatched; end if;
end $$;

alter table public.projects alter column id drop default;
alter table public.tasks alter column id drop default;
alter table public.connections alter column id drop default;
alter table public.user_preferences alter column id drop default;
notify pgrst,'reload schema';