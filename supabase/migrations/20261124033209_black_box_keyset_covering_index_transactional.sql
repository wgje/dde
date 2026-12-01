set local lock_timeout = '5s';
set local statement_timeout = '30s';
create index if not exists idx_black_box_entries_user_updated_id
  on public.black_box_entries (user_id, updated_at, id);
comment on index public.idx_black_box_entries_user_updated_id is 'Black Box user-scoped keyset pagination and watermark lookup index.';
notify pgrst, 'reload schema';