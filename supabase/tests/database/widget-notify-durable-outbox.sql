-- Synthetic PostgreSQL regression. Network responses and dispatch are supplied inside a rollback transaction.
BEGIN;
CREATE SCHEMA IF NOT EXISTS net;
CREATE TABLE IF NOT EXISTS net._http_response (
  id bigint PRIMARY KEY,
  status_code integer,
  headers jsonb,
  timed_out boolean,
  error_msg text,
  content text,
  created timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TEMP TABLE sent_widget_notifications (
  request_id bigint GENERATED ALWAYS AS IDENTITY (START WITH 9001000),
  event_id uuid NOT NULL,
  payload jsonb NOT NULL
);
CREATE OR REPLACE FUNCTION nanoflow_internal.dispatch_widget_notify(p_event_id uuid, p_payload jsonb)
RETURNS bigint LANGUAGE sql SET search_path = pg_catalog AS $fixture$
  INSERT INTO pg_temp.sent_widget_notifications(event_id, payload) VALUES (p_event_id, p_payload)
    RETURNING request_id;
$fixture$;

DO $test$
DECLARE
  retry_id constant uuid := '30303030-3030-4030-8030-303030303030';
  done_id constant uuid := '40404040-4040-4040-8040-404040404040';
  exhausted_id constant uuid := '50505050-5050-4050-8050-505050505050';
  lost_id constant uuid := '60606060-6060-4060-8060-606060606060';
  denied_id constant uuid := '70707070-7070-4070-8070-707070707070';
  quota_id constant uuid := '91919191-9191-4191-8191-919191919191';
  long_quota_id constant uuid := '92929292-9292-4292-8292-929292929292';
  beyond_quota_id constant uuid := '93939393-9393-4393-8393-939393939393';
  legacy_quota_id constant uuid := '94949494-9494-4494-8494-949494949494';
  disabled_quota_id constant uuid := '95959595-9595-4595-8595-959595959595';
  semantic_duplicate_id constant uuid := 'a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1';
  missing_response_id constant uuid := 'a2a2a2a2-a2a2-42a2-82a2-a2a2a2a2a2a2';
  malformed_duplicate_id constant uuid := 'a3a3a3a3-a3a3-43a3-83a3-a3a3a3a3a3a3';
  non_duplicate_200_id constant uuid := 'a4a4a4a4-a4a4-44a4-84a4-a4a4a4a4a4a4';
  duplicate_202_id constant uuid := 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
  duplicate_409_id constant uuid := 'a6a6a6a6-a6a6-46a6-86a6-a6a6a6a6a6a6';
  semantic_failed_id constant uuid := 'a7a7a7a7-a7a7-47a7-87a7-a7a7a7a7a7a7';
  semantic_quota_id constant uuid := 'a8a8a8a8-a8a8-48a8-88a8-a8a8a8a8a8a8';
  semantic_wrong_session_id constant uuid := 'a9a9a9a9-a9a9-49a9-89a9-a9a9a9a9a9a9';
  aged_provider_id constant uuid := '96969696-9696-4696-8696-969696969696';
  aged_quota_id constant uuid := '97979797-9797-4797-8797-979797979797';
  fixture_owner constant uuid := '11111111-1111-4111-8111-111111111111';
  original_payload constant jsonb := '{"type":"UPDATE","table":"focus_sessions","schema":"public","widget_focus_changed":true}';
  lifecycle_payload constant jsonb := '{"type":"INSERT","table":"focus_sessions","schema":"public","record":{"id":"22222222-2222-4222-8222-222222222222","ended_at":null}}';
  semantic_prefix constant text := 'widget-focus-v1:11111111-1111-4111-8111-111111111111:';
  current_request bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles AS roles WHERE rolname IN ('anon', 'authenticated', 'service_role')
    AND (has_table_privilege(roles.oid, 'nanoflow_internal.widget_notify_outbox', 'SELECT,INSERT,UPDATE,DELETE')
      OR has_function_privilege(roles.oid, 'nanoflow_internal.drain_widget_notify_outbox()', 'EXECUTE')
      OR has_function_privilege(roles.oid, 'nanoflow_internal.dispatch_widget_notify(uuid,jsonb)', 'EXECUTE'))) THEN
    RAISE EXCEPTION 'Outbox permissions exceeded the database owner boundary';
  END IF;

  INSERT INTO nanoflow_internal.widget_notify_outbox (event_id, owner_id, payload, request_id, attempts) VALUES
    (retry_id, fixture_owner, original_payload, 9000001, 1),
    (done_id, fixture_owner, original_payload, 9000002, 1),
    (exhausted_id, fixture_owner, original_payload, 9000003, 6),
    (lost_id, fixture_owner, original_payload, 9000004, 1),
    (denied_id, fixture_owner, original_payload, 9000005, 1),
    (quota_id, fixture_owner, original_payload, 9000006, 1),
    (long_quota_id, fixture_owner, original_payload, 9000007, 1),
    (beyond_quota_id, fixture_owner, original_payload, 9000008, 1),
    (legacy_quota_id, fixture_owner, original_payload, 9000009, 1),
    (disabled_quota_id, fixture_owner, original_payload, 9000010, 1),
    (semantic_duplicate_id, fixture_owner, lifecycle_payload, 9000013, 1),
    (missing_response_id, fixture_owner, original_payload, 9000014, 1),
    (malformed_duplicate_id, fixture_owner, original_payload, 9000015, 1),
    (non_duplicate_200_id, fixture_owner, original_payload, 9000016, 1),
    (duplicate_202_id, fixture_owner, original_payload, 9000017, 1),
    (duplicate_409_id, fixture_owner, original_payload, 9000018, 1),
    (semantic_failed_id, fixture_owner, jsonb_set(lifecycle_payload, '{record,id}', '"33333333-3333-4333-8333-333333333333"'), 9000019, 1),
    (semantic_quota_id, fixture_owner, jsonb_set(lifecycle_payload, '{record,id}', '"44444444-4444-4444-8444-444444444444"'), 9000020, 1),
    (semantic_wrong_session_id, fixture_owner, lifecycle_payload, 9000021, 1);
  INSERT INTO public.widget_notify_events (webhook_id, source_table, event_type, last_status) VALUES
    (retry_id::text, 'focus_sessions', 'UPDATE', 'provider-unavailable'),
    (done_id::text, 'focus_sessions', 'UPDATE', 'accepted-fanout'),
    (quota_id::text, 'focus_sessions', 'UPDATE', 'rate-deferred'),
    (long_quota_id::text, 'focus_sessions', 'UPDATE', 'rate-deferred'),
    (beyond_quota_id::text, 'focus_sessions', 'UPDATE', 'rate-deferred'),
    (legacy_quota_id::text, 'focus_sessions', 'UPDATE', 'rate-limited'),
    (disabled_quota_id::text, 'focus_sessions', 'UPDATE', 'quota-disabled');
  INSERT INTO public.widget_notify_events
    (webhook_id, source_table, event_type, last_status, semantic_event_id) VALUES
    ('canonical-semantic-focus-start', 'focus_sessions', 'INSERT', 'accepted-fanout',
      semantic_prefix || '22222222-2222-4222-8222-222222222222:start'),
    ('canonical-semantic-focus-failed', 'focus_sessions', 'INSERT', 'fanout-failed',
      semantic_prefix || '33333333-3333-4333-8333-333333333333:start'),
    ('canonical-semantic-focus-quota', 'focus_sessions', 'INSERT', 'rate-deferred',
      semantic_prefix || '44444444-4444-4444-8444-444444444444:start');
  INSERT INTO net._http_response (id, status_code, headers, timed_out) VALUES
    (9000001, 503, '{"Retry-After":"180"}', false),
    (9000003, 503, '{}', false),
    (9000004, 202, '{}', false), -- An HTTP success without a receipt must still retry.
    (9000005, 401, '{}', false),
    (9000006, 429, '{"Retry-After":"900"}', false),
    (9000007, 429, '{"Retry-After":"7200"}', false),
    (9000008, 429, '{"Retry-After":"172800"}', false),
    (9000009, 202, '{"Retry-After":"300"}', false),
    (9000010, 202, '{}', false),
    (9000013, 200, jsonb_build_object('X-NanoFlow-Widget-Semantic-Receipt', semantic_prefix || '22222222-2222-4222-8222-222222222222:start'), false),
    (9000015, 200, '{}', false),
    (9000016, 200, '{}', false),
    (9000017, 202, '{}', false),
    (9000018, 409, '{}', false),
    (9000019, 200, jsonb_build_object('x-nanoflow-widget-semantic-receipt', semantic_prefix || '33333333-3333-4333-8333-333333333333:start'), false),
    (9000020, 429, jsonb_build_object('Retry-After', '7200', 'x-nanoflow-widget-semantic-receipt', semantic_prefix || '44444444-4444-4444-8444-444444444444:start'), false),
    (9000021, 200, jsonb_build_object('x-nanoflow-widget-semantic-receipt', semantic_prefix || '33333333-3333-4333-8333-333333333333:start'), false);
  UPDATE net._http_response SET content = 'ok' WHERE id = 9000004;
  UPDATE net._http_response SET content = '{"status":"duplicate","webhookId":"canonical-semantic-focus-start"}'
    WHERE id = 9000013;
  UPDATE net._http_response SET content = '{"status":"duplicate"' WHERE id = 9000015;
  UPDATE net._http_response SET content = '{"status":"processing"}' WHERE id = 9000016;
  UPDATE net._http_response SET content = '{"status":"duplicate"}' WHERE id = 9000017;
  UPDATE net._http_response SET content = '{"status":"duplicate"}' WHERE id = 9000018;

  PERFORM nanoflow_internal.drain_widget_notify_outbox();
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = retry_id
    AND outcome IS NULL AND attempts = 1 AND request_id IS NULL AND last_http_status = 503
    AND due_at > clock_timestamp() + interval '170 seconds') THEN
    RAISE EXCEPTION '503 did not preserve the event and provider backoff';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = done_id
    AND outcome = 'delivered' AND payload IS NULL) THEN
    RAISE EXCEPTION 'Successful receipt was ignored after loss of an unlogged response';
  END IF;
  IF (SELECT count(*) FROM nanoflow_internal.widget_notify_outbox WHERE event_id IN (exhausted_id, denied_id)
    AND outcome = 'failed' AND payload = original_payload) <> 2 THEN
    RAISE EXCEPTION 'Terminal failure lost its inspection evidence';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = quota_id
    AND outcome IS NULL AND request_id IS NULL AND last_http_status = 429 AND payload = original_payload
    AND due_at > clock_timestamp() + interval '890 seconds') THEN
    RAISE EXCEPTION 'Quota-deferred request was discarded or retried before the quota resets';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = long_quota_id
    AND outcome IS NULL AND request_id IS NULL AND due_at > clock_timestamp() + interval '7190 seconds') THEN
    RAISE EXCEPTION 'Long quota was truncated or exhausted before reset';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = beyond_quota_id
    AND outcome = 'failed' AND payload = original_payload) THEN
    RAISE EXCEPTION 'Quota beyond the retention horizon lost failure evidence';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = legacy_quota_id
    AND outcome IS NULL AND request_id IS NULL AND payload = original_payload
    AND due_at > clock_timestamp() + interval '290 seconds') THEN
    RAISE EXCEPTION 'Legacy Edge quota receipt was treated as an intentional skip';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = disabled_quota_id
    AND outcome = 'skipped' AND payload IS NULL) THEN
    RAISE EXCEPTION 'Explicitly disabled quota did not settle as skipped';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_notify_events WHERE webhook_id = semantic_duplicate_id::text) THEN
    RAISE EXCEPTION 'Fixture did not model a losing transport without its own receipt';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = semantic_duplicate_id
    AND outcome = 'delivered' AND payload IS NULL AND last_http_status = 200 AND attempts = 1) THEN
    RAISE EXCEPTION 'Accepted canonical receipt did not settle the losing transport';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = semantic_failed_id
    AND outcome = 'failed' AND payload IS NOT NULL AND last_http_status = 200) THEN
    RAISE EXCEPTION 'Failed canonical receipt was incorrectly treated as delivered';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = semantic_quota_id
    AND outcome IS NULL AND request_id IS NULL AND due_at > clock_timestamp() + interval '7190 seconds') THEN
    RAISE EXCEPTION 'Canonical quota receipt did not preserve the losing transport backoff';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = semantic_wrong_session_id
    AND outcome IS NULL AND request_id IS NULL AND payload = lifecycle_payload) THEN
    RAISE EXCEPTION 'Unrelated canonical receipt was used to settle the transport';
  END IF;
  IF EXISTS (SELECT 1 FROM public.widget_notify_events WHERE webhook_id = semantic_duplicate_id::text) THEN
    RAISE EXCEPTION 'Semantic duplicate settlement added an alias receipt row';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = missing_response_id
    AND outcome IS NULL AND request_id IS NULL AND payload = original_payload AND last_http_status IS NULL) THEN
    RAISE EXCEPTION 'Missing linked response was incorrectly settled';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = malformed_duplicate_id
    AND outcome IS NULL AND request_id IS NULL AND payload = original_payload AND last_http_status = 200) THEN
    RAISE EXCEPTION 'Malformed duplicate response was incorrectly settled';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = non_duplicate_200_id
    AND outcome IS NULL AND request_id IS NULL AND payload = original_payload AND last_http_status = 200) THEN
    RAISE EXCEPTION 'Valid HTTP 200 without duplicate status was incorrectly settled';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = duplicate_202_id
    AND outcome IS NULL AND request_id IS NULL AND payload = original_payload AND last_http_status = 202) THEN
    RAISE EXCEPTION 'Non-200 duplicate response was incorrectly settled';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = duplicate_409_id
    AND outcome IS NULL AND request_id IS NULL AND payload = original_payload AND last_http_status = 409) THEN
    RAISE EXCEPTION 'HTTP 409 duplicate response was incorrectly settled';
  END IF;
  IF EXISTS (SELECT 1 FROM sent_widget_notifications) THEN
    RAISE EXCEPTION 'Retry ran before the dispatch delay';
  END IF;

  UPDATE nanoflow_internal.widget_notify_outbox SET due_at = clock_timestamp() - interval '1 second'
    WHERE event_id IN (retry_id, lost_id);
  PERFORM nanoflow_internal.drain_widget_notify_outbox();
  PERFORM nanoflow_internal.drain_widget_notify_outbox();
  IF (SELECT count(*) FROM sent_widget_notifications WHERE event_id IN (retry_id, lost_id)
    AND payload = original_payload) <> 2 THEN
    RAISE EXCEPTION 'Retry did not dispatch the original IDs and exact payload only once each';
  END IF;
  -- Responses received while the scheduler was paused consume their own retry delay.
  INSERT INTO nanoflow_internal.widget_notify_outbox
    (event_id, owner_id, payload, request_id, attempts, created_at) VALUES
    (aged_provider_id, fixture_owner, original_payload, 9000011, 1, clock_timestamp() - interval '10 minutes'),
    (aged_quota_id, fixture_owner, original_payload, 9000012, 1, clock_timestamp() - interval '20 minutes');
  INSERT INTO public.widget_notify_events (webhook_id, source_table, event_type, last_status) VALUES
    (aged_provider_id::text, 'focus_sessions', 'UPDATE', 'provider-unavailable'),
    (aged_quota_id::text, 'focus_sessions', 'UPDATE', 'rate-deferred');
  INSERT INTO net._http_response (id, status_code, headers, timed_out, created) VALUES
    (9000011, 503, '{"Retry-After":"180"}', false, clock_timestamp() - interval '5 minutes'),
    (9000012, 429, '{"Retry-After":"900"}', false, clock_timestamp() - interval '10 minutes');
  PERFORM nanoflow_internal.drain_widget_notify_outbox();
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox o
    JOIN sent_widget_notifications s ON s.event_id = o.event_id AND s.request_id = o.request_id
    WHERE o.event_id = aged_provider_id AND o.attempts = 2 AND o.last_http_status = 503
      AND s.payload = original_payload) THEN
    RAISE EXCEPTION 'Expired Retry-After waited for an additional cron tick';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = aged_quota_id
    AND outcome IS NULL AND attempts = 1 AND request_id IS NULL AND last_http_status = 429
    AND due_at BETWEEN clock_timestamp() + interval '290 seconds' AND clock_timestamp() + interval '310 seconds') THEN
    RAISE EXCEPTION 'Scheduling restarted the quota delay instead of honoring the original reset';
  END IF;

  -- Model the long quota expiring, followed by one more transport failure.
  UPDATE nanoflow_internal.widget_notify_outbox SET created_at = created_at - interval '2 hours',
    due_at = clock_timestamp() - interval '1 second' WHERE event_id = long_quota_id;
  PERFORM nanoflow_internal.drain_widget_notify_outbox();
  SELECT request_id INTO STRICT current_request FROM sent_widget_notifications WHERE event_id = long_quota_id;
  INSERT INTO net._http_response (id, status_code, headers, timed_out) VALUES (current_request, 503, '{}', false);
  UPDATE public.widget_notify_events SET last_status = 'provider-unavailable' WHERE webhook_id = long_quota_id::text;
  UPDATE nanoflow_internal.widget_notify_outbox SET due_at = clock_timestamp() - interval '1 second'
    WHERE event_id = long_quota_id;
  PERFORM nanoflow_internal.drain_widget_notify_outbox();
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = long_quota_id
    AND outcome IS NULL AND request_id IS NULL AND attempts = 2 AND last_http_status = 503) THEN
    RAISE EXCEPTION 'Transport retry budget collapsed after a valid quota delay';
  END IF;
  SELECT request_id INTO STRICT current_request FROM sent_widget_notifications WHERE event_id = retry_id;
  INSERT INTO net._http_response (id, status_code, headers, timed_out) VALUES (current_request, 202, '{}', false);
  UPDATE public.widget_notify_events SET last_status = 'accepted-fanout' WHERE webhook_id = retry_id::text;
  UPDATE nanoflow_internal.widget_notify_outbox SET due_at = clock_timestamp() - interval '1 second'
    WHERE event_id = retry_id;
  PERFORM nanoflow_internal.drain_widget_notify_outbox();
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox WHERE event_id = retry_id
    AND attempts = 2 AND outcome = 'delivered' AND payload IS NULL AND last_http_status = 202) THEN
    RAISE EXCEPTION 'Same-event recovery failed to settle';
  END IF;
