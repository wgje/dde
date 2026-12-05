-- Forward-only convergence: preserve the immutable bootstrap and existing events.
-- No data rewrite, grant widening, ID remapping, or aggregate deletion.
CREATE OR REPLACE FUNCTION public.sync_increment_routine_completion__unguarded_20260628(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_target_user UUID := NULLIF(payload->>'user_id', '')::UUID;
  v_completion JSONB := COALESCE(payload->'routine_completion', '{}'::JSONB);
  v_completion_id UUID := NULLIF(v_completion->>'id', '')::UUID;
  v_routine_id UUID := NULLIF(v_completion->>'routine_id', '')::UUID;
  v_date_key DATE := NULLIF(v_completion->>'date_key', '')::DATE;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_result JSONB;
  v_next_count INTEGER;
  v_updated_at TIMESTAMPTZ;
  v_existing public.routine_completion_events%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'no auth');
  END IF;
  IF v_op_id IS NULL
    OR v_completion_id IS NULL
    OR v_routine_id IS NULL
    OR v_date_key IS NULL
    OR v_target_user IS NULL
    OR v_target_user IS DISTINCT FROM v_user
  THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing_or_mismatched_user');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_completion_id::TEXT, 0)
  );

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status, reject_reason,
      protocol_version, deployment_epoch, deployment_target, client_git_sha,
      client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'routine-completion', v_completion_id,
      'client-version-rejected', v_result->>'reason', v_protocol,
      v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_result
    );
    RETURN v_result;
  END IF;

  PERFORM 1
    FROM public.routine_tasks
    WHERE id = v_routine_id
      AND user_id = v_user
    FOR UPDATE;
  IF NOT FOUND THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'routine_not_owned');
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status, reject_reason,
      protocol_version, deployment_epoch, deployment_target, client_git_sha,
      client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'routine-completion', v_completion_id,
      'unauthorized', 'routine_not_owned', v_protocol, v_client_epoch,
      v_deployment_target, v_client_git, v_client_origin, v_result
    );
    RETURN v_result;
  END IF;

  INSERT INTO public.routine_completion_events (id, routine_id, user_id, date_key)
  VALUES (v_completion_id, v_routine_id, v_user, v_date_key)
  ON CONFLICT (id) DO NOTHING;

  IF NOT FOUND THEN
    -- Event identity is immutable. A primary-key collision alone is not a replay.
    -- The event advisory lock serializes completion RPCs; the row lock also fences
    -- trusted maintenance while the stored identity is compared.
    SELECT * INTO v_existing FROM public.routine_completion_events
      WHERE id = v_completion_id FOR SHARE;
    IF NOT FOUND OR v_existing.user_id IS DISTINCT FROM v_user
      OR v_existing.routine_id IS DISTINCT FROM v_routine_id
      OR v_existing.date_key IS DISTINCT FROM v_date_key THEN
      v_result := jsonb_build_object(
        'status', 'quarantined',
        'reason', 'routine_completion_identity_conflict',
        'operation_id', v_op_id,
        'routine_completion_id', v_completion_id
      );
      -- Do not expose the other owner's stored identity or mutate its event/count.
      INSERT INTO public.sync_operation_log (
        operation_id, user_id, entity_type, entity_id, status, reject_reason,
        protocol_version, deployment_epoch, deployment_target, client_git_sha,
        client_origin, result_payload
      ) VALUES (
        v_op_id, v_user, 'routine-completion', v_completion_id,
        'quarantined', 'routine_completion_identity_conflict',
        v_protocol, v_client_epoch, v_deployment_target, v_client_git,
        v_client_origin, v_result
      );
      RETURN v_result;
    END IF;

    SELECT count, updated_at
      INTO v_next_count, v_updated_at
      FROM public.routine_completions
      WHERE user_id = v_user
        AND routine_id = v_routine_id
        AND date_key = v_date_key;

    v_result := jsonb_build_object(
      'status', 'idempotent-replay',
      'operation_id', v_op_id,
      'routine_completion_id', v_completion_id,
      'routine_id', v_routine_id,
      'date_key', v_date_key,
      'count', COALESCE(v_next_count, 0),
      'updated_at', COALESCE(v_updated_at, NOW())
    );
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status,
      protocol_version, deployment_epoch, deployment_target, client_git_sha,
      client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'routine-completion', v_completion_id,
      'idempotent-replay', v_protocol, v_client_epoch, v_deployment_target,
      v_client_git, v_client_origin, v_result
    );
    RETURN v_result;
  END IF;

  INSERT INTO public.routine_completions (id, routine_id, user_id, date_key, count)
  VALUES (v_completion_id, v_routine_id, v_user, v_date_key, 1)
  ON CONFLICT (user_id, routine_id, date_key) DO UPDATE
  SET count = public.routine_completions.count + 1
  RETURNING count, updated_at INTO v_next_count, v_updated_at;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'routine_completion_id', v_completion_id,
    'routine_id', v_routine_id,
    'date_key', v_date_key,
    'count', v_next_count,
    'updated_at', v_updated_at
  );
  INSERT INTO public.sync_operation_log (
    operation_id, user_id, entity_type, entity_id, status,
    protocol_version, deployment_epoch, deployment_target, client_git_sha,
    client_origin, result_payload
  ) VALUES (
    v_op_id, v_user, 'routine-completion', v_completion_id,
    'applied', v_protocol, v_client_epoch, v_deployment_target,
    v_client_git, v_client_origin, v_result
  );
  RETURN v_result;
END;
$$;
ALTER FUNCTION public.sync_increment_routine_completion__unguarded_20260628(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_increment_routine_completion__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;
