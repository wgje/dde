-- Forward Focus commands using their original base and the Sync RPC wire shape.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';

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

COMMIT;
