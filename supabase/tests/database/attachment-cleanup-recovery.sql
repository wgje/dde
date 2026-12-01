-- Synthetic Supabase-profile sandbox only. Public maintenance RPC contract.
BEGIN;
DO $test$
DECLARE
  v_path text := '90c00130-0000-4000-8000-000000000001/90c00130-0000-4000-8000-000000000100/90c00130-0000-4000-8000-000000000200/90c00130-0000-4000-8000-000000000300.png';
  v_recovery uuid := '90c00130-0000-4000-8000-000000000400';
  v_baseline timestamptz;
  v_result jsonb;
  v_claim uuid;
BEGIN
  INSERT INTO public.attachment_cleanup_jobs(bucket,object_path,owner_id,project_id,task_id,attempt_count,next_attempt_at,last_error)
  VALUES ('attachments',v_path,'90c00130-0000-4000-8000-000000000001','90c00130-0000-4000-8000-000000000100','90c00130-0000-4000-8000-000000000200',10,'infinity','dead-letter: synthetic transient outage')
  RETURNING updated_at INTO v_baseline;
  SET LOCAL ROLE service_role;
  IF NOT EXISTS (SELECT 1 FROM public.inspect_attachment_cleanup_dead_letters(20,NULL,NULL) WHERE object_path=v_path AND attempt_count=10) THEN
    RAISE EXCEPTION 'dead letter must be inspectable';
  END IF;
  IF EXISTS (SELECT 1 FROM public.claim_attachment_cleanup_jobs(500,30) WHERE object_path=v_path) THEN
    RAISE EXCEPTION 'dead letter was automatically claimed';
  END IF;
  v_result:=public.requeue_attachment_cleanup_dead_letter(v_recovery,'attachments',v_path,v_baseline-interval '1 second','synthetic recovery');
  IF v_result->>'status' IS DISTINCT FROM 'conflict' THEN RAISE EXCEPTION 'stale recovery baseline must conflict: %',v_result; END IF;
  v_result:=public.requeue_attachment_cleanup_dead_letter(v_recovery,'attachments',v_path,v_baseline,'synthetic recovery');
  IF v_result->>'status' IS DISTINCT FROM 'requeued' THEN RAISE EXCEPTION 'recovery failed: %',v_result; END IF;
  IF (SELECT count(*) FROM public.attachment_cleanup_recovery_events WHERE recovery_id=v_recovery)<>1 THEN RAISE EXCEPTION 'recovery audit missing'; END IF;
  v_result:=public.requeue_attachment_cleanup_dead_letter(v_recovery,'attachments',v_path,v_baseline,'synthetic recovery');
  IF v_result->>'status' IS DISTINCT FROM 'requeued' THEN RAISE EXCEPTION 'same recovery must replay: %',v_result; END IF;
  IF (SELECT count(*) FROM public.attachment_cleanup_recovery_events WHERE recovery_id=v_recovery)<>1 THEN RAISE EXCEPTION 'recovery replay duplicated event'; END IF;
  BEGIN
    PERFORM public.requeue_attachment_cleanup_dead_letter(v_recovery,'attachments',v_path,v_baseline,'changed reason');
    RAISE EXCEPTION 'changed recovery intent accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  SELECT claim_token INTO v_claim FROM public.claim_attachment_cleanup_jobs(500,30) WHERE object_path=v_path;
  IF v_claim IS NULL THEN RAISE EXCEPTION 'requeued job is unreachable'; END IF;
  IF public.fail_attachment_cleanup_job('attachments',v_path,'90c00130-0000-4000-8000-000000000999','stale worker') IS DISTINCT FROM false THEN RAISE EXCEPTION 'stale claim modified job'; END IF;
  IF public.complete_attachment_cleanup_job('attachments',v_path,v_claim) IS DISTINCT FROM true THEN RAISE EXCEPTION 'current claim could not complete'; END IF;
  IF EXISTS (SELECT 1 FROM public.attachment_cleanup_jobs WHERE object_path=v_path) THEN RAISE EXCEPTION 'completed job retained'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.attachment_cleanup_recovery_events WHERE recovery_id=v_recovery AND previous_attempt_count=10 AND previous_error LIKE 'dead-letter:%') THEN RAISE EXCEPTION 'completion erased recovery explanation'; END IF;
  RESET ROLE;
  IF has_function_privilege('authenticated','public.inspect_attachment_cleanup_dead_letters(integer,timestamptz,text)','EXECUTE')
    OR has_function_privilege('authenticated','public.requeue_attachment_cleanup_dead_letter(uuid,text,text,timestamptz,text)','EXECUTE') THEN RAISE EXCEPTION 'maintenance recovery exposed to authenticated'; END IF;
END;
$test$;
SET LOCAL ROLE service_role;
DO $service_audit_immutable$
BEGIN
  BEGIN
    UPDATE public.attachment_cleanup_recovery_events SET reason='tampered';
    RAISE EXCEPTION 'service caller can mutate recovery evidence';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END;
$service_audit_immutable$;
RESET ROLE;
SET LOCAL ROLE anon;
DO $anon_denied$
BEGIN
  BEGIN
    PERFORM public.inspect_attachment_cleanup_dead_letters(1,NULL,NULL);
    RAISE EXCEPTION 'anon can inspect maintenance records';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.requeue_attachment_cleanup_dead_letter('90c00130-0000-4000-8000-000000000400',
      'attachments','synthetic',now(),'denied');
    RAISE EXCEPTION 'anon can requeue maintenance records';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END;
$anon_denied$;
RESET ROLE;
ROLLBACK;
