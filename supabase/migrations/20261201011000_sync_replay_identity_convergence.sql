-- R2/R4: owner + operation + entity + logical payload must all bind a receipt.
-- Source gates accept only reviewed production/fresh-init bodies. Legacy evidence
-- is never guessed, deleted, or acknowledged as applied without identity proof.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
CREATE TEMP TABLE _nf_replay_identity_preimage_20261201 (
  function_oid oid PRIMARY KEY, function_name text, function_owner oid,
  function_acl aclitem[], function_config text[]
) ON COMMIT DROP;
DO $preimage$
DECLARE v_target record; v_function record;
BEGIN
  FOR v_target IN SELECT * FROM (VALUES
    ('sync_resolve_operation_replay','uuid,uuid,jsonb',ARRAY['844c0645856e4cbe270027e659b09bcf','be62c62d8e7ba14f52635d9001d019a4']),
    ('sync_operation_log_fill_payload_digest','',ARRAY['1d90dfd90c468bb362ea20c4fb1dc4ea','f4c2a5bc469256e9965721116135d026']),
    ('sync_rpc_replay_payload_digest','jsonb',ARRAY['bdd271c1a12364328957091215de7007']),
    ('sync_upsert_focus_session','jsonb',ARRAY['8aa84012131ac841c57f6f1af308b5c7','c80f3d287a1a6c99a913723136dbf070']),
    ('sync_upsert_routine_task','jsonb',ARRAY['c0907bd763a35c1d04827baf26c2a0f8','c9d0291aa3eeecd25e676f7dbb3836cf']),
    ('sync_upsert_user_preferences','jsonb',ARRAY['3c4023116de6d255049999c84158b2a9','e32285c8f6a52710aa8cc4b7846da4ae'])
  ) AS expected(function_name,arguments,body_md5s)
  LOOP
    SELECT p.* INTO v_function FROM pg_catalog.pg_proc p
      WHERE p.oid=pg_catalog.to_regprocedure(format('public.%I(%s)',v_target.function_name,v_target.arguments));
    IF NOT FOUND OR NOT(md5(v_function.prosrc)=ANY(v_target.body_md5s))
      OR v_function.proowner <> 'postgres'::regrole
      OR v_function.prosecdef IS DISTINCT FROM (v_target.function_name <> 'sync_rpc_replay_payload_digest')
      OR NOT(COALESCE(v_function.proconfig,ARRAY[]::text[]) && ARRAY[
        'search_path=pg_catalog, public, extensions, pg_temp',
        'search_path=pg_catalog, public, pg_temp','search_path=pg_catalog, extensions, pg_temp'])
      OR EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(v_function.proacl,pg_catalog.acldefault('f',v_function.proowner))) a
        WHERE a.grantee IN(0,'anon'::regrole::oid) AND a.privilege_type='EXECUTE')
    THEN
      RAISE EXCEPTION 'replay source/owner/search_path/ACL drift: public.%, body %',v_target.function_name,md5(v_function.prosrc);
    END IF;
    INSERT INTO pg_temp._nf_replay_identity_preimage_20261201
      VALUES(v_function.oid,v_target.function_name,v_function.proowner,v_function.proacl,v_function.proconfig);
  END LOOP;
  IF pg_catalog.to_regprocedure('public.sync_rpc_replay_identity(uuid,uuid,jsonb)') IS NOT NULL THEN
    RAISE EXCEPTION 'unexpected replay identity helper preimage';
  END IF;
END;
$preimage$;
ALTER TABLE public.sync_operation_log ADD COLUMN IF NOT EXISTS replay_identity_digest text;
COMMENT ON COLUMN public.sync_operation_log.replay_identity_digest IS
  'v2 SHA256 binding owner, unchanged operation UUID, entity kind/id and stable logical payload. NULL legacy identities require proof before replay.';
