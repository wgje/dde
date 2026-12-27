-- Restore the webhook definition verified before 20261225150000.
-- Source: 20260421054415_widget_notify_webhook_if_elsif_fix.sql.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

DO $guard$
DECLARE
  v_webhook_id oid := to_regprocedure('public.invoke_widget_notify_webhook()');
  v_projection_id oid := to_regprocedure('public.widget_focus_notify_projection(jsonb)');
  v_webhook_sha text := encode(sha256(convert_to(pg_get_functiondef(v_webhook_id), 'UTF8')), 'hex');
  v_projection_sha text := encode(sha256(convert_to(pg_get_functiondef(v_projection_id), 'UTF8')), 'hex');
BEGIN
  IF v_webhook_sha = '5cafd8c0995137cfd20d7c05947dfb5aca833edafb124e5029fd7620b3f9376d'
     AND v_projection_id IS NULL THEN
    RETURN;
  END IF;
  IF v_webhook_sha IS DISTINCT FROM '1a55fb5a245759b767a7f8c2b6a639a91297bb85e426481305b9d3b10f9c44f7'
     OR v_projection_sha IS DISTINCT FROM 'a82109149f947f8fe114ef31d8f3e5d499ace9a94392e5e6793695a48c56fbe6' THEN
    RAISE EXCEPTION 'Unexpected widget notification rollback definitions';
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

DROP FUNCTION IF EXISTS public.widget_focus_notify_projection(jsonb) RESTRICT;
COMMIT;