END;
$test$;
-- Supply a scheduler catalog confined to this rollback transaction.
DO $scheduler_fixture$
BEGIN
  IF to_regnamespace('cron') IS NOT NULL THEN
    ALTER SCHEMA cron RENAME TO widget_notify_test_original_cron;
  END IF;
END;
$scheduler_fixture$;
CREATE SCHEMA cron;
CREATE TABLE cron.job (
  jobname text, username text, database text, active boolean, command text
);
INSERT INTO cron.job (jobname, username, database, active, command)
SELECT 'nanoflow-widget-notify-outbox', proowner::regrole::text, current_database(), true,
  'SELECT nanoflow_internal.drain_widget_notify_outbox();'
FROM pg_proc WHERE oid = to_regprocedure('public.invoke_widget_notify_webhook()');
GRANT USAGE ON SCHEMA cron TO postgres;
GRANT SELECT ON cron.job TO postgres;
GRANT INSERT, SELECT ON pg_temp.sent_widget_notifications TO postgres;

-- A real Focus trigger captures the redacted event even if initial transport throws.
CREATE OR REPLACE FUNCTION nanoflow_internal.dispatch_widget_notify(p_event_id uuid, p_payload jsonb)
RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog AS $failing_transport$
BEGIN
  RAISE EXCEPTION 'Synthetic dispatch failure';
