BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

-- The transport webhook id remains the primary idempotency key. This additive
-- key only collapses equivalent Focus lifecycle notifications that arrive from
-- the PWA direct path and the committed database trigger with different ids.
ALTER TABLE public.widget_notify_events
  ADD COLUMN IF NOT EXISTS semantic_event_id TEXT;

DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.widget_notify_events'::regclass
      AND attname = 'semantic_event_id'
      AND NOT attisdropped
      AND atttypid = 'text'::regtype
  ) THEN
    RAISE EXCEPTION 'Unexpected widget_notify_events semantic_event_id column';
  END IF;
END;
$guard$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_widget_notify_events_semantic_event_id
  ON public.widget_notify_events (semantic_event_id)
  WHERE semantic_event_id IS NOT NULL;

COMMENT ON COLUMN public.widget_notify_events.semantic_event_id IS
  'Optional deterministic cross-channel Focus lifecycle identity; NULL for legacy rows and non-lifecycle events.';

-- The losing transport has no receipt of its own. The linked Edge response can
-- identify the canonical receipt, whose status still determines settlement.
CREATE OR REPLACE FUNCTION nanoflow_internal.drain_widget_notify_outbox()
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $worker$
DECLARE
  item nanoflow_internal.widget_notify_outbox%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_http integer;
  v_retry_after integer;
  v_response_at timestamptz;
  v_next_due_at timestamptz;
  v_receipt text;
  v_semantic_receipt text;
  v_focus_lifecycle text;
  v_deadline timestamptz;
  v_quota_due_at timestamptz;
  v_outcome text;
  v_next_request bigint;
