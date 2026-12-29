-- Focus offline revision forwarding and predecessor retry. Generated from reviewed sources.

-- SHA-256 d219dfe3038f4fcf225d3fe4e05ddcaf306918197d4518fa1205bfc7a324c68f  supabase/migrations/20261225170000_widget_focus_offline_command_revision.sql

-- SHA-256 4a39d23beab5884dd1e89bea1f905bdcdb85c984e86300655859726e29b327b6  supabase/migrations/20261225180000_widget_focus_dependency_retry.sql

-- SHA-256 3c520167f072c97171d7e26357c121a871b8cdc1f89154f7c405878fd4b64ffd  scripts/release-manifests/20261225-widget-focus-revision-chain.rollback.sql

BEGIN;

SET LOCAL lock_timeout = '2s';

SET LOCAL statement_timeout = '20s';

SET LOCAL search_path TO pg_catalog, public;

DO $focus_pair_catalog$
DECLARE
  actual jsonb;
  expected CONSTANT jsonb := $catalog${"trigger":["CREATE TRIGGER trg_focus_sessions_updated_at BEFORE UPDATE ON public.focus_sessions FOR EACH ROW EXECUTE FUNCTION advance_focus_session_updated_at()","O"],"policies":{"focus_session_legacy_delete":["d",false,["authenticated"],"(NOT focus_session_write_requires_base())",null],"focus_session_legacy_insert":["a",false,["authenticated"],null,"(NOT focus_session_write_requires_base())"],"focus_session_legacy_update":["w",false,["authenticated"],"(NOT focus_session_write_requires_base())","(NOT focus_session_write_requires_base())"]},"functions":{"sync_upsert_focus_session(jsonb)":"634d0efc58823a7ae588feb41153ae98a22496d2195f49e1c1bc26167d8be81d","sync_apply_command_domain_tables()":"1d07e96457002940fc92e5844852fd92e441ee6056440cf4fde82ad125913091","sync_get_offline_command_status(jsonb)":"31650fc12855a4b66582beea3113438f0fa4ef1e19929f316169aed654a530fe","sync_retry_offline_command_domain(uuid,jsonb,text)":"8904863ca5af88398d838d7cd3f90b7d2669c210e411595a54a7cd30b910b80c","advance_focus_session_updated_at()":"edd6b50211395f4d1c644e12d2b63b510fba769deb044dc87b02474ab7c3b82a","focus_session_write_requires_base()":"8e0a80fbe2ec9009a2db67b977a02053b3aaab51ee7d19c50936ba37f033c664"}}$catalog$;
BEGIN
  SELECT jsonb_build_object(
    'functions', (SELECT jsonb_object_agg(p.oid::regprocedure::text,
      encode(sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex'))
      FROM pg_proc p WHERE p.oid IN (
      to_regprocedure('public.sync_upsert_focus_session(jsonb)'),
      to_regprocedure('public.advance_focus_session_updated_at()'),
      to_regprocedure('public.sync_apply_command_domain_tables()'),
      to_regprocedure('public.focus_session_write_requires_base()'),
      to_regprocedure('public.sync_get_offline_command_status(jsonb)'),
      to_regprocedure('public.sync_retry_offline_command_domain(uuid,jsonb,text)'),
      to_regprocedure('public.sync_offline_focus_rpc_payload(uuid,uuid,uuid,text,jsonb,jsonb)'))),
    'trigger', (SELECT jsonb_build_array(pg_get_triggerdef(oid), tgenabled)
      FROM pg_trigger WHERE tgrelid = 'public.focus_sessions'::regclass
      AND tgname = 'trg_focus_sessions_updated_at'),
    'policies', (SELECT jsonb_object_agg(polname, jsonb_build_array(polcmd::text,
      polpermissive, (SELECT jsonb_agg(rolname ORDER BY rolname) FROM pg_roles
        WHERE oid = ANY(polroles)), pg_get_expr(polqual, polrelid),
      pg_get_expr(polwithcheck, polrelid)))
      FROM pg_policy WHERE polrelid = 'public.focus_sessions'::regclass
      AND polname IN ('focus_session_legacy_insert','focus_session_legacy_update','focus_session_legacy_delete'))
  ) INTO actual;

  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Unexpected Focus offline pair preflight catalog';
  END IF;
  IF public.focus_session_write_requires_base() IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Focus offline pair requires the legacy write fence to remain disabled';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('public.sync_upsert_focus_session(jsonb)', true),
      ('public.sync_get_offline_command_status(jsonb)', true),
      ('public.sync_apply_command_domain_tables()', false),
      ('public.sync_retry_offline_command_domain(uuid,jsonb,text)', false)
    ) AS monitored(signature, can_execute)
    JOIN pg_proc p ON p.oid = to_regprocedure(monitored.signature)
    WHERE pg_get_userbyid(p.proowner) <> 'postgres'
      OR has_function_privilege('authenticated', p.oid, 'EXECUTE') IS DISTINCT FROM monitored.can_execute
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid = to_regprocedure('public.sync_offline_focus_rpc_payload(uuid,uuid,uuid,text,jsonb,jsonb)')
      AND (pg_get_userbyid(p.proowner) <> 'postgres'
      OR has_function_privilege('anon', p.oid, 'EXECUTE')
      OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
      OR has_function_privilege('service_role', p.oid, 'EXECUTE'))
  ) THEN
    RAISE EXCEPTION 'Unexpected Focus offline pair preflight privileges';
  END IF;