END;
$failing_transport$;

DO $capture$
DECLARE
  fixture_user_id constant uuid := '89898989-8900-4898-8989-898989898901';
  device_id constant uuid := '89898989-8900-4898-8989-898989898902';
  session_id constant uuid := '89898989-8900-4898-8989-898989898903';
BEGIN
  INSERT INTO auth.users(id) VALUES (fixture_user_id);
  INSERT INTO public.widget_devices(id,user_id,platform,installation_id,secret_hash,
    binding_generation,expires_at,last_bound_user_hash,push_token)
  VALUES (device_id,fixture_user_id,'android-widget','outbox-synthetic-install','synthetic-secret-hash',
    1,clock_timestamp()+interval '1 day','synthetic-owner-hash','outbox-synthetic-push');
  INSERT INTO public.widget_instances(id,device_id,user_id,platform,host_instance_id,size_bucket,binding_generation)
    VALUES ('89898989-8900-4898-8989-898989898904',device_id,fixture_user_id,'android-widget','420','compact',1);
  INSERT INTO public.focus_sessions(id,user_id,started_at,session_state)
    VALUES (session_id,fixture_user_id,clock_timestamp(),
      '{"focusMode":true,"entries":[{"taskId":"main","expectedMinutes":15,"title":"local-only-fixture"}]}');
  UPDATE public.focus_sessions SET session_state = jsonb_set(session_state,'{entries,0,expectedMinutes}','45')
    WHERE id = session_id;
  IF (SELECT count(*) FROM nanoflow_internal.widget_notify_outbox AS item WHERE item.owner_id = fixture_user_id
    AND item.payload->'record'->>'id' = session_id::text AND item.request_id IS NULL AND item.attempts = 0) <> 2 THEN
    RAISE EXCEPTION 'Initial transport failure lost the committed notification';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nanoflow_internal.widget_notify_outbox AS item WHERE item.owner_id = fixture_user_id
    AND item.payload->>'type' = 'UPDATE' AND item.payload->'widget_focus_changed' = 'true'::jsonb AND item.payload->'durable_dispatch' = 'true'::jsonb
    AND NOT (item.payload->'record' ? 'session_state') AND NOT (item.payload->'old_record' ? 'session_state')) THEN
    RAISE EXCEPTION 'Focus estimate change indicator or redacted payload was lost';
  END IF;
