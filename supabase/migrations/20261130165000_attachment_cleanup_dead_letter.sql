-- Bound attachment cleanup retries and dead-letter exhausted jobs instead of
-- retrying forever. The job remains inspectable via attempt_count/last_error;
-- next_attempt_at = infinity prevents further claims.

CREATE OR REPLACE FUNCTION public.fail_attachment_cleanup_job(
  p_bucket text,
  p_object_path text,
  p_claim_token uuid,
  p_error text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_updated boolean := false;
  v_message text := left(coalesce(nullif(btrim(p_error), ''), 'storage delete failed'), 1000);
BEGIN
  UPDATE public.attachment_cleanup_jobs AS jobs
  SET attempt_count = jobs.attempt_count + 1,
      next_attempt_at = CASE
        WHEN jobs.attempt_count + 1 >= 10 THEN 'infinity'::timestamptz
        ELSE now() + make_interval(secs => least(3600, (30 * power(2, least(jobs.attempt_count, 7)))::integer))
      END,
      locked_until = null,
      claim_token = null,
      last_error = CASE
        WHEN jobs.attempt_count + 1 >= 10 THEN left('dead-letter: ' || v_message, 1000)
        ELSE v_message
      END,
      updated_at = now()
  WHERE jobs.bucket = p_bucket
    AND jobs.object_path = p_object_path
    AND jobs.claim_token = p_claim_token
  RETURNING true INTO v_updated;
  RETURN coalesce(v_updated, false);
END;
$$;

REVOKE ALL ON FUNCTION public.fail_attachment_cleanup_job(text, text, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_attachment_cleanup_job(text, text, uuid, text)
  TO service_role;

COMMENT ON FUNCTION public.fail_attachment_cleanup_job(text, text, uuid, text) IS
  'Releases a failed cleanup job with exponential backoff; after 10 attempts it is dead-lettered with next_attempt_at=infinity.';
