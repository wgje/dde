-- RLS policies for tasks, connections, and task tombstones use
-- user_is_project_owner(project_id). The helper must not treat a soft-deleted
-- project as writable. SECURITY DEFINER and the existing ACL are preserved.

CREATE OR REPLACE FUNCTION public.user_is_project_owner(p_project_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND p.owner_id = public.current_user_id()
      AND p.deleted_at IS NULL
  )
$$;

COMMENT ON FUNCTION public.user_is_project_owner(uuid) IS
  'True only for the current owner of an active (not soft-deleted) project.';
