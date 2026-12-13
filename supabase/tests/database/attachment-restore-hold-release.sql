-- Synthetic transactional behavior test for explicit attachment restore hold
-- release. Root runs this in the existing managed Supabase-profile sandbox;
-- this file never starts a container or contacts a remote service. All
-- fixtures and function calls roll back.
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout='60s';
SET LOCAL lock_timeout='5s';
SET LOCAL TIME ZONE 'UTC';
DO $test$
DECLARE
  v_owner_a uuid := 'a1230000-0000-4000-8000-000000000001';
  v_owner_b uuid := 'a1230000-0000-4000-8000-000000000002';
  v_project_a uuid := 'a1230000-0000-4000-8000-000000000100';
  v_task_a uuid := 'a1230000-0000-4000-8000-000000000201';
  v_task_b uuid := 'a1230000-0000-4000-8000-000000000202';
  v_task_shared uuid := 'a1230000-0000-4000-8000-000000000203';
  v_task_deleted uuid := 'a1230000-0000-4000-8000-000000000204';
  v_task_claim uuid := 'a1230000-0000-4000-8000-000000000205';
  v_task_settled_trash uuid := 'a1230000-0000-4000-8000-000000000206';
  v_task_settled_live uuid := 'a1230000-0000-4000-8000-000000000207';
  v_task_settled_only uuid := 'a1230000-0000-4000-8000-000000000208';
  v_task_settled_missing uuid := 'a1230000-0000-4000-8000-000000000209';
  v_task_settled_trash2 uuid := 'a1230000-0000-4000-8000-000000000210';
  v_run uuid := 'a1230000-0000-4000-8000-000000000301';
  v_run_abandoned uuid := 'a1230000-0000-4000-8000-000000000302';
  v_run_soft uuid := 'a1230000-0000-4000-8000-000000000303';
  v_run_shared_one uuid := 'a1230000-0000-4000-8000-000000000304';
  v_run_shared_two uuid := 'a1230000-0000-4000-8000-000000000305';
  v_run_deleted uuid := 'a1230000-0000-4000-8000-000000000306';
  v_run_claim uuid := 'a1230000-0000-4000-8000-000000000307';
  v_run_settled_all uuid := 'a1230000-0000-4000-8000-000000000308';
  v_run_settled_mixed uuid := 'a1230000-0000-4000-8000-000000000309';
  v_run_settled_only uuid := 'a1230000-0000-4000-8000-000000000310';
  v_run_settled_missing uuid := 'a1230000-0000-4000-8000-000000000311';
  v_result jsonb;
  v_read jsonb;
  v_tasks jsonb;
  v_digest text;
  v_digest_two text;
  v_digest_shared_one text;
  v_digest_shared_two text;
  v_digest_deleted text;
  v_digest_claim text;
  v_digest_settled_all text;
  v_digest_settled_mixed text;
  v_digest_settled_only text;
  v_digest_settled_missing text;
  v_released_at_settled timestamptz;
  v_path text;
  v_shared_path text;
  v_deleted_path text;
  v_claim_path text;
  v_released_at timestamptz;
  v_second_released_at timestamptz;
  v_seen integer;
  v_updated_at timestamptz;
  v_claim boolean;
  v_retire jsonb;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner_a),(v_owner_b);
  INSERT INTO public.projects(id,owner_id,title) VALUES
    (v_project_a,v_owner_a,'release owner');
  INSERT INTO public.tasks(id,project_id,title,content) VALUES
    (v_task_a,v_project_a,'release task A','body A'),
    (v_task_b,v_project_a,'release task B','body B'),
    (v_task_shared,v_project_a,'release shared task','body S'),
    (v_task_deleted,v_project_a,'release deleted task','body D'),
    (v_task_claim,v_project_a,'release claim task','body C'),
    (v_task_settled_trash,v_project_a,'settled trash task','body ST'),
    (v_task_settled_live,v_project_a,'settled live task','body SL'),
    (v_task_settled_only,v_project_a,'settled active-only task','body SO'),
    (v_task_settled_missing,v_project_a,'settled missing task','body SM'),
    (v_task_settled_trash2,v_project_a,'settled mixed trash task','body S2');
  INSERT INTO storage.buckets(id,name) VALUES ('attachments','attachments')
    ON CONFLICT (id) DO NOTHING;

  PERFORM set_config('request.jwt.claim.sub',v_owner_a::text,true);
  PERFORM set_config('request.jwt.claim.role','authenticated',true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner_a,'role','authenticated')::text,true);

  -- ------------------------------------------------------------------
  -- Run 1: published requires active references, then releases once.
  -- ------------------------------------------------------------------
  v_tasks := jsonb_build_array(jsonb_build_object(
    'id',v_task_a::text,'projectId',v_project_a::text,
    'attachments',jsonb_build_array(jsonb_build_object('id','a1230000_file','name','a.png'))
  ));
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'held' THEN
    RAISE EXCEPTION 'acquire did not return held: %',v_result;
  END IF;
  v_digest := v_result->>'payload_digest';
  v_path := v_owner_a::text||'/'||v_project_a::text||'/'||v_task_a::text||'/a1230000_file.png';
  IF (v_result->>'object_count')::integer IS DISTINCT FROM 1
    OR (v_result->'objects'->0->>'object_path') IS DISTINCT FROM v_path THEN
    RAISE EXCEPTION 'held path shape mismatch: %',v_result;
  END IF;

  -- No active task attachment yet: published must stay holding.
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run,v_digest,'published');
  IF v_result->>'status' IS DISTINCT FROM 'not-ready'
    OR (v_result->>'unreferenced_count')::integer IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'published without references was not not-ready: %',v_result;
  END IF;
  IF (SELECT state FROM public.attachment_restore_runs
      WHERE owner_id=v_owner_a AND restore_run_id=v_run) IS DISTINCT FROM 'holding' THEN
    RAISE EXCEPTION 'not-ready changed run state';
  END IF;

  -- Soft-deleted attachment is not an active reference.
  UPDATE public.tasks
  SET attachments = jsonb_build_array(jsonb_build_object(
    'id','a1230000_file','name','a.png','deletedAt',now()))
  WHERE id=v_task_a;
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run,v_digest,'published');
  IF v_result->>'status' IS DISTINCT FROM 'not-ready' THEN
    RAISE EXCEPTION 'soft-deleted attachment counted as active reference: %',v_result;
  END IF;

  -- Deleted task/project metadata is not proof of a current published reference.
  UPDATE public.tasks
  SET attachments = jsonb_build_array(jsonb_build_object('id','a1230000_file','name','a.png')),
      deleted_at = now()
  WHERE id=v_task_a;
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run,v_digest,'published');
  IF v_result->>'status' IS DISTINCT FROM 'not-ready' THEN
    RAISE EXCEPTION 'deleted task counted as active published reference: %',v_result;
  END IF;
  UPDATE public.tasks SET deleted_at=NULL WHERE id=v_task_a;
  -- A subtransaction rolls back this fixture; do not bypass the real
  -- project-resurrection guard by clearing deleted_at in an ordinary write.
  BEGIN
    UPDATE public.projects SET deleted_at=now() WHERE id=v_project_a;
    v_result := public.release_attachment_restore_hold(v_owner_a,v_run,v_digest,'published');
    IF v_result->>'status' IS DISTINCT FROM 'not-ready' THEN
      RAISE EXCEPTION 'deleted project counted as active published reference: %',v_result;
    END IF;
    RAISE EXCEPTION 'rollback deleted project fixture' USING ERRCODE='ZX001';
  EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL;
  END;
  -- Active reference: published releases exactly once.
  UPDATE public.tasks
  SET attachments = jsonb_build_array(jsonb_build_object('id','a1230000_file','name','a.png'))
  WHERE id=v_task_a;
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run,v_digest,'published');
  IF v_result->>'status' IS DISTINCT FROM 'released'
    OR v_result->>'mode' IS DISTINCT FROM 'published'
    OR v_result->>'released_by' IS DISTINCT FROM v_owner_a::text THEN
    RAISE EXCEPTION 'published release mismatch: %',v_result;
  END IF;
  v_released_at := (v_result->>'released_at')::timestamptz;

  -- Hold rows stay as evidence.
  SELECT count(*) INTO v_seen FROM public.attachment_object_restore_holds
    WHERE owner_id=v_owner_a AND restore_run_id=v_run;
  IF v_seen IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'release deleted or changed hold evidence: %',v_seen;
  END IF;

  v_read := public.read_attachment_restore_hold(v_owner_a,v_run,100,NULL);
  IF v_read->>'status' IS DISTINCT FROM 'released'
    OR v_read->>'released_reason' IS DISTINCT FROM 'published'
    OR v_read->>'released_by' IS DISTINCT FROM v_owner_a::text
    OR (v_read->>'object_count')::integer IS DISTINCT FROM 1
    OR jsonb_array_length(v_read->'objects') IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'released read receipt mismatch: %',v_read;
  END IF;

  -- Idempotent replay does not move released_at.
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run,v_digest,'published');
  IF v_result->>'status' IS DISTINCT FROM 'already-released' THEN
    RAISE EXCEPTION 'replay was not already-released: %',v_result;
  END IF;
  v_second_released_at := (v_result->>'released_at')::timestamptz;
  IF v_second_released_at IS DISTINCT FROM v_released_at THEN
    RAISE EXCEPTION 'replay moved released_at';
  END IF;

  -- Stale digest never releases.
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run,repeat('0',64),'abandoned');
  IF v_result->>'status' IS DISTINCT FROM 'stale'
    OR v_result->>'reason' IS DISTINCT FROM 'released_digest_mismatch' THEN
    RAISE EXCEPTION 'released run accepted a stale digest: %',v_result;
  END IF;

  -- Acquire on a released run does not append holds.
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'released' THEN
    RAISE EXCEPTION 'released run accepted append: %',v_result;
  END IF;

  -- List mode only shows holding runs.
  v_read := public.read_attachment_restore_hold(v_owner_a,NULL,100,NULL);
  IF jsonb_array_length(v_read->'runs') IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'released run leaked into holding discovery: %',v_read;
  END IF;

  -- ------------------------------------------------------------------
  -- Run 2: abandoned release does not require references.
  -- ------------------------------------------------------------------
  v_tasks := jsonb_build_array(jsonb_build_object(
    'id',v_task_b::text,'projectId',v_project_a::text,
    'attachments',jsonb_build_array(jsonb_build_object('id','a1230000_file_b','name','b.txt'))
  ));
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run_abandoned,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'held' THEN
    RAISE EXCEPTION 'abandoned acquire failed: %',v_result;
  END IF;
  v_digest_two := v_result->>'payload_digest';
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_abandoned,v_digest_two,'abandoned');
  IF v_result->>'status' IS DISTINCT FROM 'released'
    OR v_result->>'mode' IS DISTINCT FROM 'abandoned' THEN
    RAISE EXCEPTION 'abandoned release mismatch: %',v_result;
  END IF;

  -- Cross-owner run id and owner auth fence.
  PERFORM set_config('request.jwt.claim.sub',v_owner_b::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner_b,'role','authenticated')::text,true);
  v_result := public.release_attachment_restore_hold(v_owner_b,v_run,v_digest,'abandoned');
  IF v_result->>'status' IS DISTINCT FROM 'unauthorized'
    OR v_result->>'reason' IS DISTINCT FROM 'restore_run_owner_mismatch' THEN
    RAISE EXCEPTION 'cross-owner run release was accepted: %',v_result;
  END IF;
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_abandoned,v_digest_two,'abandoned');
  IF v_result->>'status' IS DISTINCT FROM 'unauthorized'
    OR v_result->>'reason' IS DISTINCT FROM 'owner_auth_mismatch' THEN
    RAISE EXCEPTION 'foreign auth released an owner run: %',v_result;
  END IF;
  PERFORM set_config('request.jwt.claim.sub',v_owner_a::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner_a,'role','authenticated')::text,true);

  -- ------------------------------------------------------------------
  -- Soft-deleted payload attachment: not-required, no run created.
  -- ------------------------------------------------------------------
  v_tasks := jsonb_build_array(jsonb_build_object(
    'id',v_task_a::text,'projectId',v_project_a::text,
    'attachments',jsonb_build_array(jsonb_build_object(
      'id','a1230000_file_deleted','name','d.png','deletedAt',now()))
  ));
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run_soft,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'not-required' THEN
    RAISE EXCEPTION 'soft-deleted attachment was held: %',v_result;
  END IF;
  IF EXISTS (SELECT 1 FROM public.attachment_restore_runs
      WHERE owner_id=v_owner_a AND restore_run_id=v_run_soft) THEN
    RAISE EXCEPTION 'soft-deleted attachment created a run';
  END IF;

  -- ------------------------------------------------------------------
  -- Two holding runs on the same path: releasing one keeps the shield.
  -- ------------------------------------------------------------------
  v_tasks := jsonb_build_array(jsonb_build_object(
    'id',v_task_shared::text,'projectId',v_project_a::text,
    'attachments',jsonb_build_array(jsonb_build_object('id','a1230000_shared','name','s.png'))
  ));
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run_shared_one,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'held' THEN
    RAISE EXCEPTION 'shared acquire one failed: %',v_result;
  END IF;
  v_digest_shared_one := v_result->>'payload_digest';
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run_shared_two,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'held' THEN
    RAISE EXCEPTION 'shared acquire two failed: %',v_result;
  END IF;
  v_digest_shared_two := v_result->>'payload_digest';
  v_shared_path := v_owner_a::text||'/'||v_project_a::text||'/'||v_task_shared::text||'/a1230000_shared.png';

  v_retire := public.retire_attachment_objects_internal(v_owner_a,
    jsonb_build_array(jsonb_build_object('object_path',v_shared_path,'operation_id','release-test-1')),
    'release-test');
  IF v_retire->>'status' IS DISTINCT FROM 'shielded' THEN
    RAISE EXCEPTION 'two holding runs did not shield: %',v_retire;
  END IF;

  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_shared_one,v_digest_shared_one,'abandoned');
  IF v_result->>'status' IS DISTINCT FROM 'released' THEN
    RAISE EXCEPTION 'shared release one failed: %',v_result;
  END IF;
  v_retire := public.retire_attachment_objects_internal(v_owner_a,
    jsonb_build_array(jsonb_build_object('object_path',v_shared_path,'operation_id','release-test-2')),
    'release-test');
  IF v_retire->>'status' IS DISTINCT FROM 'shielded' THEN
    RAISE EXCEPTION 'second holding run still shields was violated: %',v_retire;
  END IF;

  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_shared_two,v_digest_shared_two,'abandoned');
  IF v_result->>'status' IS DISTINCT FROM 'released' THEN
    RAISE EXCEPTION 'shared release two failed: %',v_result;
  END IF;
  v_retire := public.retire_attachment_objects_internal(v_owner_a,
    jsonb_build_array(jsonb_build_object('object_path',v_shared_path,'operation_id','release-test-3')),
    'release-test');
  IF v_retire->>'status' IS DISTINCT FROM 'retired' THEN
    RAISE EXCEPTION 'released run no longer shields was violated: %',v_retire;
  END IF;

  -- ------------------------------------------------------------------
  -- Cleanup fence: holding blocks, release lets the maintenance loop run.
  -- ------------------------------------------------------------------
  UPDATE public.tasks
  SET attachments = jsonb_build_array(jsonb_build_object('id','a1230000_del','name','d.png')),
      deleted_at = now() - interval '31 days'
  WHERE id=v_task_deleted;
  v_tasks := jsonb_build_array(jsonb_build_object(
    'id',v_task_deleted::text,'projectId',v_project_a::text,
    'attachments',jsonb_build_array(jsonb_build_object('id','a1230000_del','name','d.png'))
  ));
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run_deleted,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'held' THEN
    RAISE EXCEPTION 'deleted task acquire failed: %',v_result;
  END IF;
  v_digest_deleted := v_result->>'payload_digest';
  v_deleted_path := v_owner_a::text||'/'||v_project_a::text||'/'||v_task_deleted::text||'/a1230000_del.png';

  PERFORM public.cleanup_old_deleted_tasks();
  IF NOT EXISTS (SELECT 1 FROM public.tasks WHERE id=v_task_deleted) THEN
    RAISE EXCEPTION 'holding run did not block cleanup';
  END IF;

  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_deleted,v_digest_deleted,'abandoned');
  IF v_result->>'status' IS DISTINCT FROM 'released' THEN
    RAISE EXCEPTION 'deleted task release failed: %',v_result;
  END IF;
  PERFORM public.cleanup_old_deleted_tasks();
  IF EXISTS (SELECT 1 FROM public.tasks WHERE id=v_task_deleted) THEN
    RAISE EXCEPTION 'released run still blocked cleanup';
  END IF;

  -- ------------------------------------------------------------------
  -- Claim fence: holding blocks the claim, release allows it.
  -- ------------------------------------------------------------------
  UPDATE public.tasks
  SET attachments = jsonb_build_array(jsonb_build_object('id','a1230000_claim','name','c.png'))
  WHERE id=v_task_claim;
  v_tasks := jsonb_build_array(jsonb_build_object(
    'id',v_task_claim::text,'projectId',v_project_a::text,
    'attachments',jsonb_build_array(jsonb_build_object('id','a1230000_claim','name','c.png'))
  ));
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run_claim,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'held' THEN
    RAISE EXCEPTION 'claim task acquire failed: %',v_result;
  END IF;
  v_digest_claim := v_result->>'payload_digest';
  v_claim_path := v_owner_a::text||'/'||v_project_a::text||'/'||v_task_claim::text||'/a1230000_claim.png';
  SELECT updated_at INTO v_updated_at FROM public.tasks WHERE id=v_task_claim;

  v_claim := public.claim_task_attachment_cleanup(
    v_task_claim,v_project_a,v_updated_at,NULL,
    jsonb_build_array(jsonb_build_object(
      'bucket','attachments','object_path',v_claim_path,
      'owner_id',v_owner_a::text,'project_id',v_project_a::text,'task_id',v_task_claim::text)));
  IF v_claim IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'holding run did not block cleanup claim';
  END IF;

  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_claim,v_digest_claim,'abandoned');
  IF v_result->>'status' IS DISTINCT FROM 'released' THEN
    RAISE EXCEPTION 'claim task release failed: %',v_result;
  END IF;
  SELECT updated_at INTO v_updated_at FROM public.tasks WHERE id=v_task_claim;
  v_claim := public.claim_task_attachment_cleanup(
    v_task_claim,v_project_a,v_updated_at,NULL,
    jsonb_build_array(jsonb_build_object(
      'bucket','attachments','object_path',v_claim_path,
      'owner_id',v_owner_a::text,'project_id',v_project_a::text,'task_id',v_task_claim::text)));
  IF v_claim IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'released run still blocked cleanup claim';
  END IF;

  -- ------------------------------------------------------------------
  -- Settled release: tombstone-retained references after a successful
  -- restore. Trash data still blocks cleanup while holding, and reaches
  -- terminal cleanup once released. Missing references stay not-ready.
  -- ------------------------------------------------------------------
  UPDATE public.tasks
  SET attachments = jsonb_build_array(jsonb_build_object('id','a1230000_set_all','name','all.png')),
      deleted_at = now() - interval '31 days'
  WHERE id=v_task_settled_trash;
  UPDATE public.tasks
  SET attachments = jsonb_build_array(jsonb_build_object('id','a1230000_set_live','name','live.png'))
  WHERE id=v_task_settled_live;
  UPDATE public.tasks
  SET attachments = jsonb_build_array(jsonb_build_object('id','a1230000_set_trash2','name','trash2.png')),
      deleted_at = now()
  WHERE id=v_task_settled_trash2;
  UPDATE public.tasks
  SET attachments = jsonb_build_array(jsonb_build_object('id','a1230000_set_only','name','only.png'))
  WHERE id=v_task_settled_only;
  UPDATE public.tasks
  SET attachments = jsonb_build_array(jsonb_build_object('id','a1230000_set_missing','name','missing.png'))
  WHERE id=v_task_settled_missing;

  v_tasks := jsonb_build_array(jsonb_build_object(
    'id',v_task_settled_trash::text,'projectId',v_project_a::text,
    'attachments',jsonb_build_array(jsonb_build_object('id','a1230000_set_all','name','all.png'))
  ));
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run_settled_all,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'held' THEN
    RAISE EXCEPTION 'settled trash acquire failed: %',v_result;
  END IF;
  v_digest_settled_all := v_result->>'payload_digest';

  PERFORM public.cleanup_old_deleted_tasks();
  IF NOT EXISTS (SELECT 1 FROM public.tasks WHERE id=v_task_settled_trash) THEN
    RAISE EXCEPTION 'holding settled run did not block trash cleanup';
  END IF;

  -- Active-only references cannot use settled; published owns that case.
  v_tasks := jsonb_build_array(jsonb_build_object(
    'id',v_task_settled_only::text,'projectId',v_project_a::text,
    'attachments',jsonb_build_array(jsonb_build_object('id','a1230000_set_only','name','only.png'))
  ));
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run_settled_only,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'held' THEN
    RAISE EXCEPTION 'settled active-only acquire failed: %',v_result;
  END IF;
  v_digest_settled_only := v_result->>'payload_digest';
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_settled_only,v_digest_settled_only,'settled');
  IF v_result->>'status' IS DISTINCT FROM 'not-ready'
    OR v_result->>'reason' IS DISTINCT FROM 'no_deleted_reference'
    OR (v_result->>'deleted_count')::integer IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'settled accepted an active-only run: %',v_result;
  END IF;

  -- Missing reference is never deletion evidence.
  v_tasks := jsonb_build_array(jsonb_build_object(
    'id',v_task_settled_missing::text,'projectId',v_project_a::text,
    'attachments',jsonb_build_array(jsonb_build_object('id','a1230000_set_missing','name','missing.png'))
  ));
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run_settled_missing,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'held' THEN
    RAISE EXCEPTION 'settled missing acquire failed: %',v_result;
  END IF;
  v_digest_settled_missing := v_result->>'payload_digest';
  UPDATE public.tasks SET attachments='[]'::jsonb WHERE id=v_task_settled_missing;
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_settled_missing,v_digest_settled_missing,'settled');
  IF v_result->>'status' IS DISTINCT FROM 'not-ready'
    OR v_result->>'reason' IS DISTINCT FROM 'unreferenced_hold_paths'
    OR (v_result->>'unreferenced_count')::integer IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'settled treated a missing reference as deleted: %',v_result;
  END IF;

  -- Mixed active + trash references release, and hold rows stay as evidence.
  v_tasks := jsonb_build_array(
    jsonb_build_object(
      'id',v_task_settled_live::text,'projectId',v_project_a::text,
      'attachments',jsonb_build_array(jsonb_build_object('id','a1230000_set_live','name','live.png'))),
    jsonb_build_object(
      'id',v_task_settled_trash2::text,'projectId',v_project_a::text,
      'attachments',jsonb_build_array(jsonb_build_object('id','a1230000_set_trash2','name','trash2.png'))));
  v_result := public.acquire_attachment_restore_hold(v_owner_a,v_run_settled_mixed,v_tasks);
  IF v_result->>'status' IS DISTINCT FROM 'held'
    OR (v_result->>'object_count')::integer IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'settled mixed acquire failed: %',v_result;
  END IF;
  v_digest_settled_mixed := v_result->>'payload_digest';
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_settled_mixed,v_digest_settled_mixed,'settled');
  IF v_result->>'status' IS DISTINCT FROM 'released'
    OR v_result->>'mode' IS DISTINCT FROM 'settled'
    OR v_result->>'released_by' IS DISTINCT FROM v_owner_a::text THEN
    RAISE EXCEPTION 'settled mixed release mismatch: %',v_result;
  END IF;

  -- All-trash run releases, then terminal cleanup proceeds.
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_settled_all,v_digest_settled_all,'settled');
  IF v_result->>'status' IS DISTINCT FROM 'released'
    OR v_result->>'mode' IS DISTINCT FROM 'settled' THEN
    RAISE EXCEPTION 'settled trash release mismatch: %',v_result;
  END IF;
  v_released_at_settled := (v_result->>'released_at')::timestamptz;
  SELECT count(*) INTO v_seen FROM public.attachment_object_restore_holds
    WHERE owner_id=v_owner_a AND restore_run_id=v_run_settled_all;
  IF v_seen IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'settled release deleted hold evidence: %',v_seen;
  END IF;
  PERFORM public.cleanup_old_deleted_tasks();
  IF EXISTS (SELECT 1 FROM public.tasks WHERE id=v_task_settled_trash) THEN
    RAISE EXCEPTION 'settled release still blocked trash cleanup';
  END IF;

  -- Replay and stale digests do not move the settled receipt.
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_settled_all,v_digest_settled_all,'settled');
  IF v_result->>'status' IS DISTINCT FROM 'already-released'
    OR v_result->>'mode' IS DISTINCT FROM 'settled'
    OR (v_result->>'released_at')::timestamptz IS DISTINCT FROM v_released_at_settled THEN
    RAISE EXCEPTION 'settled replay mismatch: %',v_result;
  END IF;
  v_result := public.release_attachment_restore_hold(v_owner_a,v_run_settled_mixed,repeat('1',64),'settled');
  IF v_result->>'status' IS DISTINCT FROM 'stale'
    OR v_result->>'reason' IS DISTINCT FROM 'released_digest_mismatch' THEN
    RAISE EXCEPTION 'settled accepted a stale digest: %',v_result;
  END IF;

  -- Owner fence applies to settled too.
  PERFORM set_config('request.jwt.claim.sub',v_owner_b::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner_b,'role','authenticated')::text,true);
  v_result := public.release_attachment_restore_hold(v_owner_b,v_run_settled_only,v_digest_settled_only,'settled');
  IF v_result->>'status' IS DISTINCT FROM 'unauthorized'
    OR v_result->>'reason' IS DISTINCT FROM 'restore_run_owner_mismatch' THEN
    RAISE EXCEPTION 'settled accepted a cross-owner run: %',v_result;
  END IF;
  PERFORM set_config('request.jwt.claim.sub',v_owner_a::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_owner_a,'role','authenticated')::text,true);
  -- ------------------------------------------------------------------
  -- Function surface and ACL.
  -- ------------------------------------------------------------------
  IF to_regprocedure('public.release_attachment_restore_hold(uuid,uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'release function is missing';
  END IF;
  IF to_regprocedure('public.release_attachment_restore_hold(uuid,uuid,jsonb)') IS NOT NULL THEN
    RAISE EXCEPTION 'legacy three-argument release signature is exposed';
  END IF;
  IF has_function_privilege('anon','public.release_attachment_restore_hold(uuid,uuid,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'anon can execute release';
  END IF;
  IF NOT has_function_privilege('authenticated','public.release_attachment_restore_hold(uuid,uuid,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'authenticated cannot execute release';
  END IF;
  IF NOT has_function_privilege('service_role','public.release_attachment_restore_hold(uuid,uuid,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'service_role cannot execute release';
  END IF;
  IF has_table_privilege('service_role','public.attachment_restore_runs','UPDATE')
    OR has_table_privilege('authenticated','public.attachment_object_restore_holds','DELETE') THEN
    RAISE EXCEPTION 'release path exposes direct table writes';
  END IF;

  RAISE NOTICE 'attachment restore hold release behavior PASS';
END;
$test$;
ROLLBACK;
