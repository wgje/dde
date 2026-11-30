-- Prevent direct hard-delete paths from bypassing attachment retirement/outbox.
-- User-facing delete flows must use the owner-scoped sync/purge RPCs.

DROP POLICY IF EXISTS "owner delete" ON public.projects;
DROP POLICY IF EXISTS projects_delete_optimized ON public.projects;
DROP POLICY IF EXISTS projects_owner_delete ON public.projects;
DROP POLICY IF EXISTS "tasks owner delete" ON public.tasks;
DROP POLICY IF EXISTS tasks_delete_optimized ON public.tasks;
DROP POLICY IF EXISTS tasks_owner_delete ON public.tasks;
REVOKE DELETE ON TABLE public.projects, public.tasks FROM PUBLIC, anon, authenticated;
