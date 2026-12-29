BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

DO $guard$
DECLARE
  v_projection_body text;
BEGIN
  SELECT prosrc INTO v_projection_body FROM pg_proc
  WHERE oid = to_regprocedure('public.widget_focus_notify_projection(jsonb)');
  IF v_projection_body IS NULL OR md5(v_projection_body) NOT IN (
    'b730a6ed9f4efeca84fa7821bd7e8afa',
    '1937a490d307b9d9d7bbbb8af3c83d09'
  ) THEN
    RAISE EXCEPTION 'Unexpected widget_focus_notify_projection preimage';
  END IF;
END;
$guard$;

-- Estimates affect the widget summary. The signed webhook still carries only a change flag.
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
          entry.value->'waitMinutes', entry.value->'waitStartedAt', entry.value->'waitEndAt',
          CASE WHEN slots.name = 'entries' THEN entry.value->'expectedMinutes'
               ELSE entry.value->'estimatedMinutes' END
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

COMMIT;
