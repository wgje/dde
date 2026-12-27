-- Admit bounded retries for an exact Focus command waiting for its predecessor.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

DO $focus_dependency_retry$
DECLARE
  v_target record;
  v_source text;
  v_definition text;
  v_expected text;
  v_old_status CONSTANT text := $old$    AND v_domain_result->>'reason'='operation_in_progress'
    AND v_domain_result->>'operation_id'=v_operation_id::TEXT,false);$old$;
  v_new_status CONSTANT text := $new$    AND v_domain_result->>'operation_id'=v_operation_id::TEXT
    AND (v_domain_result->>'reason'='operation_in_progress'
      OR (v_entity_type='focus_session'
        AND v_domain_result->>'reason'='focus-base-operation-pending'
        AND v_domain_result->>'focus_session_id'=v_entity_id::TEXT
        AND v_domain_result->'retryable'='true'::jsonb)),false);$new$;
  v_old_retry CONSTANT text := $old$      AND v_domain.result->>'reason'='operation_in_progress'
      AND v_domain.result->>'operation_id'=p_operation_id::TEXT),false) THEN$old$;
  v_new_retry CONSTANT text := $new$      AND v_domain.result->>'operation_id'=p_operation_id::TEXT
      AND (v_domain.result->>'reason'='operation_in_progress'
        OR (v_command.entity_type='focus_session'
          AND v_domain.result->>'reason'='focus-base-operation-pending'
          AND v_domain.result->>'focus_session_id'=v_command.entity_id::TEXT
          AND v_domain.result->'retryable'='true'::jsonb))),false) THEN$new$;
BEGIN
  FOR v_target IN
    SELECT * FROM (VALUES
      ('public.sync_get_offline_command_status(jsonb)', false, 'a4d42dee11b42c5b013262fc0078af4b',
        v_old_status, v_new_status),
      ('public.sync_retry_offline_command_domain(uuid,jsonb,text)', true, 'f3b5762fd31e8afc61eea5c0a3da584f',
        v_old_retry, v_new_retry)
    ) AS targets(signature, security_definer, source_md5, original, replacement)
  LOOP
    SELECT replace(p.prosrc, chr(13) || chr(10), chr(10)),
           replace(pg_get_functiondef(p.oid), chr(13) || chr(10), chr(10))
      INTO v_source, v_definition
      FROM pg_proc AS p
     WHERE p.oid = to_regprocedure(v_target.signature) AND p.prorettype = 'jsonb'::regtype
       AND p.prosecdef = v_target.security_definer;
    IF v_source IS NULL OR md5(replace(v_source, v_target.replacement, v_target.original))
         IS DISTINCT FROM v_target.source_md5 THEN
      RAISE EXCEPTION 'Unexpected offline retry function definition for %', v_target.signature;
    END IF;
    IF length(v_source) - length(replace(v_source, v_target.replacement, ''))
         = length(v_target.replacement) AND strpos(v_source, v_target.original) = 0 THEN
      CONTINUE;
    END IF;
    IF length(v_source) - length(replace(v_source, v_target.original, ''))
         <> length(v_target.original) OR strpos(v_source, v_target.replacement) <> 0 THEN
      RAISE EXCEPTION 'Unexpected offline retry source for %', v_target.signature;
    END IF;
    v_expected := replace(v_source, v_target.original, v_target.replacement);
    EXECUTE replace(v_definition, v_target.original, v_target.replacement);
    IF (SELECT replace(prosrc, chr(13) || chr(10), chr(10)) FROM pg_proc
        WHERE oid = to_regprocedure(v_target.signature)) IS DISTINCT FROM v_expected THEN
      RAISE EXCEPTION 'Offline retry source changed unexpectedly for %', v_target.signature;
    END IF;
  END LOOP;
END;
$focus_dependency_retry$;

COMMIT;
