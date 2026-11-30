CREATE OR REPLACE FUNCTION public.cleanup_old_deleted_connections()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT integer := 5000;
  v_deleted_count integer := 0;
BEGIN
  WITH expired_connections AS MATERIALIZED (
    SELECT connections.id AS connection_id, connections.project_id
    FROM public.connections AS connections
    WHERE connections.deleted_at IS NOT NULL
      AND connections.deleted_at < now() - interval '30 days'
    ORDER BY connections.deleted_at ASC, connections.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF connections SKIP LOCKED
  ),
  connection_tombstone_rows AS (
    INSERT INTO public.connection_tombstones (
      connection_id, project_id, deleted_at, deleted_by
    )
    SELECT connections.connection_id, connections.project_id, now(), NULL
    FROM expired_connections AS connections
    ON CONFLICT (connection_id)
    DO UPDATE SET
      project_id = EXCLUDED.project_id,
      deleted_at = EXCLUDED.deleted_at,
      deleted_by = EXCLUDED.deleted_by
    RETURNING connection_id
  ),
  deleted_connections AS (
    DELETE FROM public.connections AS connections
    USING connection_tombstone_rows AS tombstones
    WHERE connections.id = tombstones.connection_id
    RETURNING connections.id
  )
  SELECT count(*)::integer INTO v_deleted_count FROM deleted_connections;

  IF v_deleted_count > 0 THEN
    INSERT INTO public.cleanup_logs (type, details)
    VALUES (
      'deleted_connections_cleanup',
      jsonb_build_object(
        'deleted_count', v_deleted_count,
        'cleanup_time', now(),
        'mode', 'bounded_tombstone_then_delete'
      )
    );
  END IF;

  RETURN v_deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_deleted_connections()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_old_deleted_connections()
  TO service_role;
