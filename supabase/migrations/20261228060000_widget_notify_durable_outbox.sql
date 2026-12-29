BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog;

DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc
    WHERE oid = to_regprocedure('public.widget_focus_notify_projection(jsonb)')
      AND prorettype = 'jsonb'::regtype AND provolatile = 'i'
      AND md5(prosrc) = '1937a490d307b9d9d7bbbb8af3c83d09') THEN
    RAISE EXCEPTION 'Apply the Focus expected-minutes notification projection before activation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.widget_notify_events'::regclass AND attname = 'accepted_device_bindings'
      AND NOT attisdropped AND atttypid = 'text[]'::regtype) THEN
    RAISE EXCEPTION 'Apply widget notify delivery receipt preparation before activation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc
    WHERE oid = to_regprocedure('public.invoke_widget_notify_webhook()')
      AND md5(prosrc) IN ('3062481c25bc11d9c07d493f9ec396f2', '94df91fd279367afdbf4cf1e4e5f9568', '7fe99423eaa5aabb40c1cde6bc7958d4', '268adb12fcb75b00f5e9b588fd596e70', 'cb034eae2082f1ce72b379ed06635a0a')) THEN
    RAISE EXCEPTION 'Unexpected widget notify trigger preimage';
  END IF;
END;
$guard$;

CREATE TABLE IF NOT EXISTS nanoflow_internal.widget_notify_outbox (
  event_id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  payload jsonb,
  request_id bigint,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 6),
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retry_deadline_at timestamptz,
  finished_at timestamptz,
  outcome text CHECK (outcome IN ('delivered', 'skipped', 'failed')),
  last_http_status integer,
  CHECK ((finished_at IS NULL) = (outcome IS NULL)),
  CHECK (outcome IS NOT NULL OR payload IS NOT NULL)
);
ALTER TABLE nanoflow_internal.widget_notify_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE nanoflow_internal.widget_notify_outbox FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE nanoflow_internal.widget_notify_outbox FROM PUBLIC, anon, authenticated, service_role;
CREATE INDEX IF NOT EXISTS widget_notify_outbox_due_idx
  ON nanoflow_internal.widget_notify_outbox (due_at, event_id) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS widget_notify_outbox_finished_idx
  ON nanoflow_internal.widget_notify_outbox (finished_at, event_id) WHERE outcome IS NOT NULL;

CREATE OR REPLACE FUNCTION nanoflow_internal.dispatch_widget_notify(p_event_id uuid, p_payload jsonb)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $dispatch$
DECLARE
  v_base_url text := public.get_vault_secret('widget_notify_base_url');
  v_secret text := regexp_replace(trim(public.get_vault_secret('widget_notify_webhook_secret')), '^v1,whsec_', '');
  v_timestamp text := floor(extract(epoch FROM clock_timestamp()))::bigint::text;
BEGIN
  IF nullif(trim(v_base_url), '') IS NULL OR nullif(v_secret, '') IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN net.http_post(
    url := rtrim(v_base_url, '/') || '/functions/v1/widget-notify',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-widget-webhook-event-id', p_event_id::text,
      'x-widget-webhook-timestamp', v_timestamp,
      'x-widget-webhook-signature', encode(extensions.hmac(
        convert_to(p_event_id::text || '.' || v_timestamp || '.' || p_payload::text, 'utf8'),
        convert_to(v_secret, 'utf8'), 'sha256'), 'hex')
    ),
    body := p_payload,
    timeout_milliseconds := 30000
  );
