ALTER FUNCTION public.get_full_project_data(uuid) SECURITY INVOKER;
ALTER FUNCTION public.get_full_project_data(uuid) STABLE;
REVOKE ALL ON FUNCTION public.get_full_project_data(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_full_project_data(uuid) TO service_role;
COMMENT ON FUNCTION public.get_full_project_data(uuid) IS
  'Service-only legacy aggregate; clients use bounded keyset project and task reads.';
NOTIFY pgrst, 'reload schema';