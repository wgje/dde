REVOKE ALL ON FUNCTION public.is_task_tombstoned(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.is_connection_tombstoned(uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.is_task_tombstoned(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.is_connection_tombstoned(uuid) TO service_role;

COMMENT ON FUNCTION public.is_task_tombstoned(uuid) IS
  'Service-only legacy point probe; batch_get_tombstones is the bounded authenticated entry point.';
COMMENT ON FUNCTION public.is_connection_tombstoned(uuid) IS
  'Service-only legacy point probe; batch_get_tombstones is the bounded authenticated entry point.';

NOTIFY pgrst, 'reload schema';