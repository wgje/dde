BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

-- Replace only the reviewed production webhook or this migration's own definitions.
DO $guard$
DECLARE
  v_webhook_body text;
  v_projection_body text;
BEGIN
  SELECT prosrc INTO v_webhook_body FROM pg_proc
  WHERE oid = to_regprocedure('public.invoke_widget_notify_webhook()');
  IF v_webhook_body IS NULL OR md5(v_webhook_body) NOT IN (
    '22c1c187ac9026cd2f51ee1edc2ff64e',
    '3062481c25bc11d9c07d493f9ec396f2'
  ) THEN
    RAISE EXCEPTION 'Unexpected invoke_widget_notify_webhook preimage';
  END IF;

  SELECT prosrc INTO v_projection_body FROM pg_proc
  WHERE oid = to_regprocedure('public.widget_focus_notify_projection(jsonb)');
  IF v_projection_body IS NOT NULL AND md5(v_projection_body) <> 'b730a6ed9f4efeca84fa7821bd7e8afa' THEN
    RAISE EXCEPTION 'Unexpected widget_focus_notify_projection preimage';
  END IF;
END;
$guard$;

-- Only the semantic change flag leaves the database.
CREATE OR REPLACE FUNCTION public.widget_focus_notify_projection(p_state jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path TO pg_catalog
AS $function$
  SELECT jsonb_build_array(
    p_state->'focusMode',
    p_state #> '{session,mainTaskId}',
    p_state #> '{session,comboSelectIds}',
    p_state #> '{session,backupIds}',
    p_state->'isActive',
    p_state->'commandCenterOrderIds',
    p_state #> '{focusSessionState,isActive}',
    p_state #> '{focusSessionState,commandCenterOrderIds}',
    jsonb_object_agg(slots.name, (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_array(
          entry.value->'taskId', entry.value->'isMain', entry.value->'isMaster',
          entry.value->'status', entry.value->'focusStatus', entry.value->'lane',
          entry.value->'manualOrder', entry.value->'dockedOrder',
          entry.value->'waitMinutes', entry.value->'waitStartedAt', entry.value->'waitEndAt'
        ) ORDER BY entry.position
      ), '[]'::jsonb)
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(slots.items) = 'array' THEN slots.items ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS entry(value, position)
    ))
  )
  FROM (VALUES
    ('entries', p_state->'entries'),
    ('command-center', p_state->'commandCenterTasks'),
    ('combo', p_state->'comboSelectTasks'),
    ('backup', p_state->'backupTasks'),
    ('nested-command-center', p_state #> '{focusSessionState,commandCenterTasks}'),
    ('nested-combo', p_state #> '{focusSessionState,comboSelectTasks}'),
    ('nested-backup', p_state #> '{focusSessionState,backupTasks}')
  ) AS slots(name, items);
$function$;

REVOKE ALL ON FUNCTION public.widget_focus_notify_projection(jsonb) FROM PUBLIC, anon, authenticated;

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

REVOKE ALL ON FUNCTION public.invoke_widget_notify_webhook() FROM PUBLIC, anon, authenticated;

COMMIT;
