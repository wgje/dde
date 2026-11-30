-- Converge production sync RPC entry points onto the replay-digest wrapper.
--
-- Production currently exposes the pre-20260628 bodies for five sync RPCs:
--   sync_upsert_project, sync_upsert_connection, sync_upsert_blackbox_entry,
--   sync_delete_tasks, sync_delete_project
-- Their rows in sync_operation_log therefore carry no payload_digest, so an
-- operation_id retried with a different payload can replay an old result and
-- silently drop the new write.  The task/focus/routine paths already use the
-- replay helper.  This migration preserves the current (latest) bodies by
-- renaming them to the reviewed unguarded helpers, then adds only the replay
-- guard and the bounded delete input checks in front.
--
-- This is a forward convergence migration.  It is not a replay of the whole
-- 20260628 historical migration and does not touch task/focus/routine helpers.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $converge$
DECLARE
  target RECORD;
  source_definition TEXT;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('sync_upsert_project'),
      ('sync_upsert_connection'),
      ('sync_upsert_blackbox_entry'),
      ('sync_delete_tasks'),
      ('sync_delete_project')
    ) AS t(fn)
  LOOP
    IF to_regprocedure(format('public.%I(jsonb)', target.fn)) IS NULL THEN
      RAISE EXCEPTION 'sync RPC source missing: %', target.fn;
    END IF;

    IF to_regprocedure(format('public.%I__unguarded_20260628(jsonb)', target.fn)) IS NULL THEN
      SELECT pg_get_functiondef(format('public.%I(jsonb)', target.fn)::regprocedure)
        INTO source_definition;
      IF position(format('%I__unguarded_20260628', target.fn) IN source_definition) > 0 THEN
        RAISE EXCEPTION 'sync RPC % already references a missing unguarded helper', target.fn;
      END IF;
      EXECUTE format(
        'ALTER FUNCTION public.%I(jsonb) RENAME TO %I__unguarded_20260628',
        target.fn, target.fn
      );
    ELSE
      SELECT pg_get_functiondef(format('public.%I(jsonb)', target.fn)::regprocedure)
        INTO source_definition;
      IF position(format('%I__unguarded_20260628', target.fn) IN source_definition) = 0 THEN
        RAISE EXCEPTION 'sync RPC % has both a helper and a non-delegating entry point', target.fn;
      END IF;
    END IF;
  END LOOP;
END;
$converge$;

CREATE OR REPLACE FUNCTION public.sync_upsert_project(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_project__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_connection(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_connection__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_blackbox_entry(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_blackbox_entry__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_delete_tasks(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
  v_max_task_ids CONSTANT INTEGER := 100;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;

  IF payload ? 'task_ids' AND jsonb_typeof(payload->'task_ids') <> 'array' THEN
    RAISE EXCEPTION 'sync_delete_tasks task_ids must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(COALESCE(payload->'task_ids', '[]'::JSONB)) > v_max_task_ids THEN
    RAISE EXCEPTION 'sync_delete_tasks accepts at most % task ids', v_max_task_ids
      USING ERRCODE = '22023';
  END IF;

  RETURN public.sync_delete_tasks__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_delete_project(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_delete_project__unguarded_20260628(payload);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_upsert_project__unguarded_20260628(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_upsert_connection__unguarded_20260628(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry__unguarded_20260628(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_delete_tasks__unguarded_20260628(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_delete_project__unguarded_20260628(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.sync_upsert_project(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_connection(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_delete_tasks(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_delete_project(JSONB) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.sync_upsert_project(JSONB) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_connection(JSONB) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_blackbox_entry(JSONB) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sync_delete_tasks(JSONB) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sync_delete_project(JSONB) TO authenticated, service_role;

COMMENT ON FUNCTION public.sync_upsert_project(JSONB) IS
  'Replay-digest guarded project upsert; delegates to the preserved stale-safe body.';
COMMENT ON FUNCTION public.sync_upsert_connection(JSONB) IS
  'Replay-digest guarded connection upsert; delegates to the preserved stale-safe body.';
COMMENT ON FUNCTION public.sync_upsert_blackbox_entry(JSONB) IS
  'Replay-digest guarded black-box upsert; delegates to the preserved owner-fenced body.';
COMMENT ON FUNCTION public.sync_delete_tasks(JSONB) IS
  'Replay-digest guarded task delete; bounds task_ids and delegates to the baseline-fenced body.';
COMMENT ON FUNCTION public.sync_delete_project(JSONB) IS
  'Replay-digest guarded project delete; delegates to the preserved CAS-fenced body.';

NOTIFY pgrst, 'reload schema';
