-- Additive readback for clients that understand the restore frontier.
CREATE OR REPLACE FUNCTION public.sync_pull_offline_projections_v2()
RETURNS TABLE (
  entity_type TEXT, entity_id UUID, fields JSONB, field_versions JSONB,
  tombstone JSONB, updated_at TIMESTAMPTZ, restore_version JSONB, user_id UUID
)
LANGUAGE sql SECURITY INVOKER STABLE SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT p.entity_type, p.entity_id, p.fields, p.field_versions,
    p.tombstone, p.updated_at, p.restore_version, p.user_id
  FROM public.sync_command_projection AS p
  WHERE p.user_id = (SELECT auth.uid())
  ORDER BY p.entity_type, p.entity_id;
$function$;

REVOKE ALL ON FUNCTION public.sync_pull_offline_projections_v2() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sync_pull_offline_projections_v2() TO authenticated;

NOTIFY pgrst, 'reload schema';