END;
$focus_pair_catalog$;

CREATE OR REPLACE FUNCTION public.sync_offline_focus_rpc_payload(
  p_operation_id uuid, p_entity_id uuid, p_user_id uuid,
  p_base_updated_at text, p_envelope jsonb, p_patch jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO pg_catalog
AS $function$
DECLARE
  v_record jsonb := COALESCE(p_patch->'focusSession', p_patch->'focus_session', p_patch->'record', p_patch);
  v_snapshot jsonb;
  v_base jsonb;
  v_base_operation jsonb;
  v_payload jsonb;
BEGIN
  IF jsonb_typeof(v_record) IS DISTINCT FROM 'object' THEN
    v_record := '{}'::jsonb;
  END IF;
  IF COALESCE(v_record->>'id', p_entity_id::text) IS DISTINCT FROM p_entity_id::text
    OR COALESCE(v_record->>'userId', v_record->>'user_id', p_user_id::text) IS DISTINCT FROM p_user_id::text THEN
    RETURN jsonb_build_object('operation_id', p_operation_id, 'protocol_version', 1);
  END IF;
  v_snapshot := COALESCE(v_record->'snapshot', v_record->'session_state');
  IF jsonb_typeof(v_snapshot->'session') = 'object' THEN
    v_snapshot := v_snapshot #- '{session,focusSessionBaseUpdatedAt}';
  END IF;
  -- The row column collapses absent and explicit null. Retain JSON presence
  -- from the recorded envelope or record when the column has no timestamp.
  v_base := COALESCE(
    to_jsonb(p_base_updated_at), p_envelope->'baseUpdatedAt',
    v_record->'baseUpdatedAt', v_record->'base_updated_at'
  );
  v_payload := jsonb_build_object(
    'operation_id', p_operation_id, 'protocol_version', 1,
    'client_origin', 'offline-command-domain-apply',
    'focus_session', jsonb_build_object(
      'id', COALESCE(v_record->>'id', p_entity_id::text),
      'user_id', COALESCE(v_record->>'userId', v_record->>'user_id', p_user_id::text),
      'started_at', COALESCE(v_record->>'startedAt', v_record->>'started_at'),
      'ended_at', CASE WHEN v_record ? 'endedAt' THEN v_record->>'endedAt' ELSE v_record->>'ended_at' END,
      'updated_at', COALESCE(v_record->>'updatedAt', v_record->>'updated_at'),
      'session_state', v_snapshot
    )
  );
  v_base_operation := COALESCE(v_record->'baseOperationId', v_record->'base_operation_id');
  IF v_base IS NOT NULL THEN
    v_payload := v_payload || jsonb_build_object('base_updated_at', v_base);
  END IF;
  RETURN v_payload || CASE WHEN v_base_operation IS NULL THEN '{}'::jsonb
    ELSE jsonb_build_object('base_operation_id', v_base_operation) END;
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_offline_focus_rpc_payload(uuid, uuid, uuid, text, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

DO $offline_focus_domain_patch$
DECLARE
  v_oid oid := to_regprocedure('public.sync_apply_command_domain_tables()');
  v_definition text;
  v_source text;
  v_old CONSTANT text := $old$public.sync_upsert_focus_session(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'focus_session',COALESCE(NEW.normalized_result_patch->'focus_session',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'))$old$;
  v_new CONSTANT text := $new$public.sync_upsert_focus_session(public.sync_offline_focus_rpc_payload(
          NEW.operation_id, NEW.entity_id, NEW.user_id, NEW.base_updated_at, NEW.envelope, NEW.normalized_result_patch
        ))$new$;
BEGIN
  SELECT replace(p.prosrc, chr(13) || chr(10), chr(10)),
         replace(pg_get_functiondef(p.oid), chr(13) || chr(10), chr(10))
    INTO v_source, v_definition
    FROM pg_proc p
   WHERE p.oid = v_oid AND p.prorettype = 'trigger'::regtype AND p.prosecdef;

  IF v_source IS NULL OR md5(replace(v_source, v_new, v_old)) NOT IN (
      '8cab17cca4e94a7ce18d8d185025e3a9', 'afa82b345cb6f8331c5af6c17840db9e'
    ) THEN
    RAISE EXCEPTION 'Unexpected offline domain apply preimage';
  END IF;
  IF strpos(v_source, v_new) = 0 THEN
    IF length(v_source) - length(replace(v_source, v_old, '')) <> length(v_old) THEN
      RAISE EXCEPTION 'Expected exactly one offline Focus writer';
    END IF;
    EXECUTE replace(v_definition, v_old, v_new);
  ELSE
    v_source := replace(v_source, v_new, v_old);
  END IF;

  IF replace((SELECT replace(prosrc, chr(13) || chr(10), chr(10))
              FROM pg_proc WHERE oid = v_oid), v_new, v_old) IS DISTINCT FROM v_source THEN
    RAISE EXCEPTION 'Offline Focus domain postimage drift';
  END IF;
END;
$offline_focus_domain_patch$;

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

DO $focus_pair_catalog$
DECLARE
  actual jsonb;
  expected CONSTANT jsonb := $catalog${"trigger":["CREATE TRIGGER trg_focus_sessions_updated_at BEFORE UPDATE ON public.focus_sessions FOR EACH ROW EXECUTE FUNCTION advance_focus_session_updated_at()","O"],"policies":{"focus_session_legacy_delete":["d",false,["authenticated"],"(NOT focus_session_write_requires_base())",null],"focus_session_legacy_insert":["a",false,["authenticated"],null,"(NOT focus_session_write_requires_base())"],"focus_session_legacy_update":["w",false,["authenticated"],"(NOT focus_session_write_requires_base())","(NOT focus_session_write_requires_base())"]},"functions":{"sync_upsert_focus_session(jsonb)":"634d0efc58823a7ae588feb41153ae98a22496d2195f49e1c1bc26167d8be81d","advance_focus_session_updated_at()":"edd6b50211395f4d1c644e12d2b63b510fba769deb044dc87b02474ab7c3b82a","sync_apply_command_domain_tables()":"270a42b0270d8a4117323ef7b4e2e979ca82f954ae92cde5a1ed8d7b0c71419c","focus_session_write_requires_base()":"8e0a80fbe2ec9009a2db67b977a02053b3aaab51ee7d19c50936ba37f033c664","sync_get_offline_command_status(jsonb)":"08a83dfdd18db4985eabbf3cababb38cf5727957a1e342bc407c89c87771805d","sync_retry_offline_command_domain(uuid,jsonb,text)":"e152e6de0b597e1a492548243022add1d2920885811dc698eac581fea6c5e21c","sync_offline_focus_rpc_payload(uuid,uuid,uuid,text,jsonb,jsonb)":"db1e841e105efb335b2103c44aef0d32f353bd30c1dde9edaf280b9300156d65"}}$catalog$;
BEGIN
  SELECT jsonb_build_object(
    'functions', (SELECT jsonb_object_agg(p.oid::regprocedure::text,
      encode(sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex'))
      FROM pg_proc p WHERE p.oid IN (
      to_regprocedure('public.sync_upsert_focus_session(jsonb)'),
      to_regprocedure('public.advance_focus_session_updated_at()'),
      to_regprocedure('public.sync_apply_command_domain_tables()'),
      to_regprocedure('public.focus_session_write_requires_base()'),
      to_regprocedure('public.sync_get_offline_command_status(jsonb)'),
      to_regprocedure('public.sync_retry_offline_command_domain(uuid,jsonb,text)'),
      to_regprocedure('public.sync_offline_focus_rpc_payload(uuid,uuid,uuid,text,jsonb,jsonb)'))),
    'trigger', (SELECT jsonb_build_array(pg_get_triggerdef(oid), tgenabled)
      FROM pg_trigger WHERE tgrelid = 'public.focus_sessions'::regclass
      AND tgname = 'trg_focus_sessions_updated_at'),
    'policies', (SELECT jsonb_object_agg(polname, jsonb_build_array(polcmd::text,
      polpermissive, (SELECT jsonb_agg(rolname ORDER BY rolname) FROM pg_roles
        WHERE oid = ANY(polroles)), pg_get_expr(polqual, polrelid),
      pg_get_expr(polwithcheck, polrelid)))
      FROM pg_policy WHERE polrelid = 'public.focus_sessions'::regclass
      AND polname IN ('focus_session_legacy_insert','focus_session_legacy_update','focus_session_legacy_delete'))
  ) INTO actual;

  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Unexpected Focus offline pair readback catalog';
  END IF;
  IF public.focus_session_write_requires_base() IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Focus offline pair requires the legacy write fence to remain disabled';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('public.sync_upsert_focus_session(jsonb)', true),
      ('public.sync_get_offline_command_status(jsonb)', true),
      ('public.sync_apply_command_domain_tables()', false),
      ('public.sync_retry_offline_command_domain(uuid,jsonb,text)', false)
    ) AS monitored(signature, can_execute)
    JOIN pg_proc p ON p.oid = to_regprocedure(monitored.signature)
    WHERE pg_get_userbyid(p.proowner) <> 'postgres'
      OR has_function_privilege('authenticated', p.oid, 'EXECUTE') IS DISTINCT FROM monitored.can_execute
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid = to_regprocedure('public.sync_offline_focus_rpc_payload(uuid,uuid,uuid,text,jsonb,jsonb)')
      AND (pg_get_userbyid(p.proowner) <> 'postgres'
      OR has_function_privilege('anon', p.oid, 'EXECUTE')
      OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
      OR has_function_privilege('service_role', p.oid, 'EXECUTE'))
  ) THEN
    RAISE EXCEPTION 'Unexpected Focus offline pair readback privileges';
  END IF;
END;
$focus_pair_catalog$;

COMMIT;
