-- Switch back to the reviewed direct webhook after exporting the queue and pausing its cron job.
-- Keep the outbox, acceptance metadata and projection available for inspection and recovery.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog;

LOCK TABLE nanoflow_internal.widget_notify_outbox IN ACCESS EXCLUSIVE MODE;

DO $guard$
DECLARE
  v_trigger oid := to_regprocedure('public.invoke_widget_notify_webhook()');
  v_drain oid := to_regprocedure('nanoflow_internal.drain_widget_notify_outbox()');
  v_job record;
  v_job_id bigint;
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    FOR v_job IN SELECT * FROM cron.job WHERE jobname = 'nanoflow-widget-notify-outbox' LOOP
      IF v_job_id IS NOT NULL OR v_job.username IS DISTINCT FROM current_user::text
         OR v_job.database IS DISTINCT FROM current_database()::text
         OR v_job.schedule IS DISTINCT FROM '* * * * *'
         OR v_job.command IS DISTINCT FROM 'SELECT nanoflow_internal.drain_widget_notify_outbox();' THEN
        RAISE EXCEPTION 'Unexpected widget notify outbox cron job';
      END IF;
      IF v_job.active OR EXISTS (SELECT 1 FROM cron.job_run_details WHERE jobid = v_job.jobid AND end_time IS NULL) THEN
        RAISE EXCEPTION 'Pause the widget notify outbox cron job and wait for its active run to exit';
      END IF;
      v_job_id := v_job.jobid;
    END LOOP;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_trigger AND proowner = current_user::regrole
    AND encode(sha256(convert_to(pg_get_functiondef(oid), 'UTF8')), 'hex') =
      '350c0d29628dcb2ad93dbb4b21e6d50069a157c516a8e2687060e1f0c32e2c16')
    OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_drain AND proowner = current_user::regrole
      AND encode(sha256(convert_to(pg_get_functiondef(oid), 'UTF8')), 'hex') =
        '9ecf66bcf552da600ab428ba13ac6c0050dbd216cc3da311df77615d24f3c256') THEN
    RAISE EXCEPTION 'Unexpected widget notify outbox rollback definitions';
  END IF;
  IF v_job_id IS NOT NULL THEN
    IF NOT cron.unschedule(v_job_id) THEN
      RAISE EXCEPTION 'Could not remove the paused widget notify outbox cron job';
    END IF;
  END IF;
END;
$guard$;

CREATE OR REPLACE FUNCTION public.invoke_widget_notify_webhook()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'vault', 'extensions'
AS $function$
DECLARE
  v_base_url TEXT;
  v_secret TEXT;
  v_timestamp TEXT;
  v_event_id TEXT;
  v_payload JSONB;
  v_signature TEXT;
  v_new_record JSONB := NULL;
  v_old_record JSONB := NULL;
  v_widget_focus_changed BOOLEAN := FALSE;
BEGIN
  v_base_url := public.get_vault_secret('widget_notify_base_url');
  v_secret := regexp_replace(trim(public.get_vault_secret('widget_notify_webhook_secret')), '^v1,whsec_', '');

  IF COALESCE(trim(v_base_url), '') = '' OR COALESCE(v_secret, '') = '' THEN
    RAISE LOG 'widget-notify webhook secrets are missing; skip enqueue';
    RETURN NULL;
  END IF;

  v_timestamp := floor(extract(epoch FROM clock_timestamp()))::bigint::text;
  v_event_id := extensions.gen_random_uuid()::text;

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
    -- 兜底：未识别的表使用全量 to_jsonb（不会走到这里，因为触发器只绑定上述四张表）。
    IF TG_OP <> 'DELETE' THEN v_new_record := to_jsonb(NEW); END IF;
    IF TG_OP <> 'INSERT' THEN v_old_record := to_jsonb(OLD); END IF;
  END IF;

  v_payload := jsonb_build_object(
    'type', TG_OP,
    'table', TG_TABLE_NAME,
    'schema', TG_TABLE_SCHEMA,
    'record', v_new_record,
    'old_record', v_old_record
  );

  IF v_widget_focus_changed THEN
    v_payload := v_payload || jsonb_build_object('widget_focus_changed', true);
  END IF;

  v_signature := encode(
    extensions.hmac(
      convert_to(v_event_id || '.' || v_timestamp || '.' || v_payload::text, 'utf8'),
      convert_to(v_secret, 'utf8'),
      'sha256'
    ),
    'hex'
  );

  PERFORM net.http_post(
    url := rtrim(v_base_url, '/') || '/functions/v1/widget-notify',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-widget-webhook-event-id', v_event_id,
      'x-widget-webhook-timestamp', v_timestamp,
      'x-widget-webhook-signature', v_signature
    ),
    body := v_payload,
    timeout_milliseconds := 30000
  );

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE LOG 'widget-notify webhook enqueue failed: %', SQLERRM;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.invoke_widget_notify_webhook() FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION nanoflow_internal.drain_widget_notify_outbox() RESTRICT;
COMMIT;
