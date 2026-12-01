-- Restore compatibility with the currently deployed client before shipping the canary-aware client.
DO $rollback$
DECLARE
  v_name text;
  v_oid regprocedure;
  v_definition text;
  v_targets text[] := ARRAY[
    'sync_upsert_task', 'sync_upsert_connection', 'sync_upsert_blackbox_entry', 'sync_upsert_project',
    'sync_delete_project', 'sync_delete_tasks', 'sync_upsert_focus_session',
    'sync_upsert_routine_task', 'sync_increment_routine_completion',
    'sync_upsert_user_preferences', 'sync_apply_offline_command'
  ];
BEGIN
  FOREACH v_name IN ARRAY v_targets LOOP
    v_oid := to_regprocedure(format('public.%I(jsonb)', v_name));
    IF v_oid IS NULL THEN
      RAISE EXCEPTION 'required canary rollback RPC missing: %', v_name;
    END IF;
    v_definition := pg_get_functiondef(v_oid);
    IF position('sync_assert_rpc_canary_authorized(payload)' IN v_definition) = 0 THEN
      CONTINUE;
    END IF;
    v_definition := regexp_replace(
      v_definition,
      E'(BEGIN[[:space:]]*)PERFORM public\\.sync_assert_rpc_canary_authorized\\(payload\\);[[:space:]]*',
      E'\\1',
      1,
      1,
      'i'
    );
    IF position('sync_assert_rpc_canary_authorized(payload)' IN v_definition) > 0 THEN
      RAISE EXCEPTION 'canary rollback failed to remove guard from %', v_name;
    END IF;
    EXECUTE v_definition;
  END LOOP;
END;
$rollback$;

DROP FUNCTION IF EXISTS public.sync_check_protocol_for_installation(text);
DROP FUNCTION IF EXISTS public.sync_assert_rpc_canary_authorized(jsonb);
DROP TABLE IF EXISTS public.sync_rpc_canary_devices;
