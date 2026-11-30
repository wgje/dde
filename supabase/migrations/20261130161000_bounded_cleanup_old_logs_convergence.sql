-- Converge the live scheduled cleanup function onto the already-reviewed
-- bounded implementation. Production has the bounded scan cleanup but still
-- runs the legacy unbounded cleanup_old_logs DELETE every day.

CREATE OR REPLACE FUNCTION public.cleanup_old_logs()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT integer := 5000;
  v_deleted_count integer := 0;
BEGIN
  WITH candidates AS MATERIALIZED (
    SELECT logs.id
    FROM public.cleanup_logs AS logs
    WHERE logs.created_at < now() - interval '30 days'
    ORDER BY logs.created_at ASC, logs.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF logs SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.cleanup_logs AS logs
    USING candidates
    WHERE logs.id = candidates.id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted_count FROM deleted;

  RETURN v_deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_logs()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_old_logs()
  TO service_role;

COMMENT ON FUNCTION public.cleanup_old_logs() IS
  'Deletes at most 5000 cleanup log rows older than 30 days per invocation.';
