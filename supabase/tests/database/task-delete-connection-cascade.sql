-- Actual public task-delete path, including trigger side effects and exact replay.
-- Synthetic only; all original entity IDs and content remain inspectable.
BEGIN;
SET LOCAL statement_timeout='15s';
INSERT INTO auth.users(id) VALUES('90c00900-0000-4000-8000-000000000001');
SELECT set_config('request.jwt.claim.sub','90c00900-0000-4000-8000-000000000001',true);
SELECT set_config('request.jwt.claims','{"sub":"90c00900-0000-4000-8000-000000000001","role":"authenticated"}',true);
INSERT INTO public.projects(id,owner_id,title) VALUES('90c00900-0000-4000-8000-000000000100','90c00900-0000-4000-8000-000000000001','cascade synthetic');
INSERT INTO public.tasks(id,project_id,title,content) VALUES
 ('90c00900-0000-4000-8000-000000000201','90c00900-0000-4000-8000-000000000100','delete this task','original body A'),
 ('90c00900-0000-4000-8000-000000000202','90c00900-0000-4000-8000-000000000100','retained task','original body B'),
 ('90c00900-0000-4000-8000-000000000203','90c00900-0000-4000-8000-000000000100','other task','original body C');
INSERT INTO public.connections(id,project_id,source_id,target_id) VALUES
 ('90c00900-0000-4000-8000-000000000301','90c00900-0000-4000-8000-000000000100','90c00900-0000-4000-8000-000000000201','90c00900-0000-4000-8000-000000000202'),
 ('90c00900-0000-4000-8000-000000000302','90c00900-0000-4000-8000-000000000100','90c00900-0000-4000-8000-000000000203','90c00900-0000-4000-8000-000000000201'),
 ('90c00900-0000-4000-8000-000000000303','90c00900-0000-4000-8000-000000000100','90c00900-0000-4000-8000-000000000202','90c00900-0000-4000-8000-000000000203');
DO $cascade_contract$
DECLARE payload jsonb; result jsonb; repeated jsonb; baseline timestamptz; deleted timestamptz; before_rows jsonb; after_rows jsonb;
BEGIN
 SELECT updated_at INTO baseline FROM public.tasks WHERE id='90c00900-0000-4000-8000-000000000201';
 SELECT jsonb_agg(to_jsonb(c) ORDER BY id) INTO before_rows FROM public.connections c WHERE project_id='90c00900-0000-4000-8000-000000000100';
 SELECT jsonb_build_object('protocol_version',min_protocol_version,'deployment_epoch',deployment_epoch) INTO payload FROM public.sync_protocol_state WHERE scope='global';
 payload:=payload||jsonb_build_object('operation_id','90c00900-0000-4000-8000-000000000401','project_id','90c00900-0000-4000-8000-000000000100','task_ids',jsonb_build_array('90c00900-0000-4000-8000-000000000201'),'delete_mode','soft','base_updated_at_map',jsonb_build_object('90c00900-0000-4000-8000-000000000201',baseline));
 result:=public.sync_delete_tasks(payload);
 IF result->>'status' IS DISTINCT FROM 'applied' THEN RAISE EXCEPTION 'public soft-delete did not apply: %',result; END IF;
 SELECT deleted_at INTO deleted FROM public.tasks WHERE id='90c00900-0000-4000-8000-000000000201';
 IF deleted IS NULL OR (SELECT count(*) FROM public.connections WHERE id IN('90c00900-0000-4000-8000-000000000301','90c00900-0000-4000-8000-000000000302') AND deleted_at=deleted)<>2
 THEN RAISE EXCEPTION 'TASK_SOFT_DELETE_CONNECTION_CASCADE_MISSING'; END IF;
 IF (SELECT deleted_at IS NOT NULL FROM public.connections WHERE id='90c00900-0000-4000-8000-000000000303') THEN RAISE EXCEPTION 'unrelated connection changed'; END IF;
 IF (SELECT count(*) FROM public.tasks WHERE project_id='90c00900-0000-4000-8000-000000000100' AND content IN('original body A','original body B','original body C'))<>3 THEN RAISE EXCEPTION 'cascade lost original content/IDs'; END IF;
 SELECT jsonb_agg(to_jsonb(c) ORDER BY id) INTO after_rows FROM public.connections c WHERE project_id='90c00900-0000-4000-8000-000000000100';
 repeated:=public.sync_delete_tasks(payload);
 IF repeated IS DISTINCT FROM result OR (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM public.connections c WHERE project_id='90c00900-0000-4000-8000-000000000100') IS DISTINCT FROM after_rows THEN RAISE EXCEPTION 'same operation replay altered cascade result'; END IF;
 IF before_rows IS NULL OR after_rows IS NULL THEN RAISE EXCEPTION 'cascade export evidence unavailable'; END IF;
 RAISE NOTICE 'PASS public task soft-delete cascade: source+target, unrelated row preserved, exact replay, retained content and IDs';
END;
$cascade_contract$;
ROLLBACK;