BEGIN
  FOR item IN
    SELECT * FROM nanoflow_internal.widget_notify_outbox
    WHERE outcome IS NULL AND due_at <= v_now
    ORDER BY due_at, event_id LIMIT 100 FOR UPDATE SKIP LOCKED
  LOOP
    SELECT status_code, response_headers.semantic_receipt, response_headers.retry_seconds, response.created
      INTO v_http, v_semantic_receipt, v_retry_after, v_response_at
    FROM net._http_response AS response
    LEFT JOIN LATERAL (
      SELECT max(CASE WHEN lower(key) = 'retry-after' AND value ~ '^[0-9]{1,10}$'
        THEN least(value::bigint, 86400) END)::integer AS retry_seconds,
        CASE WHEN count(*) FILTER (WHERE lower(key) = 'x-nanoflow-widget-semantic-receipt') = 1
          THEN max(value) FILTER (WHERE lower(key) = 'x-nanoflow-widget-semantic-receipt') END AS semantic_receipt
      FROM jsonb_each_text(CASE WHEN jsonb_typeof(response.headers) = 'object' THEN response.headers ELSE '{}'::jsonb END)
    ) AS response_headers ON true
    WHERE response.id = item.request_id AND response.timed_out IS NOT TRUE AND response.error_msg IS NULL;

    -- Count the backoff from the response, even if cron saw it after a pause.
    v_response_at := least(v_now, greatest(item.created_at, coalesce(v_response_at, v_now)));

    SELECT last_status INTO v_receipt FROM public.widget_notify_events
      WHERE webhook_id = item.event_id::text;

    IF v_receipt IS NULL AND v_semantic_receipt IS NOT NULL AND item.payload->>'table' = 'focus_sessions' THEN
      v_focus_lifecycle := CASE
        WHEN item.payload->>'type' = 'INSERT' AND item.payload #> '{record,ended_at}' = 'null'::jsonb THEN 'start'
        WHEN item.payload->>'type' = 'DELETE' AND item.payload #> '{old_record,ended_at}' = 'null'::jsonb THEN 'end'
        WHEN item.payload->>'type' = 'UPDATE'
          AND item.payload->'widget_focus_changed' IS DISTINCT FROM 'true'::jsonb
          AND item.payload #> '{old_record,ended_at}' = 'null'::jsonb
          AND nullif(btrim(item.payload #>> '{record,ended_at}'), '') IS NOT NULL THEN 'end'
      END;
      IF v_semantic_receipt = 'widget-focus-v1:' || item.owner_id::text || ':'
        || lower(coalesce(item.payload #>> '{record,id}', item.payload #>> '{old_record,id}')) || ':' || v_focus_lifecycle THEN
        SELECT last_status INTO v_receipt FROM public.widget_notify_events
          WHERE semantic_event_id = v_semantic_receipt AND source_table = 'focus_sessions';
      END IF;
    END IF;

    v_deadline := coalesce(item.retry_deadline_at, item.created_at + interval '1 hour');
    v_quota_due_at := NULL;
    -- Only a matching quota receipt and response can extend the transport retry horizon.
    IF v_retry_after > 0 AND ((v_http = 429 AND v_receipt = 'rate-deferred')
      OR (v_http = 202 AND v_receipt = 'rate-limited')) THEN
      v_quota_due_at := v_response_at + make_interval(secs => v_retry_after);
      IF v_quota_due_at < item.created_at + interval '24 hours' THEN
        v_deadline := greatest(v_deadline, least(v_quota_due_at + interval '1 hour', item.created_at + interval '24 hours'));
      END IF;
    END IF;
    v_outcome := CASE
      WHEN v_receipt = 'accepted-fanout' THEN 'delivered'
      WHEN v_receipt IN ('skipped-no-user', 'skipped-no-devices', 'skipped-disabled',
        'throttled', 'quota-disabled', 'accepted-dry-run') THEN 'skipped'
      WHEN v_receipt = 'fanout-failed' THEN 'failed'
      WHEN v_http BETWEEN 400 AND 499 AND v_http NOT IN (408, 409, 425, 429) THEN 'failed'
      WHEN v_quota_due_at >= item.created_at + interval '24 hours' THEN 'failed'
      WHEN item.attempts >= 6 OR v_now >= v_deadline THEN 'failed'
    END;
    -- A task event may outlive its project or a transfer of ownership. Do not route it to a new owner.
    IF v_outcome IS NULL AND item.payload->>'table' = 'tasks' AND NOT EXISTS (
      SELECT 1 FROM public.projects WHERE id = coalesce(
        item.payload #>> '{record,project_id}', item.payload #>> '{old_record,project_id}')::uuid
        AND owner_id = item.owner_id
    ) THEN
      v_outcome := 'skipped';
    END IF;

    IF v_outcome IS NOT NULL THEN
      UPDATE nanoflow_internal.widget_notify_outbox SET outcome = v_outcome, finished_at = v_now,
        last_http_status = coalesce(v_http, last_http_status), payload = CASE WHEN v_outcome = 'failed' THEN payload END
        WHERE event_id = item.event_id;
      CONTINUE;
    END IF;

    IF item.request_id IS NOT NULL THEN
      v_next_due_at := least(v_deadline, greatest(coalesce(v_quota_due_at, v_response_at),
        v_response_at + make_interval(secs => greatest(least(coalesce(v_retry_after, 0), 3600),
          15 * (1 << least(item.attempts - 1, 5))))));
      IF v_next_due_at > v_now THEN
        UPDATE nanoflow_internal.widget_notify_outbox SET request_id = NULL,
          last_http_status = coalesce(v_http, last_http_status),
          retry_deadline_at = v_deadline, due_at = v_next_due_at
          WHERE event_id = item.event_id;
        CONTINUE;
      END IF;
    END IF;

    BEGIN
      v_next_request := nanoflow_internal.dispatch_widget_notify(item.event_id, item.payload);
    EXCEPTION WHEN OTHERS THEN
      RAISE LOG 'widget-notify retry dispatch failed [%]', SQLSTATE;
      v_next_request := NULL;
    END;
    UPDATE nanoflow_internal.widget_notify_outbox SET request_id = v_next_request,
      last_http_status = coalesce(v_http, last_http_status), retry_deadline_at = v_deadline,
      attempts = attempts + 1, due_at = v_now + interval '65 seconds'
      WHERE event_id = item.event_id;
  END LOOP;

  WITH expired AS (
    SELECT event_id FROM nanoflow_internal.widget_notify_outbox
    WHERE outcome IS NOT NULL AND finished_at < v_now - interval '7 days'
    ORDER BY finished_at, event_id LIMIT 1000 FOR UPDATE SKIP LOCKED
  )
  DELETE FROM nanoflow_internal.widget_notify_outbox AS outbox USING expired
    WHERE outbox.event_id = expired.event_id;
END;
$worker$;

COMMIT;
