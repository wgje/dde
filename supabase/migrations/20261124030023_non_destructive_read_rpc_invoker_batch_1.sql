ALTER FUNCTION public.get_project_sync_watermark(uuid) SECURITY INVOKER;
ALTER FUNCTION public.get_user_projects_watermark() SECURITY INVOKER;
ALTER FUNCTION public.get_black_box_sync_watermark() SECURITY INVOKER;
ALTER FUNCTION public.get_accessible_project_probe(uuid) SECURITY INVOKER;
ALTER FUNCTION public.get_accessible_project_probe(uuid) STABLE;
ALTER FUNCTION public.get_resume_recovery_probe(uuid) SECURITY INVOKER;
ALTER FUNCTION public.get_resume_recovery_probe(uuid) STABLE;
ALTER FUNCTION public.batch_get_tombstones(uuid[]) SECURITY INVOKER;
ALTER FUNCTION public.batch_get_tombstones(uuid[]) STABLE;