END;
$dispatch$;
REVOKE ALL ON FUNCTION nanoflow_internal.dispatch_widget_notify(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.invoke_widget_notify_webhook()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'vault', 'extensions'
AS $function$
DECLARE
  v_event_id uuid;
  v_owner uuid;
  v_payload jsonb;
  v_request_id bigint;
  v_scheduler_active boolean := false;
  v_new_record JSONB := NULL;
  v_old_record JSONB := NULL;
  v_widget_focus_changed BOOLEAN := FALSE;
BEGIN
  -- 按表分发构造最小化 record / old_record，避免 to_jsonb(NEW) 把 session_state 等
  -- 大字段夹带进去（曾导致 pg_net 5s 超时丢事件）。
  IF TG_TABLE_NAME = 'focus_sessions' THEN
    IF TG_OP <> 'DELETE' THEN
      v_new_record := jsonb_build_object(
        'id', NEW.id,
        'user_id', NEW.user_id,
        'started_at', NEW.started_at,
        'ended_at', NEW.ended_at,
        'updated_at', NEW.updated_at
      );
    END IF;
    IF TG_OP <> 'INSERT' THEN
      v_old_record := jsonb_build_object(
        'id', OLD.id,
        'user_id', OLD.user_id,
        'started_at', OLD.started_at,
        'ended_at', OLD.ended_at,
        'updated_at', OLD.updated_at
      );
    END IF;
    IF TG_OP = 'UPDATE' THEN
      IF NEW.ended_at IS NULL AND OLD.ended_at IS NULL
        AND NEW.id = OLD.id AND NEW.user_id = OLD.user_id
        AND NEW.session_state IS DISTINCT FROM OLD.session_state THEN
        v_widget_focus_changed := public.widget_focus_notify_projection(NEW.session_state)
          IS DISTINCT FROM public.widget_focus_notify_projection(OLD.session_state);
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'black_box_entries' THEN
    IF TG_OP <> 'DELETE' THEN
      v_new_record := jsonb_build_object(
        'id', NEW.id,
        'user_id', NEW.user_id,
        'updated_at', NEW.updated_at,
        'created_at', NEW.created_at
      );
    END IF;
    IF TG_OP <> 'INSERT' THEN
      v_old_record := jsonb_build_object(
        'id', OLD.id,
        'user_id', OLD.user_id,
        'updated_at', OLD.updated_at,
        'created_at', OLD.created_at
      );
    END IF;
  ELSIF TG_TABLE_NAME = 'tasks' THEN
    IF TG_OP <> 'DELETE' THEN
      v_new_record := jsonb_build_object(
        'id', NEW.id,
        'project_id', NEW.project_id,
        'updated_at', NEW.updated_at,
        'deleted_at', NEW.deleted_at,
        'created_at', NEW.created_at
      );
    END IF;
    IF TG_OP <> 'INSERT' THEN
      v_old_record := jsonb_build_object(
        'id', OLD.id,
        'project_id', OLD.project_id,
        'updated_at', OLD.updated_at,
        'deleted_at', OLD.deleted_at,
        'created_at', OLD.created_at
      );
    END IF;
  ELSIF TG_TABLE_NAME = 'projects' THEN
    IF TG_OP <> 'DELETE' THEN
      v_new_record := jsonb_build_object(
        'id', NEW.id,
        'owner_id', NEW.owner_id,
        'updated_at', NEW.updated_at,
        'deleted_at', NEW.deleted_at
      );
    END IF;
    IF TG_OP <> 'INSERT' THEN
      v_old_record := jsonb_build_object(
        'id', OLD.id,
        'owner_id', OLD.owner_id,
        'updated_at', OLD.updated_at,
        'deleted_at', OLD.deleted_at
      );
    END IF;
  ELSE
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'tasks' THEN
    SELECT owner_id INTO v_owner FROM public.projects
      WHERE id = coalesce(v_new_record->>'project_id', v_old_record->>'project_id')::uuid;
  ELSIF TG_TABLE_NAME = 'projects' THEN
    v_owner := coalesce(v_new_record->>'owner_id', v_old_record->>'owner_id')::uuid;
  ELSE
    v_owner := coalesce(v_new_record->>'user_id', v_old_record->>'user_id')::uuid;
  END IF;

  -- New registrations fetch their own initial summary. Queue only events with a current recipient.
  IF v_owner IS NULL OR NOT EXISTS (SELECT 1 FROM public.list_widget_notify_devices(v_owner, 1)) THEN
    RETURN NULL;
  END IF;

  v_payload := jsonb_build_object(
    'type', TG_OP,
    'table', TG_TABLE_NAME,
    'schema', TG_TABLE_SCHEMA,
    'durable_dispatch', true,
    'record', v_new_record,
    'old_record', v_old_record
  );

  IF TG_TABLE_NAME = 'tasks' THEN
    v_payload := v_payload || jsonb_build_object('expected_owner_id', v_owner);
  END IF;

  IF v_widget_focus_changed THEN
    v_payload := v_payload || jsonb_build_object('widget_focus_changed', true);
  END IF;

  v_event_id := gen_random_uuid();
  IF to_regclass('cron.job') IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'nanoflow-widget-notify-outbox'
      AND username = current_user AND database = current_database() AND active
      AND command = 'SELECT nanoflow_internal.drain_widget_notify_outbox();') INTO v_scheduler_active;
  END IF;
  IF NOT v_scheduler_active THEN
    -- Preserve direct delivery while the durable job is unavailable or intentionally paused.
    PERFORM nanoflow_internal.dispatch_widget_notify(v_event_id, v_payload - 'durable_dispatch');
    RETURN NULL;
  END IF;

  INSERT INTO nanoflow_internal.widget_notify_outbox (event_id, owner_id, payload)
    VALUES (v_event_id, v_owner, v_payload);

  -- A transport failure rolls back only its subtransaction. The outbox row remains available to cron.
  BEGIN
    v_request_id := nanoflow_internal.dispatch_widget_notify(v_event_id, v_payload);
    IF v_request_id IS NOT NULL THEN
      UPDATE nanoflow_internal.widget_notify_outbox SET
        request_id = v_request_id, attempts = 1, due_at = clock_timestamp() + interval '65 seconds'
        WHERE event_id = v_event_id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'widget-notify initial dispatch failed [%]', SQLSTATE;
  END;

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE LOG 'widget-notify outbox capture failed [%]', SQLSTATE;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.invoke_widget_notify_webhook() FROM PUBLIC, anon, authenticated, service_role;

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
    SELECT status_code, max_retry.seconds, response.created
      INTO v_http, v_retry_after, v_response_at
    FROM net._http_response AS response
    LEFT JOIN LATERAL (
      SELECT max(least(value::bigint, 86400))::integer AS seconds
      FROM jsonb_each_text(CASE WHEN jsonb_typeof(response.headers) = 'object' THEN response.headers ELSE '{}'::jsonb END)
      WHERE lower(key) = 'retry-after' AND value ~ '^[0-9]{1,10}$'
    ) AS max_retry ON true
    WHERE response.id = item.request_id AND response.timed_out IS NOT TRUE AND response.error_msg IS NULL;

    -- Count the backoff from the response, even if cron saw it after a pause.
    v_response_at := least(v_now, greatest(item.created_at, coalesce(v_response_at, v_now)));

    SELECT last_status INTO v_receipt FROM public.widget_notify_events
      WHERE webhook_id = item.event_id::text;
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
REVOKE ALL ON FUNCTION nanoflow_internal.drain_widget_notify_outbox()
  FROM PUBLIC, anon, authenticated, service_role;

DO $schedule$
DECLARE
  v_name CONSTANT text := 'nanoflow-widget-notify-outbox';
  v_command CONSTANT text := 'SELECT nanoflow_internal.drain_widget_notify_outbox();';
  v_count integer;
  v_matches boolean;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'pg_cron is unavailable; widget notifications will use direct delivery';
    RETURN;
  END IF;
  SELECT count(*)::integer, bool_and(database = current_database() AND username = current_user
    AND schedule = '* * * * *' AND command = v_command AND active)
    INTO v_count, v_matches FROM cron.job WHERE jobname = v_name;
  IF v_count = 0 THEN
    PERFORM cron.schedule(v_name, '* * * * *', v_command);
  ELSIF v_count <> 1 OR v_matches IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Unexpected widget notify outbox schedule';
  END IF;
END;
$schedule$;

COMMIT;
