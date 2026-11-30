-- Rebuild authenticated/public grants for core entity tables from zero.
-- RLS does not constrain TRUNCATE, REFERENCES, TRIGGER, or MAINTAIN privileges.
REVOKE ALL ON TABLE
  public.black_box_entries,
  public.connection_tombstones,
  public.connections,
  public.projects,
  public.task_tombstones,
  public.tasks,
  public.user_preferences
FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.black_box_entries, public.connections, public.user_preferences
TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.projects, public.tasks TO authenticated;
GRANT SELECT, INSERT ON TABLE
  public.task_tombstones, public.connection_tombstones
TO authenticated;
