-- Retire the legacy service-role attachment mutation entry points that bypass
-- the retirement/outbox protocol. The reviewed sync_delete_tasks path runs as
-- the postgres-owned SECURITY DEFINER wrapper, so the owner retains EXECUTE and
-- the client continues through sync_delete_tasks only.

REVOKE ALL ON FUNCTION public.purge_tasks(uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_tasks_v2(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_tasks_v3(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_deleted_attachments(integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.append_task_attachment(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.remove_task_attachment(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.safe_delete_tasks(uuid[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.purge_tasks(uuid[]) IS
  'Retired direct purge helper; use sync_delete_tasks.';
COMMENT ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) IS
  'Retired direct purge helper; use sync_delete_tasks.';
COMMENT ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) IS
  'Owner-only purge helper used by sync_delete_tasks; direct service-role calls are retired.';
COMMENT ON FUNCTION public.cleanup_deleted_attachments(integer) IS
  'Retired direct attachment cleanup helper; use the cleanup-attachments worker and outbox.';
COMMENT ON FUNCTION public.append_task_attachment(uuid, jsonb) IS
  'Retired direct attachment mutation helper; use the guarded sync path.';
COMMENT ON FUNCTION public.remove_task_attachment(uuid, text) IS
  'Retired direct attachment mutation helper; use the guarded sync path.';
COMMENT ON FUNCTION public.safe_delete_tasks(uuid[], uuid) IS
  'Owner-only soft-delete helper used by sync_delete_tasks; direct service-role calls are retired.';

NOTIFY pgrst, 'reload schema';
