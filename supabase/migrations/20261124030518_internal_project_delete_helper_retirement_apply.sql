REVOKE ALL ON FUNCTION public.soft_delete_project(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.soft_delete_project(uuid) IS
  'Owner-only project deletion helper; authenticated clients use sync_delete_project.';

NOTIFY pgrst, 'reload schema';