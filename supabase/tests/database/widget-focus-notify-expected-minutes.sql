-- Exercise the same OLD/NEW projection comparison as the Focus UPDATE webhook.
DO $test$
DECLARE
  v_old jsonb := '{"focusMode":true,"entries":[{"taskId":"main","expectedMinutes":15}],"commandCenterTasks":[{"taskId":"main","estimatedMinutes":15}],"focusSessionState":{"commandCenterTasks":[{"taskId":"main","estimatedMinutes":15}]}}';
  v_projection jsonb := public.widget_focus_notify_projection(v_old);
  v_path text[];
BEGIN
  FOR v_path IN SELECT path FROM (VALUES
    (ARRAY['entries', '0', 'expectedMinutes']),
    (ARRAY['commandCenterTasks', '0', 'estimatedMinutes']),
    (ARRAY['focusSessionState', 'commandCenterTasks', '0', 'estimatedMinutes'])
  ) AS estimates(path) LOOP
    IF public.widget_focus_notify_projection(jsonb_set(v_old, v_path, '45'))
        IS NOT DISTINCT FROM v_projection THEN
      RAISE EXCEPTION 'Widget did not mark estimate change at % as dirty', v_path;
    END IF;
    IF public.widget_focus_notify_projection(jsonb_set(v_old, v_path, 'null'))
        IS NOT DISTINCT FROM v_projection THEN
      RAISE EXCEPTION 'Widget did not mark cleared estimate at % as dirty', v_path;
    END IF;
  END LOOP;

  IF public.widget_focus_notify_projection(jsonb_set(v_old, '{savedAt}', '123'))
      IS DISTINCT FROM v_projection THEN
    RAISE EXCEPTION 'Timestamp-only update dirtied the widget';
  END IF;
  IF public.widget_focus_notify_projection(v_old #- '{entries,0,expectedMinutes}')
      IS DISTINCT FROM public.widget_focus_notify_projection(
        jsonb_set(v_old, '{entries,0,expectedMinutes}', 'null')) THEN
    RAISE EXCEPTION 'Absent and cleared estimates produced different projections';
  END IF;
END;
$test$;
