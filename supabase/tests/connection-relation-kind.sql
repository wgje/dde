-- Synthetic-only. Run against a fresh Supabase sandbox after relation kind migration.
BEGIN;

DO $fixtures$
DECLARE
  owner_id uuid := '8da2103d-9a55-4dbc-bc67-ba3822a3f690';
  project_id uuid := 'ce55ac47-bafc-4ad9-8882-bcb2758bb6df';
  parent_id uuid := 'bf752d28-a891-4e3c-a416-21cce2708d21';
BEGIN
  INSERT INTO auth.users(id) VALUES (owner_id);
  INSERT INTO public.projects(id, owner_id, title) VALUES (project_id, owner_id, 'relation kind fixture');
  INSERT INTO public.tasks(id, project_id, title, content, stage, parent_id) VALUES
    (parent_id, project_id, 'parent', 'parent content', 1, NULL),
    ('e4ebdd13-debf-4ad7-9478-968fad73b4f1', project_id, 'child', 'child content', 2, parent_id),
    ('03d52b40-fee2-4c73-a0fd-6b5d02bbc22a', project_id, 'other task', 'other content', 1, NULL);
  PERFORM set_config('request.jwt.claim.sub', owner_id::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', owner_id, 'role', 'service_role')::text, true);
END;
$fixtures$;

SET LOCAL ROLE service_role;
SELECT public.set_connection_identity_rollout('8da2103d-9a55-4dbc-bc67-ba3822a3f690', 'dual', 'synthetic relation kind');
RESET ROLE;
SELECT set_config('request.jwt.claims', '{"sub":"8da2103d-9a55-4dbc-bc67-ba3822a3f690","role":"authenticated"}', true);
SELECT set_config('request.headers', '{"x-nanoflow-connection-identity":"2"}', true);
SET LOCAL ROLE authenticated;

DO $test$
DECLARE
  project_id uuid := 'ce55ac47-bafc-4ad9-8882-bcb2758bb6df';
  parent_id uuid := 'bf752d28-a891-4e3c-a416-21cce2708d21';
  child_id uuid := 'e4ebdd13-debf-4ad7-9478-968fad73b4f1';
  dependency_id uuid := '11559128-97bf-4d6d-a321-ecf421518d29';
  reference_id uuid := '976b0399-38c2-41f0-a53d-c12c7f337e28';
  legacy_id uuid := 'a6c1f225-d5bc-46bd-b96c-d09ff9eb707a';
  v_base jsonb;
  v_payload jsonb;
  v_result jsonb;
BEGIN
  INSERT INTO public.connections (id, project_id, source_id, target_id, title)
    VALUES (legacy_id, project_id, parent_id, '03d52b40-fee2-4c73-a0fd-6b5d02bbc22a', 'legacy original');
  IF NOT EXISTS (SELECT 1 FROM public.connections WHERE id = legacy_id AND relation_kind IS NULL) THEN
    RAISE EXCEPTION 'legacy value was inferred';
  END IF;

  SELECT jsonb_build_object('protocol_version', min_protocol_version, 'deployment_epoch', deployment_epoch,
    'client_git_sha', 'synthetic-relation-kind', 'client_origin', 'https://synthetic.invalid')
  INTO STRICT v_base FROM public.sync_protocol_state WHERE scope = 'global';
  v_payload := jsonb_build_object('id', dependency_id, 'project_id', project_id, 'source_id', parent_id,
    'target_id', child_id, 'title', 'dependency original', 'identity_version', 2, 'updated_at', now() + interval '2 seconds');

  v_result := public.sync_upsert_connection(v_base || jsonb_build_object(
    'operation_id', 'e5675129-eebb-4f43-b5cb-cf05416f51e7', 'connection', v_payload || '{"relation_kind":"dependency"}'));
  IF NOT EXISTS (SELECT 1 FROM public.connections WHERE id = dependency_id AND relation_kind = 'dependency') THEN
    RAISE EXCEPTION 'RPC failed to persist type: %', v_result;
  END IF;
  INSERT INTO public.connections (id, project_id, source_id, target_id, title, description, identity_version, relation_kind)
    VALUES (reference_id, project_id, parent_id, child_id, 'reference original', 'independent reference', 2, 'reference');

  UPDATE public.connections SET title = 'edited by older REST client' WHERE id = reference_id;
  UPDATE public.connections SET relation_kind = NULL WHERE id = reference_id;
  IF NOT EXISTS (SELECT 1 FROM public.connections WHERE id = reference_id AND relation_kind = 'reference'
      AND title = 'edited by older REST client' AND description = 'independent reference') THEN
    RAISE EXCEPTION 'REST omission did not retain the independent reference';
  END IF;

  PERFORM public.sync_upsert_connection(v_base || jsonb_build_object('operation_id', 'a14ad6dc-56b0-4a0d-945b-18c2a4d6fe36',
    'connection', v_payload || '{"title":"edited by older RPC client"}'));
  IF NOT EXISTS (SELECT 1 FROM public.connections WHERE id = dependency_id AND relation_kind = 'dependency'
      AND title = 'edited by older RPC client') THEN
    RAISE EXCEPTION 'RPC omission did not retain the known dependency';
  END IF;

  PERFORM public.sync_upsert_connection(v_base || jsonb_build_object('operation_id', '20b45bfa-1b1e-47f1-a61b-ffba7a00a1b1',
    'connection', v_payload || '{"relation_kind":null}'));
  IF NOT EXISTS (SELECT 1 FROM public.connections WHERE id = dependency_id AND relation_kind = 'dependency') THEN
    RAISE EXCEPTION 'JSON null erased a known dependency';
  END IF;

  BEGIN
    PERFORM public.sync_upsert_connection(v_base || jsonb_build_object('operation_id', '78a75b34-8c55-49b4-91eb-e255d73cafe6',
      'connection', v_payload || '{"relation_kind":""}'));
    RAISE EXCEPTION 'RPC accepted an empty relation kind';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    UPDATE public.connections SET relation_kind = 'parent-child' WHERE id = reference_id;
    RAISE EXCEPTION 'REST update accepted an invalid relation kind';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  PERFORM public.sync_upsert_connection(v_base || jsonb_build_object('operation_id', '4db59bbc-a63a-4760-8431-d7346f797bf7',
    'connection', v_payload || jsonb_build_object('updated_at', now() - interval '1 day', 'relation_kind', 'reference')));
  IF NOT EXISTS (SELECT 1 FROM public.connections WHERE id = dependency_id AND relation_kind = 'dependency') THEN
    RAISE EXCEPTION 'stale update changed relation kind';
  END IF;

  UPDATE public.connections SET deleted_at = now() WHERE id = dependency_id;
  IF NOT EXISTS (SELECT 1 FROM public.connections WHERE id = reference_id AND relation_kind = 'reference' AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'soft deleting the dependency changed the separate same-endpoint reference';
  END IF;
  RAISE NOTICE 'PASS: independent same-endpoint relations, legacy, REST/RPC omission, null, empty, stale and soft deletion';
END;
$test$;

RESET ROLE;
ROLLBACK;
