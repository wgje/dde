REVOKE ALL ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.increment_routine_completion(uuid, uuid, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.append_task_attachment(uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.remove_task_attachment(uuid, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_routine_completion(uuid, uuid, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.append_task_attachment(uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.remove_task_attachment(uuid, text) TO service_role;

COMMENT ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) IS
  'Internal task mutation helper; authenticated clients must use sync_upsert_task(JSONB).';
COMMENT ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) IS
  'Internal task purge helper; authenticated clients must use sync_delete_tasks(JSONB).';
COMMENT ON FUNCTION public.increment_routine_completion(uuid, uuid, date) IS
  'Service-only legacy helper; authenticated clients must use sync_increment_routine_completion(JSONB).';
COMMENT ON FUNCTION public.append_task_attachment(uuid, jsonb) IS
  'Service-only legacy attachment helper; authenticated clients must persist metadata through sync_upsert_task(JSONB).';
COMMENT ON FUNCTION public.remove_task_attachment(uuid, text) IS
  'Service-only legacy attachment helper; authenticated clients must use sync_upsert_task(JSONB) and the attachment cleanup outbox.';

NOTIFY pgrst, 'reload schema';