CREATE OR REPLACE FUNCTION public.sync_rpc_replay_identity(p_operation_id uuid,p_user_id uuid,p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE v_kind text; v_id text; v_shapes integer:=0; v_key text;
BEGIN
  IF p_operation_id IS NULL OR p_user_id IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  FOREACH v_key IN ARRAY ARRAY['task','connection','entry','project','focus_session','routine_task','routine_completion','preferences'] LOOP
    IF p_payload ? v_key THEN v_shapes:=v_shapes+1; END IF;
  END LOOP;
  IF v_shapes>1 THEN RETURN NULL; END IF;
  IF p_payload ? 'task' THEN v_kind:='task'; v_id:=p_payload #>> '{task,id}';
  ELSIF p_payload ? 'connection' THEN v_kind:='connection'; v_id:=p_payload #>> '{connection,id}';
  ELSIF p_payload ? 'entry' THEN v_kind:='blackbox'; v_id:=p_payload #>> '{entry,id}';
  ELSIF p_payload ? 'project' THEN v_kind:='project'; v_id:=p_payload #>> '{project,id}';
  ELSIF p_payload ? 'focus_session' THEN v_kind:='focus-session'; v_id:=p_payload #>> '{focus_session,id}';
  ELSIF p_payload ? 'routine_task' THEN v_kind:='routine-task'; v_id:=p_payload #>> '{routine_task,id}';
  ELSIF p_payload ? 'routine_completion' THEN v_kind:='routine-completion'; v_id:=p_payload #>> '{routine_completion,id}';
  ELSIF p_payload ? 'preferences' THEN v_kind:='user-preferences'; v_id:=p_payload->>'user_id';
  ELSIF p_payload ? 'task_ids' THEN v_kind:='task-delete'; v_id:=p_payload->>'project_id';
  ELSIF p_payload ? 'project_id' THEN v_kind:='project-delete'; v_id:=p_payload->>'project_id';
  ELSE RETURN NULL;
  END IF;
  IF NULLIF(v_id,'') IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('version',2,'operation_id',p_operation_id,'user_id',p_user_id,
    'entity_type',v_kind,'entity_id',v_id::uuid,
    'logical_payload_digest',public.sync_rpc_replay_payload_digest(p_payload));
END;
$$;
ALTER FUNCTION public.sync_rpc_replay_identity(uuid,uuid,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_rpc_replay_identity(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION public.sync_operation_log_fill_payload_digest()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_context jsonb:=NULLIF(current_setting('app.replay_identity_context',true),'')::jsonb;
BEGIN
  -- A transaction-local GUC survives earlier RPC calls. Only this operation,
  -- owner and entity may consume the current context, once.
  IF v_context->>'operation_id'=NEW.operation_id::text AND v_context->>'user_id'=NEW.user_id::text THEN
    IF v_context->>'entity_type' IS DISTINCT FROM NEW.entity_type
      OR v_context->>'entity_id' IS DISTINCT FROM NEW.entity_id::text THEN
      RAISE EXCEPTION 'receipt entity does not match the bound replay identity' USING ERRCODE='22023';
    END IF;
    NEW.payload_digest:=COALESCE(NEW.payload_digest,v_context->>'payload_digest');
    NEW.replay_payload_digest:=COALESCE(NEW.replay_payload_digest,v_context->>'logical_payload_digest');
    NEW.replay_identity_digest:=COALESCE(NEW.replay_identity_digest,v_context->>'identity_digest');
    PERFORM set_config('app.replay_identity_context','',true);
    PERFORM set_config('app.payload_digest','',true);
    PERFORM set_config('app.replay_payload_digest','',true);
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION public.sync_resolve_operation_replay(p_operation_id uuid,p_user_id uuid,p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_payload_digest text:=encode(extensions.digest(p_payload::text,'sha256'),'hex');
  v_identity jsonb; v_replay_payload_digest text; v_identity_digest text;
  v_log_existing public.sync_operation_log%ROWTYPE;
BEGIN
  -- Clear inherited context even on validation failures and early replay returns.
  PERFORM set_config('app.replay_identity_context','',true);
  PERFORM set_config('app.payload_digest','',true);
  PERFORM set_config('app.replay_payload_digest','',true);
  IF p_user_id IS NULL OR p_user_id IS DISTINCT FROM auth.uid() THEN
    RETURN jsonb_build_object('status','unauthorized','reason','no_or_mismatched_auth','operation_id',p_operation_id);
  END IF;
  IF p_operation_id IS NULL OR NULLIF(p_payload->>'operation_id','')::uuid IS DISTINCT FROM p_operation_id THEN
    RETURN jsonb_build_object('status','unauthorized','reason','missing_or_mismatched_operation_id','operation_id',p_operation_id);
  END IF;
  v_identity:=public.sync_rpc_replay_identity(p_operation_id,p_user_id,p_payload);
  IF v_identity IS NULL THEN
    RETURN jsonb_build_object('status','reconciliation-pending','reason','mutation_identity_unproven',
      'operation_id',p_operation_id,'decision','preserve-local-operation');
  END IF;
  v_replay_payload_digest:=v_identity->>'logical_payload_digest';
  v_identity_digest:=encode(extensions.digest(v_identity::text,'sha256'),'hex');
  -- Task wrappers already hold an entity lock. Never wait on an operation lock
  -- while holding it: another wrapper may hold the operation and need the entity.
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(p_operation_id::text,0)) THEN
    RETURN jsonb_build_object('status','reconciliation-pending','reason','operation_in_progress',
      'operation_id',p_operation_id,'decision','preserve-local-operation');
  END IF;
  SELECT * INTO v_log_existing FROM public.sync_operation_log WHERE operation_id=p_operation_id;
  IF NOT FOUND THEN
    PERFORM set_config('app.replay_identity_context',
      (v_identity||jsonb_build_object('payload_digest',v_payload_digest,'identity_digest',v_identity_digest))::text,true);
    PERFORM set_config('app.payload_digest',v_payload_digest,true);
    PERFORM set_config('app.replay_payload_digest',v_replay_payload_digest,true);
    RETURN NULL;
  END IF;
  IF v_log_existing.user_id IS DISTINCT FROM p_user_id THEN
    RETURN jsonb_build_object('status','unauthorized','reason','operation_id owned by other user','operation_id',p_operation_id);
  END IF;
  IF v_log_existing.entity_type IS DISTINCT FROM v_identity->>'entity_type'
    OR v_log_existing.entity_id IS DISTINCT FROM (v_identity->>'entity_id')::uuid THEN
    RETURN jsonb_build_object('status','unauthorized','reason','operation_id_entity_mismatch','operation_id',p_operation_id);
  END IF;
  IF(v_log_existing.replay_payload_digest IS NOT NULL AND v_log_existing.replay_payload_digest IS DISTINCT FROM v_replay_payload_digest)
    OR(v_log_existing.replay_identity_digest IS NOT NULL AND v_log_existing.replay_identity_digest IS DISTINCT FROM v_identity_digest) THEN
    RETURN jsonb_build_object('status','unauthorized','reason','operation_id_payload_mismatch','operation_id',p_operation_id,
      'existing_payload_digest',v_log_existing.replay_payload_digest,'payload_digest',v_replay_payload_digest);
  END IF;
  IF v_log_existing.replay_payload_digest IS NULL AND v_log_existing.replay_identity_digest IS NULL
    AND(v_log_existing.payload_digest IS NULL OR v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest) THEN
    RETURN jsonb_build_object('status','reconciliation-pending','reason','legacy_receipt_identity_unproven',
      'operation_id',p_operation_id,'decision','preserve-local-operation','reconciliation_required',true,
      'existing_payload_digest',v_log_existing.payload_digest,'payload_digest',v_payload_digest,
      'replay_payload_digest',v_replay_payload_digest);
  END IF;
  -- Ratchet only proven rows, preserving the original result and raw digest.
  UPDATE public.sync_operation_log
    SET replay_payload_digest=COALESCE(replay_payload_digest,v_replay_payload_digest),
        replay_identity_digest=COALESCE(replay_identity_digest,v_identity_digest)
    WHERE operation_id=p_operation_id AND user_id=p_user_id
      AND(replay_payload_digest IS NULL OR replay_identity_digest IS NULL);
  RETURN COALESCE(v_log_existing.result_payload,
    jsonb_build_object('status',v_log_existing.status,'reason',v_log_existing.reject_reason));
END;
$$;
DO $focus_routine_preferences$
DECLARE v_name text; v_oid oid; v_body text; v_definition text; v_patched text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['sync_upsert_focus_session','sync_upsert_routine_task','sync_upsert_user_preferences'] LOOP
    v_oid:=format('public.%I(jsonb)',v_name)::regprocedure;
    SELECT prosrc INTO v_body FROM pg_catalog.pg_proc WHERE oid=v_oid;
    -- Fresh-init already wraps. Prepend a resolver to reviewed production raw
    -- bodies, preserving all owner, LWW, protocol and atomic upsert guards.
    IF position('public.sync_resolve_operation_replay(' IN v_body)=0 THEN
      IF regexp_count(v_body,E'\nBEGIN\n')<>1 THEN RAISE EXCEPTION 'cannot locate reviewed outer BEGIN in %',v_name; END IF;
      v_patched:=replace(v_body,E'\nBEGIN\n',E'\n  v_identity_replay_result JSONB;\nBEGIN\n  v_identity_replay_result:=public.sync_resolve_operation_replay(v_op_id,v_user,payload);\n  IF v_identity_replay_result IS NOT NULL THEN RETURN v_identity_replay_result; END IF;\n');
      v_definition:=pg_get_functiondef(v_oid);
      EXECUTE replace(v_definition,v_body,v_patched);
    END IF;
    IF pg_catalog.to_regprocedure(format('public.%I__unguarded_20260628(jsonb)',v_name)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%I__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role',v_name);
    END IF;
  END LOOP;
END;
$focus_routine_preferences$;
REVOKE ALL ON FUNCTION public.sync_resolve_operation_replay(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
COMMENT ON FUNCTION public.sync_resolve_operation_replay(uuid,uuid,jsonb) IS
  'Owner/operation/entity/logical-payload bound replay; unproven legacy receipts are reconciliation-pending and remain recoverable.';
COMMENT ON FUNCTION public.sync_operation_log_fill_payload_digest() IS
  'Consume only an owner/operation/entity-bound context; never inherit unscoped transaction GUC digests.';
DO $postimage$
BEGIN
  IF EXISTS(SELECT 1 FROM pg_temp._nf_replay_identity_preimage_20261201 b JOIN pg_catalog.pg_proc p ON p.oid=b.function_oid
    WHERE p.proowner IS DISTINCT FROM b.function_owner OR p.proacl IS DISTINCT FROM b.function_acl
      OR p.proconfig IS DISTINCT FROM b.function_config) THEN
    RAISE EXCEPTION 'replay convergence changed a reviewed owner, ACL or search_path';
  END IF;
END;
$postimage$;
NOTIFY pgrst, 'reload schema';
