REVOKE ALL ON FUNCTION public.safe_delete_tasks(uuid[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_tasks_v2(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.safe_delete_tasks(uuid[], uuid) IS
  'Owner-only legacy soft-delete helper; sync_delete_tasks is the Data API entry point.';
COMMENT ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) IS
  'Owner-only legacy purge compatibility helper retained for diagnostics.';

NOTIFY pgrst, 'reload schema';