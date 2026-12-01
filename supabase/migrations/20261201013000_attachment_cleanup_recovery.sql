-- Service-only, explicit recovery for exhausted durable attachment cleanup jobs.
-- Keep the original failure and immutable recovery receipt after job completion.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE public.attachment_cleanup_recovery_events (
  recovery_id uuid PRIMARY KEY,
  bucket text NOT NULL,
  object_path text NOT NULL,
  owner_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  expected_updated_at timestamptz NOT NULL,
  previous_attempt_count integer NOT NULL,
  previous_error text,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
  recovered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  result_payload jsonb NOT NULL
);
ALTER TABLE public.attachment_cleanup_recovery_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_cleanup_recovery_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.attachment_cleanup_recovery_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.attachment_cleanup_recovery_events TO service_role;
CREATE INDEX idx_attachment_cleanup_recovery_object
  ON public.attachment_cleanup_recovery_events(bucket,object_path,recovered_at DESC);

CREATE FUNCTION public.inspect_attachment_cleanup_dead_letters(
  p_limit integer DEFAULT 100,
  p_after_updated_at timestamptz DEFAULT NULL,
  p_after_object_path text DEFAULT NULL
)
RETURNS TABLE(bucket text,object_path text,owner_id uuid,project_id uuid,task_id uuid,
  attempt_count integer,last_error text,updated_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $inspect$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500
    OR (p_after_updated_at IS NULL) <> (p_after_object_path IS NULL)
    OR (p_after_updated_at IS NOT NULL AND NOT isfinite(p_after_updated_at)) THEN
    RAISE EXCEPTION 'invalid dead-letter page' USING ERRCODE='22023';
  END IF;
  RETURN QUERY SELECT j.bucket,j.object_path,j.owner_id,j.project_id,j.task_id,
    j.attempt_count,j.last_error,j.updated_at
  FROM public.attachment_cleanup_jobs j
  WHERE j.next_attempt_at='infinity'::timestamptz AND j.attempt_count>=10
    AND (p_after_updated_at IS NULL OR (j.updated_at,j.object_path)>(p_after_updated_at,p_after_object_path))
  ORDER BY j.updated_at,j.object_path LIMIT p_limit;
END;
$inspect$;

CREATE FUNCTION public.requeue_attachment_cleanup_dead_letter(
  p_recovery_id uuid,p_bucket text,p_object_path text,p_expected_updated_at timestamptz,p_reason text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $requeue$
DECLARE
  v_previous public.attachment_cleanup_recovery_events%ROWTYPE;
  v_job public.attachment_cleanup_jobs%ROWTYPE;
  v_result jsonb;
  v_reason text:=btrim(p_reason);
BEGIN
  IF p_recovery_id IS NULL OR p_bucket IS DISTINCT FROM 'attachments'
    OR nullif(btrim(p_object_path),'') IS NULL OR p_expected_updated_at IS NULL
    OR NOT isfinite(p_expected_updated_at) OR nullif(v_reason,'') IS NULL OR length(v_reason)>1000 THEN
    RAISE EXCEPTION 'recovery requires identity, finite baseline and reason' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('attachment-cleanup-recovery:'||p_recovery_id::text,0));
  SELECT * INTO v_previous FROM public.attachment_cleanup_recovery_events WHERE recovery_id=p_recovery_id;
  IF FOUND THEN
    IF v_previous.bucket IS DISTINCT FROM p_bucket OR v_previous.object_path IS DISTINCT FROM p_object_path
      OR v_previous.expected_updated_at IS DISTINCT FROM p_expected_updated_at OR v_previous.reason IS DISTINCT FROM v_reason THEN
      RAISE EXCEPTION 'recovery id reused with different intent' USING ERRCODE='23505';
    END IF;
    RETURN v_previous.result_payload;
  END IF;
  SELECT * INTO v_job FROM public.attachment_cleanup_jobs
    WHERE bucket=p_bucket AND object_path=p_object_path FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','missing','recovery_id',p_recovery_id); END IF;
  IF v_job.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN jsonb_build_object('status','conflict','recovery_id',p_recovery_id,'current_updated_at',v_job.updated_at);
  END IF;
  IF v_job.next_attempt_at IS DISTINCT FROM 'infinity'::timestamptz OR v_job.attempt_count<10
    OR v_job.claim_token IS NOT NULL OR (v_job.locked_until IS NOT NULL AND v_job.locked_until>clock_timestamp()) THEN
    RETURN jsonb_build_object('status','not_dead_letter','recovery_id',p_recovery_id);
  END IF;
  UPDATE public.attachment_cleanup_jobs SET attempt_count=0,next_attempt_at=now(),
    locked_until=NULL,claim_token=NULL,last_error=NULL,updated_at=clock_timestamp()
  WHERE bucket=p_bucket AND object_path=p_object_path;
  v_result:=jsonb_build_object('status','requeued','recovery_id',p_recovery_id,
    'bucket',p_bucket,'object_path',p_object_path,'previous_attempt_count',v_job.attempt_count);
  INSERT INTO public.attachment_cleanup_recovery_events(recovery_id,bucket,object_path,owner_id,project_id,task_id,
    expected_updated_at,previous_attempt_count,previous_error,reason,result_payload)
  VALUES(p_recovery_id,p_bucket,p_object_path,v_job.owner_id,v_job.project_id,v_job.task_id,
    p_expected_updated_at,v_job.attempt_count,v_job.last_error,v_reason,v_result);
  RETURN v_result;
END;
$requeue$;

CREATE INDEX idx_attachment_cleanup_dead_letters
  ON public.attachment_cleanup_jobs(updated_at,object_path)
  WHERE next_attempt_at='infinity'::timestamptz AND attempt_count>=10;
REVOKE ALL ON FUNCTION public.inspect_attachment_cleanup_dead_letters(integer,timestamptz,text)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.requeue_attachment_cleanup_dead_letter(uuid,text,text,timestamptz,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.inspect_attachment_cleanup_dead_letters(integer,timestamptz,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.requeue_attachment_cleanup_dead_letter(uuid,text,text,timestamptz,text) TO service_role;
COMMENT ON TABLE public.attachment_cleanup_recovery_events IS
  'Immutable explicit dead-letter recovery receipts; survives cleanup job completion for export and explanation.';
NOTIFY pgrst,'reload schema';