END;
$capture$;

-- Exercise a self-hosted database without the scheduler while retaining the same trigger.
UPDATE cron.job SET active = false;
CREATE OR REPLACE FUNCTION nanoflow_internal.dispatch_widget_notify(p_event_id uuid, p_payload jsonb)
RETURNS bigint LANGUAGE sql SET search_path = pg_catalog AS $direct_transport$
  INSERT INTO pg_temp.sent_widget_notifications(event_id, payload) VALUES (p_event_id, p_payload)
    RETURNING request_id;
$direct_transport$;

DO $direct$
DECLARE
  session_id constant uuid := '89898989-8900-4898-8989-898989898903';
BEGIN
  UPDATE public.focus_sessions SET session_state = jsonb_set(session_state,'{entries,0,expectedMinutes}','60')
    WHERE id = session_id;
  ALTER SCHEMA cron RENAME TO widget_notify_test_cron;
  UPDATE public.focus_sessions SET session_state = jsonb_set(session_state,'{entries,0,expectedMinutes}','75')
    WHERE id = session_id;
  IF (SELECT count(*) FROM pg_temp.sent_widget_notifications
    WHERE payload->'record'->>'id' = session_id::text AND payload->>'type' = 'UPDATE'
      AND payload->'widget_focus_changed' = 'true'::jsonb AND NOT (payload ? 'durable_dispatch')) <> 2 THEN
    RAISE EXCEPTION 'Focus changes must use direct delivery when the scheduler is unavailable';
  END IF;
  IF (SELECT count(*) FROM nanoflow_internal.widget_notify_outbox
    WHERE payload->'record'->>'id' = session_id::text) <> 2 THEN
    RAISE EXCEPTION 'The self-hosted fallback inserted an event into a queue without a consumer';
  END IF;
END;
$direct$;

ROLLBACK;
