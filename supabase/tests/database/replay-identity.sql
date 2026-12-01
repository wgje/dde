-- SYNTHETIC LOCAL DATABASE ONLY. Public RPC behavioral regression suite.
-- Invoke after fresh-init + convergence, and again after installing the reviewed
-- production preimages + convergence. No production execution is authorized.
BEGIN;
DO $public_rpc_replay_identity$
DECLARE
  v_owner uuid:='1bdd0419-503c-4997-bf27-41bf6f41b3c5';
  v_foreign uuid:='ce29a5b7-c8fc-42c7-886f-03bd561a8d81';
  v_focus uuid:='bc4523ea-2b43-483f-8095-01e1a47caeb7';
  v_routine uuid:='7a1e7399-f1d7-401f-9e16-3728107082ab';
  v_project uuid:='b1dca2f6-a643-427e-a455-0075be0e237a';
  v_op uuid;
  v_legacy_op uuid;
  v_unbound_op uuid:='8e2d6daa-8cba-4d04-a019-5bc2b9932887';
  v_fixture record;
  v_protocol integer;
  v_epoch bigint;
  v_payload jsonb;
  v_retry jsonb;
  v_changed jsonb;
  v_first jsonb;
  v_result jsonb;
  v_receipt jsonb;
  v_projection jsonb;
  v_current_projection jsonb;
  v_raw_digest text;
  v_counter integer:=0;
