-- Synthetic-only public RPC acceptance; root owns SQL execution. No production DML.
-- Run before 025 for RED, then after 025 for GREEN on the exact production baseline.
BEGIN;
DO $task_content_type_behavior$
DECLARE
  v_owner uuid:='25000000-0000-4000-8000-000000000001';
  v_foreign uuid:='25000000-0000-4000-8000-000000000002';
  v_project uuid:='25000000-0000-4000-8000-000000000003';
  v_task uuid:='25000000-0000-4000-8000-000000000004';
  v_env jsonb; v_payload jsonb; v_result jsonb; v_first jsonb; v_before jsonb;
  v_row jsonb; v_content jsonb; v_kind text; v_intent text; v_operation uuid;
  v_protocol integer; v_epoch bigint; v_case integer:=0; v_base timestamptz;
  v_raw_digest text; v_log_count bigint; v_existing_log jsonb;
BEGIN
  INSERT INTO auth.users(id) VALUES(v_owner),(v_foreign);
  PERFORM set_config('request.jwt.claim.sub',v_owner::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner,'role','authenticated')::text,true);
  INSERT INTO public.projects(id,owner_id,title) VALUES(v_project,v_owner,'025 synthetic owner');
  INSERT INTO public.tasks(id,project_id,title,content,stage,rank,"order",x,y,updated_at,tags,priority)
    VALUES(v_task,v_project,'retained title','retained original body',1,100,7,4,5,now()-interval '1 day','["retained-tag"]','high');
  SELECT coalesce(min_protocol_version,1),coalesce(deployment_epoch,0) INTO v_protocol,v_epoch
    FROM public.sync_protocol_state WHERE scope='global';
  v_env:=jsonb_build_object('protocol_version',coalesce(v_protocol,1),'deployment_epoch',coalesce(v_epoch,0),
    'client_git_sha','025-release-a','client_origin','https://synthetic.invalid');
  SELECT to_jsonb(t),t.updated_at INTO v_before,v_base FROM public.tasks t WHERE id=v_task;

  -- CASE malformed full/text content never mutates row or creates a false applied receipt.
  FOREACH v_intent IN ARRAY ARRAY['task_full_upsert','task_text_update'] LOOP
    FOR v_kind,v_content IN SELECT * FROM (VALUES
      ('null','null'::jsonb),('number','7'::jsonb),('object','{"malformed":true}'::jsonb),
      ('array','["malformed"]'::jsonb),('boolean','true'::jsonb)
    ) AS cases(kind,content) LOOP
      v_case:=v_case+1;
      v_operation:=('25000000-0000-4000-8000-'||lpad((100+v_case)::text,12,'0'))::uuid;
      v_payload:=v_env||jsonb_build_object('operation_id',v_operation,'base_updated_at',v_base,
        'task',jsonb_build_object('id',v_task,'project_id',v_project,'title','must not change',
          'content',v_content,'write_intent',v_intent,'updated_at',now()+interval '1 second'));
      PERFORM set_config('role','authenticated',true);
      v_result:=public.sync_upsert_task(v_payload);
      PERFORM set_config('role','postgres',true);
      IF v_result->>'status' IS DISTINCT FROM 'reconciliation-pending'
        OR v_result->>'reason' IS DISTINCT FROM 'task_content_type_invalid'
        OR v_result->>'decision' IS DISTINCT FROM 'preserve-local-operation'
        OR v_result->>'operation_id' IS DISTINCT FROM v_operation::text
      THEN RAISE EXCEPTION '025 invalid %/% was not explicitly retained: %',v_intent,v_kind,v_result; END IF;
      SELECT to_jsonb(t) INTO v_row FROM public.tasks t WHERE id=v_task;
      IF v_row IS DISTINCT FROM v_before THEN RAISE EXCEPTION '025 invalid %/% overwrote original row',v_intent,v_kind; END IF;
      IF EXISTS(SELECT 1 FROM public.sync_operation_log WHERE operation_id=v_operation) THEN
        RAISE EXCEPTION '025 invalid %/% installed an acknowledgement receipt',v_intent,v_kind;
      END IF;
      -- Immutable bad evidence stays UNKNOWN across envelope changes, with the original UUID.
      PERFORM set_config('role','authenticated',true);
      v_result:=public.sync_upsert_task(v_payload||jsonb_build_object('client_git_sha','025-release-b',
        'client_origin','https://synthetic-b.invalid','deployment_epoch',coalesce(v_epoch,0)+1));
      PERFORM set_config('role','postgres',true);
      IF v_result->>'status' IS DISTINCT FROM 'reconciliation-pending'
        OR v_result->>'reason' IS DISTINCT FROM 'task_content_type_invalid'
        OR v_result->>'operation_id' IS DISTINCT FROM v_operation::text
        OR (SELECT to_jsonb(t) FROM public.tasks t WHERE id=v_task) IS DISTINCT FROM v_before
      THEN RAISE EXCEPTION '025 invalid cross-release request changed state: %',v_result; END IF;
    END LOOP;
  END LOOP;

  -- CASE raw absent key preserves body; explicit empty string remains a legitimate clear.
  FOREACH v_intent IN ARRAY ARRAY['task_full_upsert','task_text_update'] LOOP
    v_case:=v_case+1;
    v_operation:=('25000000-0000-4000-8000-'||lpad((100+v_case)::text,12,'0'))::uuid;
    v_payload:=v_env||jsonb_build_object('operation_id',v_operation,'base_updated_at',v_base,
      'task',jsonb_build_object('id',v_task,'project_id',v_project,'title','valid partial title',
        'write_intent',v_intent,'updated_at',now()+interval '1 second'));
    PERFORM set_config('role','authenticated',true);
    v_result:=public.sync_upsert_task(v_payload);
    PERFORM set_config('role','postgres',true);
    IF v_result->>'status' IS DISTINCT FROM 'applied'
      OR (SELECT content FROM public.tasks WHERE id=v_task) IS DISTINCT FROM 'retained original body'
    THEN RAISE EXCEPTION '025 absent content did not preserve original body: %',v_result; END IF;
    v_first:=v_result;
    SELECT to_jsonb(l) INTO v_existing_log FROM public.sync_operation_log l WHERE operation_id=v_operation;
    PERFORM set_config('role','authenticated',true);
    v_result:=public.sync_upsert_task(v_payload||jsonb_build_object('client_git_sha','025-release-b',
      'client_origin','https://synthetic-b.invalid','deployment_epoch',coalesce(v_epoch,0)+1));
    PERFORM set_config('role','postgres',true);
    IF v_result IS DISTINCT FROM v_first
      OR (SELECT to_jsonb(l) FROM public.sync_operation_log l WHERE operation_id=v_operation) IS DISTINCT FROM v_existing_log
    THEN RAISE EXCEPTION '025 valid partial replay changed receipt or payload: %',v_result; END IF;
    -- Content addition is a business change; it cannot replay a prior applied result.
    PERFORM set_config('role','authenticated',true);
    v_result:=public.sync_upsert_task(jsonb_set(v_payload,'{task,content}','"different body"'));
    PERFORM set_config('role','postgres',true);
    IF v_result->>'reason' IS DISTINCT FROM 'operation_id_payload_mismatch' THEN
      RAISE EXCEPTION '025 changed business content replayed old applied: %',v_result;
    END IF;

    v_case:=v_case+1;
    v_operation:=('25000000-0000-4000-8000-'||lpad((100+v_case)::text,12,'0'))::uuid;
    v_payload:=jsonb_set(v_payload,'{operation_id}',to_jsonb(v_operation::text));
    v_payload:=jsonb_set(v_payload,'{task,content}','""');
    PERFORM set_config('role','authenticated',true);
    v_result:=public.sync_upsert_task(v_payload);
    PERFORM set_config('role','postgres',true);
    IF v_result->>'status' IS DISTINCT FROM 'applied'
      OR (SELECT content FROM public.tasks WHERE id=v_task) IS DISTINCT FROM ''
    THEN RAISE EXCEPTION '025 explicit empty string did not clear: %',v_result; END IF;
    UPDATE public.tasks SET content='retained original body' WHERE id=v_task;
    SELECT updated_at INTO v_base FROM public.tasks WHERE id=v_task;
  END LOOP;

  -- CASE foreign owner and protocol guards still win over the shape diagnosis.
  v_payload:=v_env||jsonb_build_object('operation_id','25000000-0000-4000-8000-000000000201',
    'base_updated_at',v_base,'task',jsonb_build_object('id',v_task,'project_id',v_project,
      'title','forbidden','content','null'::jsonb,'write_intent','task_text_update','updated_at',now()+interval '1 second'));
  PERFORM set_config('request.jwt.claim.sub',v_foreign::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_foreign,'role','authenticated')::text,true);
  PERFORM set_config('role','authenticated',true);
  v_result:=public.sync_upsert_task(v_payload);
  PERFORM set_config('role','postgres',true);
  IF v_result->>'status' IS DISTINCT FROM 'unauthorized'
    OR (SELECT content FROM public.tasks WHERE id=v_task) IS DISTINCT FROM 'retained original body'
  THEN RAISE EXCEPTION '025 foreign owner guard changed: %',v_result; END IF;
  PERFORM set_config('request.jwt.claim.sub',v_owner::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner,'role','authenticated')::text,true);
  v_payload:=v_payload||jsonb_build_object('operation_id','25000000-0000-4000-8000-000000000202',
    'protocol_version',-1);
  PERFORM set_config('role','authenticated',true);
  v_result:=public.sync_upsert_task(v_payload);
  PERFORM set_config('role','postgres',true);
  IF v_result->>'status' IS DISTINCT FROM 'client-version-rejected' THEN
    RAISE EXCEPTION '025 protocol guard changed: %',v_result;
  END IF;
  RAISE NOTICE '025 public task content behavior GREEN: 10 malformed cases, cross-release UNKNOWN, absent-preserve, empty-clear, replay identity, owner and protocol';
END;
$task_content_type_behavior$;
ROLLBACK;
