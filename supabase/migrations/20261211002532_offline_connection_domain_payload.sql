-- Normalize the legacy offline command envelope at the domain-apply boundary.
-- The stored envelope and its command digest stay unchanged for replay/idempotency.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Fail closed on pre-existing ACL drift before this migration repairs it.
-- CREATE OR REPLACE preserves an existing function ACL, and the REVOKE below
-- would otherwise erase the evidence before the postimage guard can observe it.
DO $offline_connection_acl_precondition$
DECLARE
  v_oid oid := pg_catalog.to_regprocedure('public.sync_apply_command_domain_tables()');
  v_helper oid := pg_catalog.to_regprocedure('public.sync_offline_connection_rpc_payload(jsonb)');
BEGIN
  IF v_helper IS NOT NULL AND (
    has_function_privilege('anon', v_helper, 'EXECUTE')
    OR has_function_privilege('authenticated', v_helper, 'EXECUTE')
    OR has_function_privilege('service_role', v_helper, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'offline connection helper ACL drift';
  END IF;
  IF v_oid IS NOT NULL AND (
    has_function_privilege('anon', v_oid, 'EXECUTE')
    OR has_function_privilege('authenticated', v_oid, 'EXECUTE')
    OR NOT has_function_privilege('service_role', v_oid, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'offline domain apply ACL drift';
  END IF;
END;
$offline_connection_acl_precondition$;

-- Prevent old clients from projecting or applying an authoritative task structure
-- receipt through the generic command log. Already captured records are retained.
CREATE OR REPLACE FUNCTION public.guard_offline_task_structure_command()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $guard$
BEGIN
  RAISE EXCEPTION 'task_structure_dedicated_action_queue_required' USING ERRCODE = '23514';
END;
$guard$;
REVOKE ALL ON FUNCTION public.guard_offline_task_structure_command() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS guard_offline_task_structure_command ON public.sync_command_log;
CREATE TRIGGER guard_offline_task_structure_command
  BEFORE INSERT OR UPDATE OF domain_retry_generation ON public.sync_command_log
  FOR EACH ROW
  WHEN (NEW.entity_type = 'task' AND NEW.normalized_result_patch ?| ARRAY[
    'structureKeepChildren', 'structureRestore', 'structureTaskOnlyRestore'
  ]) EXECUTE FUNCTION public.guard_offline_task_structure_command();

CREATE OR REPLACE FUNCTION public.sync_offline_connection_rpc_payload(p_patch JSONB)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH input AS (
    SELECT CASE WHEN jsonb_typeof(p_patch) = 'object' THEN p_patch ELSE '{}'::jsonb END AS patch
  ), source AS (
    SELECT patch,
      CASE WHEN jsonb_typeof(patch->'connection') = 'object' THEN patch->'connection' ELSE patch END AS connection
    FROM input
  )
  SELECT jsonb_strip_nulls(
    connection || jsonb_build_object(
      'project_id', COALESCE(NULLIF(connection->'project_id','null'::jsonb), NULLIF(connection->'projectId','null'::jsonb), NULLIF(patch->'project_id','null'::jsonb), NULLIF(patch->'projectId','null'::jsonb)),
      'source_id', COALESCE(NULLIF(connection->'source_id','null'::jsonb), NULLIF(connection->'source','null'::jsonb)),
      'target_id', COALESCE(NULLIF(connection->'target_id','null'::jsonb), NULLIF(connection->'target','null'::jsonb)),
      'deleted_at', COALESCE(NULLIF(connection->'deleted_at','null'::jsonb), NULLIF(connection->'deletedAt','null'::jsonb)),
      'updated_at', COALESCE(NULLIF(connection->'updated_at','null'::jsonb), NULLIF(connection->'updatedAt','null'::jsonb)),
      'identity_version', COALESCE(NULLIF(connection->'identity_version','null'::jsonb), NULLIF(connection->'identityVersion','null'::jsonb)),
      'relation_kind', COALESCE(NULLIF(connection->'relation_kind','null'::jsonb), NULLIF(connection->'relationKind','null'::jsonb))
    )
  )
  FROM source;
$function$;
ALTER FUNCTION public.sync_offline_connection_rpc_payload(JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_offline_connection_rpc_payload(JSONB) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.sync_offline_connection_rpc_payload(JSONB) IS
  'Maps the versioned offline connection envelope to the snake_case connection upsert payload without mutating the stored command digest.';
-- These are the exact fresh-init and production function bodies reviewed for this change.
-- Retain the deployed function definition and ACL, changing only the connection argument.
DO $offline_connection_domain_patch$
DECLARE
  v_oid oid := pg_catalog.to_regprocedure('public.sync_apply_command_domain_tables()');
  v_helper oid := pg_catalog.to_regprocedure('public.sync_offline_connection_rpc_payload(jsonb)');
  v_before text;
  v_expected_after text;
  v_after text;
  v_definition text;
  v_old CONSTANT text := 'COALESCE(NEW.normalized_result_patch->''connection'',NEW.normalized_result_patch)';
  v_new CONSTANT text := 'public.sync_offline_connection_rpc_payload(NEW.normalized_result_patch)';
BEGIN
  SELECT md5(replace(p.prosrc, chr(13) || chr(10), chr(10))),
         replace(pg_catalog.pg_get_functiondef(p.oid), chr(13) || chr(10), chr(10))
    INTO v_before, v_definition
    FROM pg_catalog.pg_proc p
   WHERE p.oid = v_oid AND p.prorettype = 'trigger'::regtype;

  v_expected_after := CASE v_before
    WHEN 'd308f517497e753e3240d203a7d27ce3' THEN '8cab17cca4e94a7ce18d8d185025e3a9'
    WHEN 'd35c14e7dbc1befe97ffdc5d5dac8f8d' THEN 'afa82b345cb6f8331c5af6c17840db9e'
  END;
  IF v_before IN ('8cab17cca4e94a7ce18d8d185025e3a9', 'afa82b345cb6f8331c5af6c17840db9e') THEN
    v_expected_after := v_before;
  ELSIF v_expected_after IS NULL OR length(v_definition) - length(replace(v_definition, v_old, '')) <> length(v_old) THEN
    RAISE EXCEPTION 'unreviewed offline domain apply preimage: %', v_before;
  ELSE
    v_definition := replace(v_definition, v_old, v_new);
    EXECUTE v_definition;
  END IF;

  SELECT md5(replace(p.prosrc, chr(13) || chr(10), chr(10))) INTO v_after
    FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
  IF v_after IS DISTINCT FROM v_expected_after THEN
    RAISE EXCEPTION 'offline connection domain postimage drift: %', v_after;
  END IF;
  IF has_function_privilege('anon', v_helper, 'EXECUTE')
     OR has_function_privilege('authenticated', v_helper, 'EXECUTE')
     OR has_function_privilege('service_role', v_helper, 'EXECUTE') THEN
    RAISE EXCEPTION 'offline connection helper ACL drift';
  END IF;
  IF has_function_privilege('anon', v_oid, 'EXECUTE')
     OR has_function_privilege('authenticated', v_oid, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'offline domain apply ACL drift';
  END IF;
END;
$offline_connection_domain_patch$;

COMMIT;