BEGIN
  INSERT INTO auth.users(id) VALUES(v_owner),(v_foreign);
  PERFORM set_config('request.jwt.claim.sub',v_owner::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner,'role','authenticated')::text,true);
  SELECT COALESCE(min_protocol_version,1),COALESCE(deployment_epoch,0) INTO v_protocol,v_epoch
    FROM public.sync_protocol_state WHERE scope='global';
  v_protocol:=COALESCE(v_protocol,1); v_epoch:=COALESCE(v_epoch,0);

  FOR v_fixture IN SELECT * FROM(VALUES
    ('sync_upsert_project','project',v_project,
      jsonb_build_object('project',jsonb_build_object('id',v_project,'owner_id',v_owner,'title','synthetic-original','updated_at','2026-11-01T00:00:00Z'))),
    ('sync_upsert_focus_session','focus-session',v_focus,
      jsonb_build_object('focus_session',jsonb_build_object('id',v_focus,'user_id',v_owner,'started_at','2026-11-01T00:00:00Z',
        'updated_at','2026-11-01T00:00:01Z','session_state',jsonb_build_object('savedAt','2026-11-01T00:00:01Z','label','synthetic-original')))),
    ('sync_upsert_routine_task','routine-task',v_routine,
      jsonb_build_object('user_id',v_owner,'routine_task',jsonb_build_object('id',v_routine,'title','synthetic-original',
        'max_times_per_day',1,'is_enabled',true,'updated_at','2026-11-01T00:00:01Z'))),
    ('sync_upsert_user_preferences','user-preferences',v_owner,
      jsonb_build_object('user_id',v_owner,'base_updated_at',NULL,'preferences',jsonb_build_object('theme','default')))
  ) AS fixtures(rpc,entity_type,entity_id,business_payload)
  LOOP
    v_counter:=v_counter+1;
    -- The test UUIDs are fixed synthetic client operation identities. Replays
    -- below retain these exact UUIDs; no mapping or replacement occurs.
    v_op:=('83acece3-d6ed-41bf-8086-'||lpad(v_counter::text,12,'0'))::uuid;
    v_payload:=v_fixture.business_payload||jsonb_build_object('operation_id',v_op,'protocol_version',v_protocol,
      'deployment_epoch',v_epoch,'deployment_target','synthetic-a','client_git_sha','release-a','client_origin','https://a.invalid');
    EXECUTE format('SELECT public.%I($1)',v_fixture.rpc) INTO v_first USING v_payload;
    IF v_first->>'status' IS DISTINCT FROM 'applied' THEN RAISE EXCEPTION 'new operation failed %: %',v_fixture.rpc,v_first; END IF;
    SELECT to_jsonb(l) INTO v_receipt FROM public.sync_operation_log l WHERE operation_id=v_op;
    v_raw_digest:=encode(extensions.digest(v_payload::text,'sha256'),'hex');
    IF v_receipt->>'payload_digest' IS DISTINCT FROM v_raw_digest
      OR v_receipt->>'replay_payload_digest' IS DISTINCT FROM public.sync_rpc_replay_payload_digest(v_payload)
      OR NULLIF(v_receipt->>'replay_identity_digest','') IS NULL THEN
      RAISE EXCEPTION 'new operation lacks its own bound identity %: %',v_fixture.rpc,v_receipt;
    END IF;
    IF NULLIF(current_setting('app.replay_identity_context',true),'') IS NOT NULL THEN
      RAISE EXCEPTION 'receipt did not consume transaction context: %',v_fixture.rpc;
    END IF;
    CASE v_fixture.entity_type
      WHEN 'project' THEN SELECT to_jsonb(t) INTO v_projection FROM public.projects t WHERE id=v_fixture.entity_id;
      WHEN 'focus-session' THEN SELECT to_jsonb(t) INTO v_projection FROM public.focus_sessions t WHERE id=v_fixture.entity_id;
      WHEN 'routine-task' THEN SELECT to_jsonb(t) INTO v_projection FROM public.routine_tasks t WHERE id=v_fixture.entity_id;
      ELSE SELECT to_jsonb(t) INTO v_projection FROM public.user_preferences t WHERE user_id=v_fixture.entity_id;
    END CASE;

    -- CASE cross-deployment-same-logical-payload: lost response then a release,
    -- epoch, target, origin and protocol change must return the same receipt.
    v_retry:=v_payload||jsonb_build_object('protocol_version',v_protocol+1,'deployment_epoch',v_epoch+1,
      'deployment_target','synthetic-b','client_git_sha','release-b','client_origin','https://b.invalid');
    EXECUTE format('SELECT public.%I($1)',v_fixture.rpc) INTO v_result USING v_retry;
    IF v_result IS DISTINCT FROM v_first THEN RAISE EXCEPTION 'cross deployment replay mismatch %: %',v_fixture.rpc,v_result; END IF;
    IF(SELECT to_jsonb(l) FROM public.sync_operation_log l WHERE operation_id=v_op) IS DISTINCT FROM v_receipt THEN
      RAISE EXCEPTION 'stable replay rewrote receipt evidence %',v_fixture.rpc;
    END IF;

    -- CASE changed-business-is-never-old-applied.
    v_changed:=CASE v_fixture.entity_type
      WHEN 'project' THEN jsonb_set(v_retry,'{project,title}','"changed business"')
      WHEN 'focus-session' THEN jsonb_set(v_retry,'{focus_session,session_state,label}','"changed business"')
      WHEN 'routine-task' THEN jsonb_set(v_retry,'{routine_task,title}','"changed business"')
      ELSE jsonb_set(v_retry,'{preferences,theme}','"changed-business"') END;
    EXECUTE format('SELECT public.%I($1)',v_fixture.rpc) INTO v_result USING v_changed;
    IF v_result->>'status' IS DISTINCT FROM 'unauthorized' OR v_result->>'reason' IS DISTINCT FROM 'operation_id_payload_mismatch' THEN
      RAISE EXCEPTION 'changed business falsely acknowledged %: %',v_fixture.rpc,v_result;
    END IF;

    -- CASE foreign-owner-replay-is-rejected.
    PERFORM set_config('request.jwt.claim.sub',v_foreign::text,true);
    PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_foreign,'role','authenticated')::text,true);
    EXECUTE format('SELECT public.%I($1)',v_fixture.rpc) INTO v_result USING v_retry;
    IF v_result->>'status' IS DISTINCT FROM 'unauthorized' THEN RAISE EXCEPTION 'foreign replay acknowledged %: %',v_fixture.rpc,v_result; END IF;
    PERFORM set_config('request.jwt.claim.sub',v_owner::text,true);
    PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner,'role','authenticated')::text,true);

    -- CASE exact-legacy-raw-ratchets; original raw/result evidence is immutable.
    v_legacy_op:=('c52bddc6-c489-47bc-ae96-'||lpad(v_counter::text,12,'0'))::uuid;
    v_payload:=jsonb_set(v_payload,'{operation_id}',to_jsonb(v_legacy_op));
    v_first:=jsonb_build_object('status','applied','operation_id',v_legacy_op,'evidence','legacy-exact');
    INSERT INTO public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,payload_digest,result_payload)
      VALUES(v_legacy_op,v_owner,v_fixture.entity_type,v_fixture.entity_id,'applied',encode(extensions.digest(v_payload::text,'sha256'),'hex'),v_first);
    EXECUTE format('SELECT public.%I($1)',v_fixture.rpc) INTO v_result USING v_payload;
    IF v_result IS DISTINCT FROM v_first OR NOT EXISTS(SELECT 1 FROM public.sync_operation_log
      WHERE operation_id=v_legacy_op AND replay_payload_digest=public.sync_rpc_replay_payload_digest(v_payload)
        AND replay_identity_digest IS NOT NULL AND payload_digest=encode(extensions.digest(v_payload::text,'sha256'),'hex') AND result_payload=v_first) THEN
      RAISE EXCEPTION 'exact raw legacy proof failed %: %',v_fixture.rpc,v_result;
    END IF;
    v_retry:=v_payload||jsonb_build_object('client_git_sha','release-after-ratchet','deployment_epoch',v_epoch+1);
    EXECUTE format('SELECT public.%I($1)',v_fixture.rpc) INTO v_result USING v_retry;
    IF v_result IS DISTINCT FROM v_first THEN RAISE EXCEPTION 'ratcheted legacy cannot replay across deploy %',v_fixture.rpc; END IF;

    -- CASE legacy-raw-mismatch-preserves-unknown: same logical payload with
    -- only a new release is still unprovable before an exact raw ratchet.
    v_legacy_op:=('c52bddc6-c489-47bc-ae97-'||lpad(v_counter::text,12,'0'))::uuid;
    v_payload:=jsonb_set(v_payload,'{operation_id}',to_jsonb(v_legacy_op));
    INSERT INTO public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,payload_digest,result_payload)
      VALUES(v_legacy_op,v_owner,v_fixture.entity_type,v_fixture.entity_id,'applied',encode(extensions.digest(v_payload::text,'sha256'),'hex'),
        jsonb_build_object('status','applied','operation_id',v_legacy_op,'evidence','legacy-unproven'));
    SELECT to_jsonb(l) INTO v_receipt FROM public.sync_operation_log l WHERE operation_id=v_legacy_op;
    v_retry:=v_payload||jsonb_build_object('client_git_sha','different-release');
    EXECUTE format('SELECT public.%I($1)',v_fixture.rpc) INTO v_result USING v_retry;
    IF v_result->>'status' IS DISTINCT FROM 'reconciliation-pending' OR v_result->>'reason' IS DISTINCT FROM 'legacy_receipt_identity_unproven'
      OR v_result->>'operation_id' IS DISTINCT FROM v_legacy_op::text THEN
      RAISE EXCEPTION 'unproven legacy was falsely settled %: %',v_fixture.rpc,v_result;
    END IF;
    IF(SELECT to_jsonb(l) FROM public.sync_operation_log l WHERE operation_id=v_legacy_op) IS DISTINCT FROM v_receipt THEN
      RAISE EXCEPTION 'unproven legacy evidence mutated %',v_fixture.rpc;
    END IF;
    -- CASE legacy-raw-different-business-is-also-unknown (the R2 counterexample).
    v_changed:=CASE v_fixture.entity_type
      WHEN 'project' THEN jsonb_set(v_payload,'{project,title}','"legacy changed business"')
      WHEN 'focus-session' THEN jsonb_set(v_payload,'{focus_session,session_state,label}','"legacy changed business"')
      WHEN 'routine-task' THEN jsonb_set(v_payload,'{routine_task,title}','"legacy changed business"')
      ELSE jsonb_set(v_payload,'{preferences,theme}','"legacy-changed-business"') END;
    EXECUTE format('SELECT public.%I($1)',v_fixture.rpc) INTO v_result USING v_changed;
    IF v_result->>'status' IS DISTINCT FROM 'reconciliation-pending'
      OR(SELECT to_jsonb(l) FROM public.sync_operation_log l WHERE operation_id=v_legacy_op) IS DISTINCT FROM v_receipt THEN
      RAISE EXCEPTION 'different business replay falsely settled legacy %: %',v_fixture.rpc,v_result;
    END IF;
    -- Both digests NULL, or a different business payload, must also stay UNKNOWN.
    UPDATE public.sync_operation_log SET payload_digest=NULL WHERE operation_id=v_legacy_op;
    SELECT to_jsonb(l) INTO v_receipt FROM public.sync_operation_log l WHERE operation_id=v_legacy_op;
    v_changed:=v_payload||jsonb_build_object('base_updated_at','2026-01-01T00:00:00Z');
    EXECUTE format('SELECT public.%I($1)',v_fixture.rpc) INTO v_result USING v_changed;
    IF v_result->>'status' IS DISTINCT FROM 'reconciliation-pending'
      OR(SELECT to_jsonb(l) FROM public.sync_operation_log l WHERE operation_id=v_legacy_op) IS DISTINCT FROM v_receipt THEN
      RAISE EXCEPTION 'digestless legacy was acknowledged or rewritten %: %',v_fixture.rpc,v_result;
    END IF;

    -- CASE same-operation-different-entity is never a replay (including an
    -- accidental cross-RPC use of the same client UUID).
    v_retry:=jsonb_set(v_payload,'{operation_id}',to_jsonb(v_op));
    IF v_fixture.entity_type<>'user-preferences' THEN
      v_retry:=jsonb_set(v_retry,ARRAY[CASE v_fixture.entity_type WHEN 'focus-session' THEN 'focus_session'
        WHEN 'routine-task' THEN 'routine_task' ELSE 'project' END,'id'],to_jsonb('25fbfd6e-406f-4396-919b-2404ae3d1f00'::text));
      EXECUTE format('SELECT public.%I($1)',v_fixture.rpc) INTO v_result USING v_retry;
      IF v_result->>'reason' IS DISTINCT FROM 'operation_id_entity_mismatch' THEN RAISE EXCEPTION 'entity collision accepted %: %',v_fixture.rpc,v_result; END IF;
    END IF;
    CASE v_fixture.entity_type
      WHEN 'project' THEN SELECT to_jsonb(t) INTO v_current_projection FROM public.projects t WHERE id=v_fixture.entity_id;
      WHEN 'focus-session' THEN SELECT to_jsonb(t) INTO v_current_projection FROM public.focus_sessions t WHERE id=v_fixture.entity_id;
      WHEN 'routine-task' THEN SELECT to_jsonb(t) INTO v_current_projection FROM public.routine_tasks t WHERE id=v_fixture.entity_id;
      ELSE SELECT to_jsonb(t) INTO v_current_projection FROM public.user_preferences t WHERE user_id=v_fixture.entity_id;
    END CASE;
    IF v_current_projection IS DISTINCT FROM v_projection THEN RAISE EXCEPTION 'replay/unknown changed authoritative entity %',v_fixture.rpc; END IF;
    RAISE NOTICE 'PASS replay_identity public RPC %, unchanged owner/operation/entity and legacy evidence',v_fixture.rpc;
  END LOOP;

  -- CASE transaction-guc-does-not-contaminate-next-receipt: represent an old
  -- unwrapped/nested caller after the public RPCs above in this transaction.
  PERFORM set_config('app.payload_digest','unbound-earlier-operation',true);
  PERFORM set_config('app.replay_payload_digest','unbound-earlier-operation',true);
  INSERT INTO public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,result_payload)
    VALUES(v_unbound_op,v_owner,'project',v_project,'applied','{"status":"applied","evidence":"unbound-legacy"}');
  IF EXISTS(SELECT 1 FROM public.sync_operation_log WHERE operation_id=v_unbound_op
    AND(payload_digest IS NOT NULL OR replay_payload_digest IS NOT NULL OR replay_identity_digest IS NOT NULL)) THEN
    RAISE EXCEPTION 'an unrelated receipt inherited prior transaction GUC digests';
  END IF;
  RAISE NOTICE 'PASS replay_identity transaction GUC binding/consumption';
  IF has_function_privilege('anon','public.sync_rpc_replay_identity(uuid,uuid,jsonb)','EXECUTE')
    OR has_function_privilege('authenticated','public.sync_rpc_replay_identity(uuid,uuid,jsonb)','EXECUTE')
    OR has_function_privilege('service_role','public.sync_rpc_replay_identity(uuid,uuid,jsonb)','EXECUTE') THEN
    RAISE EXCEPTION 'private replay helper is publicly callable';
  END IF;
END;
$public_rpc_replay_identity$;
ROLLBACK;
