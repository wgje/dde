-- Forward-only outcome convergence for the private task upsert helper.
--
-- Defect closed here:
--   A task payload may carry explicit JSON null in `updated_at` (the shared
--   serializer writes `updated_at: updatedAt ?? null`) together with a valid
--   top-level `base_updated_at`. The wrapper's missing-timestamp guard accepts
--   the base baseline, but the old write-shaping condition only checked key
--   presence, so it forwarded the explicit null to batch_upsert_tasks. The
--   batch helper skips an existing row whose payload timestamp is null, returns
--   0, and the wrapper ignored that return value and still emitted `applied`.
--
-- This migration changes only:
--   1. timestamp normalization: treat an absent/empty/null `updated_at` as
--      missing when `updatedAt` is also absent, then carry the already-validated
--      local baseline. A valid `updatedAt` is never replaced by the baseline;
--   2. outcome check: a zero-row batch result is never advertised as applied.
--
-- It does not change the LWW threshold, task_full_upsert semantics, attachment
-- handling, the public wrapper, ACLs, owner, search_path, or security-definer
-- metadata. It creates no function and touches no data.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $task_rpc_timestamp_outcome$
DECLARE
  v_oid oid := pg_catalog.to_regprocedure('public.sync_upsert_task__unguarded_20260628(jsonb)');
  v_body text;
  v_after_body text;
  v_definition text;
  v_old text;
  v_new text;
  v_count integer;
  v_before_owner oid;
  v_before_acl aclitem[];
  v_before_config text[];
  v_before_security_definer boolean;
  v_already_converged boolean := false;
BEGIN
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'task RPC timestamp outcome requires the reviewed private task helper';
  END IF;

  SELECT replace(prosrc, chr(13) || chr(10), chr(10)), proowner, proacl, proconfig, prosecdef
    INTO v_body, v_before_owner, v_before_acl, v_before_config, v_before_security_definer
    FROM pg_catalog.pg_proc
    WHERE oid = v_oid;

  IF v_body IS NULL
    OR v_before_owner <> 'postgres'::regrole
    OR NOT v_before_security_definer
    OR v_before_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[]
  THEN
    RAISE EXCEPTION 'task RPC timestamp outcome source/owner/path drift';
  END IF;

  IF v_body LIKE '%v_batch_applied%'
    AND v_body LIKE '%task_payload_not_applied%'
  THEN
    v_already_converged := true;
  END IF;

  IF NOT v_already_converged THEN
    -- Declare the count returned by the private batch helper.
    v_old := $decl_old$  v_audit_id BIGINT;$decl_old$;
    v_new := $decl_new$  v_audit_id BIGINT;
  v_batch_applied INTEGER;$decl_new$;
    v_count := (length(v_body) - length(replace(v_body, v_old, ''))) / length(v_old);
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'task RPC timestamp outcome declaration marker count %', v_count;
    END IF;
    v_body := replace(v_body, v_old, v_new);

    -- Only fill when both spellings are absent/empty/null. A valid camelCase
    -- timestamp is authoritative and must not be replaced by the base baseline.
    v_old := $timestamp_old$  IF v_local_updated IS NOT NULL
    AND NOT (v_task_for_write ? 'updated_at')
    AND NOT (v_task_for_write ? 'updatedAt')
  THEN
    v_task_for_write := jsonb_set(v_task_for_write, '{updated_at}', to_jsonb(v_local_updated::TEXT), true);
  END IF;$timestamp_old$;
    v_new := $timestamp_new$  IF v_local_updated IS NOT NULL
    AND NULLIF(v_task_for_write->>'updated_at', '') IS NULL
    AND NULLIF(v_task_for_write->>'updatedAt', '') IS NULL
  THEN
    v_task_for_write := jsonb_set(v_task_for_write, '{updated_at}', to_jsonb(v_local_updated::TEXT), true);
  END IF;$timestamp_new$;
    v_count := (length(v_body) - length(replace(v_body, v_old, ''))) / length(v_old);
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'task RPC timestamp outcome timestamp marker count %', v_count;
    END IF;
    v_body := replace(v_body, v_old, v_new);

    -- The batch helper returns the number of rows actually applied. A zero-row
    -- result is a preserved local operation, never an applied receipt.
    v_old := $batch_old$  PERFORM public.batch_upsert_tasks(ARRAY[v_task_for_write], v_project_id);
  SELECT t.updated_at INTO v_written_updated FROM public.tasks t WHERE t.id = v_task_id;$batch_old$;
    v_new := $batch_new$  v_batch_applied := public.batch_upsert_tasks(ARRAY[v_task_for_write], v_project_id);
  IF v_batch_applied = 0 THEN
    RETURN jsonb_build_object(
      'status','reconciliation-pending',
      'decision','preserve-local-operation',
      'reason','task_payload_not_applied',
      'reconciliation_required',true,
      'operation_id',v_op_id,
      'task_id',v_task_id,
      'payload_digest',v_payload_digest,
      'replay_payload_digest',public.sync_rpc_replay_payload_digest(payload)
    );
  END IF;
  SELECT t.updated_at INTO v_written_updated FROM public.tasks t WHERE t.id = v_task_id;$batch_new$;
    v_count := (length(v_body) - length(replace(v_body, v_old, ''))) / length(v_old);
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'task RPC timestamp outcome batch marker count %', v_count;
    END IF;
    v_body := replace(v_body, v_old, v_new);

    SELECT replace(pg_catalog.pg_get_functiondef(v_oid), chr(13) || chr(10), chr(10))
      INTO v_definition;
    EXECUTE replace(
      v_definition,
      (SELECT replace(prosrc, chr(13) || chr(10), chr(10))
         FROM pg_catalog.pg_proc WHERE oid = v_oid),
      v_body
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc
    WHERE oid = v_oid
      AND (
        proowner IS DISTINCT FROM v_before_owner
        OR proacl IS DISTINCT FROM v_before_acl
        OR proconfig IS DISTINCT FROM v_before_config
        OR prosecdef IS DISTINCT FROM v_before_security_definer
      )
  ) THEN
    RAISE EXCEPTION 'task RPC timestamp outcome changed non-body function metadata';
  END IF;

  SELECT replace(prosrc, chr(13) || chr(10), chr(10))
    INTO v_after_body
    FROM pg_catalog.pg_proc
    WHERE oid = v_oid;

  IF v_after_body NOT LIKE '%v_batch_applied%'
    OR v_after_body NOT LIKE '%task_payload_not_applied%'
    OR v_after_body LIKE '%PERFORM public.batch_upsert_tasks(ARRAY[v_task_for_write], v_project_id)%'
    OR v_after_body NOT LIKE '%AND NULLIF(v_task_for_write->>''updated_at'', '''') IS NULL%'
  THEN
    RAISE EXCEPTION 'task RPC timestamp outcome postimage verification failed';
  END IF;

  RAISE NOTICE 'task RPC timestamp outcome %',
    CASE WHEN v_already_converged THEN 'already-converged' ELSE 'converged' END;
END;
$task_rpc_timestamp_outcome$;
NOTIFY pgrst,'reload schema';
