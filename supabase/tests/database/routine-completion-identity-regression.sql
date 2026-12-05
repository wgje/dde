-- Synthetic only. Invoke with psql ON_ERROR_STOP; transaction always rolls back.
BEGIN;
SET LOCAL statement_timeout='15s';
INSERT INTO auth.users(id) VALUES ('e035de3f-f9f5-4350-9db0-b44b4b94eb6c'),('2685bc87-8fdf-45c3-af64-6dab5f12c725');
INSERT INTO public.routine_tasks(id,user_id,title) VALUES ('b85e4d43-f80a-4b86-9126-37ef03c33439','e035de3f-f9f5-4350-9db0-b44b4b94eb6c','identity regression A'),('6ce37f1e-e70a-44b1-9218-9608aaf738e8','e035de3f-f9f5-4350-9db0-b44b4b94eb6c','identity regression B'),('24791b99-eee8-487a-8edb-aab060fddff1','2685bc87-8fdf-45c3-af64-6dab5f12c725','identity regression C');
SELECT set_config('request.jwt.claim.sub','e035de3f-f9f5-4350-9db0-b44b4b94eb6c',true);
SET LOCAL ROLE authenticated;
DO $test$
DECLARE result jsonb;
BEGIN
  result:=public.sync_increment_routine_completion('{"operation_id":"553aac90-dce6-44a9-8f12-5b35605859d1","protocol_version":1,"user_id":"e035de3f-f9f5-4350-9db0-b44b4b94eb6c","routine_completion":{"id":"e8d47e32-44d1-49b7-916c-d21a661c86b0","routine_id":"b85e4d43-f80a-4b86-9126-37ef03c33439","date_key":"2026-12-05"}}'::jsonb);
  IF result->>'status' <> 'applied' OR (result->>'count')::int<>1 THEN RAISE EXCEPTION 'initial completion failed: %',result; END IF;
  result:=public.sync_increment_routine_completion('{"operation_id":"06181c12-f475-4ba5-bcba-7a6045e02f7a","protocol_version":1,"user_id":"e035de3f-f9f5-4350-9db0-b44b4b94eb6c","routine_completion":{"id":"e8d47e32-44d1-49b7-916c-d21a661c86b0","routine_id":"b85e4d43-f80a-4b86-9126-37ef03c33439","date_key":"2026-12-05"}}'::jsonb);
  IF result->>'status' <> 'idempotent-replay' OR (result->>'count')::int<>1 THEN RAISE EXCEPTION 'valid event replay failed: %',result; END IF;
  result:=public.sync_increment_routine_completion('{"operation_id":"f37311b4-8db7-4506-966a-ae6e7fec921a","protocol_version":1,"user_id":"e035de3f-f9f5-4350-9db0-b44b4b94eb6c","routine_completion":{"id":"e8d47e32-44d1-49b7-916c-d21a661c86b0","routine_id":"6ce37f1e-e70a-44b1-9218-9608aaf738e8","date_key":"2026-12-05"}}'::jsonb);
  IF result->>'status' IS DISTINCT FROM 'quarantined' OR result->>'reason' IS DISTINCT FROM 'routine_completion_identity_conflict' THEN RAISE EXCEPTION 'WRONG_SUCCESS_DIFFERENT_ROUTINE: %',result; END IF;
  result:=public.sync_increment_routine_completion('{"operation_id":"f604e736-43e8-40ee-935e-c3f14aa86475","protocol_version":1,"user_id":"e035de3f-f9f5-4350-9db0-b44b4b94eb6c","routine_completion":{"id":"e8d47e32-44d1-49b7-916c-d21a661c86b0","routine_id":"b85e4d43-f80a-4b86-9126-37ef03c33439","date_key":"2026-12-06"}}'::jsonb);
  IF result->>'status' IS DISTINCT FROM 'quarantined' THEN RAISE EXCEPTION 'WRONG_SUCCESS_DIFFERENT_DATE: %',result; END IF;
END;
$test$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub','2685bc87-8fdf-45c3-af64-6dab5f12c725',true);
SET LOCAL ROLE authenticated;
DO $test$ DECLARE result jsonb; BEGIN
  result:=public.sync_increment_routine_completion('{"operation_id":"4fb42582-0987-44a9-aef8-cc9e7e842281","protocol_version":1,"user_id":"2685bc87-8fdf-45c3-af64-6dab5f12c725","routine_completion":{"id":"e8d47e32-44d1-49b7-916c-d21a661c86b0","routine_id":"24791b99-eee8-487a-8edb-aab060fddff1","date_key":"2026-12-05"}}'::jsonb);
  IF result->>'status' IS DISTINCT FROM 'quarantined' THEN RAISE EXCEPTION 'WRONG_SUCCESS_DIFFERENT_OWNER: %',result; END IF;
END; $test$;
RESET ROLE;
DO $test$ BEGIN
  IF (SELECT count(*) FROM public.routine_completion_events WHERE id='e8d47e32-44d1-49b7-916c-d21a661c86b0') <> 1 THEN RAISE EXCEPTION 'original event lost'; END IF;
  IF (SELECT count(*) FROM public.routine_completions WHERE routine_id IN ('b85e4d43-f80a-4b86-9126-37ef03c33439','6ce37f1e-e70a-44b1-9218-9608aaf738e8','24791b99-eee8-487a-8edb-aab060fddff1')) <> 1 OR (SELECT count FROM public.routine_completions WHERE routine_id='b85e4d43-f80a-4b86-9126-37ef03c33439') <> 1 THEN RAISE EXCEPTION 'aggregate corrupted'; END IF;
  IF (SELECT count(*) FROM public.sync_operation_log WHERE operation_id IN ('f37311b4-8db7-4506-966a-ae6e7fec921a','f604e736-43e8-40ee-935e-c3f14aa86475','4fb42582-0987-44a9-aef8-cc9e7e842281') AND status='quarantined') <> 3 THEN RAISE EXCEPTION 'missing rejection receipts'; END IF;
END; $test$;
ROLLBACK;
