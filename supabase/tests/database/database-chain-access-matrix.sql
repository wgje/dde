-- SYNTHETIC SANDBOX ONLY. Never run on production: creates auth.users fixtures.
-- Apply reviewed forward migrations first. All synthetic data rolls back.
-- Tests use real public RPC/RLS/triggers/receipts; no replaced public functions.
-- Source baseline: catalog-normalized-before.json captured 2026-12-01.
BEGIN;
SET LOCAL statement_timeout='60s';
SET LOCAL lock_timeout='3s';
SET LOCAL TIME ZONE 'UTC';
CREATE TEMP TABLE chain_access_receipts(surface text,case_name text,actor text,verdict text,detail text);
CREATE TEMP TABLE chain_read_cases(name text PRIMARY KEY,query text,owner_expected boolean,foreign_expected boolean,service_allowed boolean,anon_allowed boolean);
CREATE TEMP TABLE chain_write_cases(name text PRIMARY KEY,payload jsonb,verify_query text,service_allowed boolean,project_bound boolean);
CREATE TEMP TABLE chain_table_cases(name text PRIMARY KEY,seeded_predicate text,authenticated_select boolean,anon_select boolean,global_read boolean);
CREATE FUNCTION pg_temp.chain_assert(ok boolean,label text) RETURNS void LANGUAGE plpgsql AS $a$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'CHAIN_ACCESS_ASSERT: %',label; END IF; END; $a$;
CREATE FUNCTION pg_temp.chain_claims(subject uuid,claim_role text) RETURNS void LANGUAGE plpgsql AS $c$
BEGIN
 PERFORM set_config('request.jwt.claim.sub',coalesce(subject::text,''),true);
 PERFORM set_config('request.jwt.claim.role',claim_role,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',subject,'role',claim_role)::text,true);
END; $c$;
CREATE FUNCTION pg_temp.chain_domain_preimage() RETURNS jsonb LANGUAGE sql AS $s$
 SELECT jsonb_build_object(
  'projects',(SELECT jsonb_agg(to_jsonb(row_projects.*) ORDER BY id) FROM public.projects row_projects WHERE id::text LIKE '90c00400-%'),
  'tasks',(SELECT jsonb_agg(to_jsonb(row_tasks.*) ORDER BY id) FROM public.tasks row_tasks WHERE id::text LIKE '90c00400-%'),
  'connections',(SELECT jsonb_agg(to_jsonb(row_connections.*) ORDER BY id) FROM public.connections row_connections WHERE id::text LIKE '90c00400-%'),
  'blackbox',(SELECT jsonb_agg(to_jsonb(row_black_box_entries.*) ORDER BY id) FROM public.black_box_entries row_black_box_entries WHERE id::text LIKE '90c00400-%'),
  'focus',(SELECT jsonb_agg(to_jsonb(row_focus_sessions.*) ORDER BY id) FROM public.focus_sessions row_focus_sessions WHERE id::text LIKE '90c00400-%'),
  'routine',(SELECT jsonb_agg(to_jsonb(row_routine_tasks.*) ORDER BY id) FROM public.routine_tasks row_routine_tasks WHERE id::text LIKE '90c00400-%'),
  'completion',(SELECT jsonb_agg(to_jsonb(row_routine_completions.*) ORDER BY id) FROM public.routine_completions row_routine_completions WHERE id::text LIKE '90c00400-%'),
  'preferences',(SELECT jsonb_agg(to_jsonb(row_user_preferences.*) ORDER BY user_id) FROM public.user_preferences row_user_preferences WHERE user_id::text LIKE '90c00400-%'));
$s$;
INSERT INTO auth.users(id) VALUES('90c00400-0000-4000-8000-000000000001'),('90c00400-0000-4000-8000-000000000002');
SELECT pg_temp.chain_claims('90c00400-0000-4000-8000-000000000001','authenticated');
INSERT INTO public.projects(id,owner_id,title,updated_at,deleted_at) VALUES
 ('90c00400-0000-4000-8000-000000000100','90c00400-0000-4000-8000-000000000001','owner project','2026-11-01',NULL),
 ('90c00400-0000-4000-8000-000000000101','90c00400-0000-4000-8000-000000000002','foreign project','2026-11-01',NULL),
 ('90c00400-0000-4000-8000-000000000102','90c00400-0000-4000-8000-000000000001','deleted project','2026-11-01','2026-11-02');
INSERT INTO public.tasks(id,project_id,title,content,status,updated_at) VALUES
 ('90c00400-0000-4000-8000-000000000201','90c00400-0000-4000-8000-000000000100','source','owner source exact body','active','2026-11-01'),
 ('90c00400-0000-4000-8000-000000000202','90c00400-0000-4000-8000-000000000100','target','owner target exact body','active','2026-11-01'),
 ('90c00400-0000-4000-8000-000000000203','90c00400-0000-4000-8000-000000000101','foreign','foreign body must survive','active','2026-11-01'),
 ('90c00400-0000-4000-8000-000000000204','90c00400-0000-4000-8000-000000000102','deleted source','deleted project body must survive','active','2026-11-01'),
 ('90c00400-0000-4000-8000-000000000205','90c00400-0000-4000-8000-000000000102','deleted target','deleted target body','active','2026-11-01');
INSERT INTO public.connections(id,project_id,source_id,target_id,title,updated_at) VALUES
 ('90c00400-0000-4000-8000-000000000301','90c00400-0000-4000-8000-000000000100','90c00400-0000-4000-8000-000000000201','90c00400-0000-4000-8000-000000000202','owner connection','2026-11-01'),
 ('90c00400-0000-4000-8000-000000000302','90c00400-0000-4000-8000-000000000102','90c00400-0000-4000-8000-000000000204','90c00400-0000-4000-8000-000000000205','deleted connection','2026-11-01');
INSERT INTO public.black_box_entries(id,user_id,project_id,content,updated_at) VALUES
 ('90c00400-0000-4000-8000-000000000401','90c00400-0000-4000-8000-000000000001','90c00400-0000-4000-8000-000000000100','owner blackbox','2026-11-01'),
 ('90c00400-0000-4000-8000-000000000402','90c00400-0000-4000-8000-000000000002','90c00400-0000-4000-8000-000000000101','foreign blackbox','2026-11-01'),
 ('90c00400-0000-4000-8000-000000000403','90c00400-0000-4000-8000-000000000001','90c00400-0000-4000-8000-000000000102','deleted blackbox','2026-11-01');
INSERT INTO public.focus_sessions(id,user_id,started_at,session_state,updated_at) VALUES
 ('90c00400-0000-4000-8000-000000000501','90c00400-0000-4000-8000-000000000001','2026-11-01','{"savedAt":"2026-11-01T00:00:00Z"}','2026-11-01'),
 ('90c00400-0000-4000-8000-000000000502','90c00400-0000-4000-8000-000000000002','2026-11-01','{"savedAt":"2026-11-01T00:00:00Z"}','2026-11-01');
INSERT INTO public.routine_tasks(id,user_id,title,updated_at) VALUES
 ('90c00400-0000-4000-8000-000000000601','90c00400-0000-4000-8000-000000000001','owner routine','2026-11-01'),
 ('90c00400-0000-4000-8000-000000000602','90c00400-0000-4000-8000-000000000002','foreign routine','2026-11-01');
INSERT INTO public.routine_completions(id,routine_id,user_id,date_key,count) VALUES
 ('90c00400-0000-4000-8000-000000000701','90c00400-0000-4000-8000-000000000601','90c00400-0000-4000-8000-000000000001','2026-12-01',1),
 ('90c00400-0000-4000-8000-000000000702','90c00400-0000-4000-8000-000000000602','90c00400-0000-4000-8000-000000000002','2026-12-01',1);
INSERT INTO public.user_preferences(id,user_id,theme,updated_at) VALUES
 ('90c00400-0000-4000-8000-000000000001','90c00400-0000-4000-8000-000000000001','default','2026-11-01'),
 ('90c00400-0000-4000-8000-000000000002','90c00400-0000-4000-8000-000000000002','default','2026-11-01');
INSERT INTO public.transcription_usage(id,user_id,date) VALUES
 ('90c00400-0000-4000-8000-000000000801','90c00400-0000-4000-8000-000000000001','2026-12-01'),
 ('90c00400-0000-4000-8000-000000000802','90c00400-0000-4000-8000-000000000002','2026-12-01');
-- Actual SELECT/INSERT policies require user_id=auth.uid(); diagnostics are private.
INSERT INTO public.circuit_breaker_logs(id,user_id,operation,blocked,reason,details) VALUES
 ('90c00400-0000-4000-8000-000000001001','90c00400-0000-4000-8000-000000000001','synthetic-access-matrix',false,'owner fixture','{"fixture":"database-chain-access-matrix"}'),
 ('90c00400-0000-4000-8000-000000001002','90c00400-0000-4000-8000-000000000002','synthetic-access-matrix',false,'foreign fixture','{"fixture":"database-chain-access-matrix"}');
INSERT INTO public.external_source_links(id,user_id,task_id,target_id,uri) VALUES
 ('90c00400-0000-4000-8000-000000000901','90c00400-0000-4000-8000-000000000001','90c00400-0000-4000-8000-000000000201','20261201000000-owner01','siyuan://blocks/20261201000000-owner01?focus=1'),
 ('90c00400-0000-4000-8000-000000000902','90c00400-0000-4000-8000-000000000002','90c00400-0000-4000-8000-000000000203','20261201000000-other01','siyuan://blocks/20261201000000-other01?focus=1');
INSERT INTO public.task_tombstones(task_id,project_id,deleted_by) VALUES
 ('90c00400-0000-4000-8000-000000000211','90c00400-0000-4000-8000-000000000100','90c00400-0000-4000-8000-000000000001'),
 ('90c00400-0000-4000-8000-000000000212','90c00400-0000-4000-8000-000000000101','90c00400-0000-4000-8000-000000000002');
INSERT INTO public.connection_tombstones(connection_id,project_id,source_id,target_id,deleted_by) VALUES
 ('90c00400-0000-4000-8000-000000000311','90c00400-0000-4000-8000-000000000100','90c00400-0000-4000-8000-000000000202','90c00400-0000-4000-8000-000000000201','90c00400-0000-4000-8000-000000000001'),
 ('90c00400-0000-4000-8000-000000000312','90c00400-0000-4000-8000-000000000101','90c00400-0000-4000-8000-000000000203','90c00400-0000-4000-8000-000000000203','90c00400-0000-4000-8000-000000000002');
UPDATE public.tasks SET title='source audit seed' WHERE id='90c00400-0000-4000-8000-000000000201';
UPDATE public.sync_protocol_state SET capabilities='["command-envelope-v1","field-lww-v1","domain-apply-v1"]'::jsonb WHERE scope='global';
CREATE FUNCTION pg_temp.chain_command(op uuid) RETURNS jsonb LANGUAGE sql AS $cmd$
 SELECT jsonb_build_object('schemaVersion',1,'operationId',op,'ownerUserId','90c00400-0000-4000-8000-000000000001',
 'installationId','chain-access-install','deviceId','chain-access-device','logicalClock',jsonb_build_object('physicalMs',1796083200000,'logical',1),
 'entityType','routine_completion','entityId','90c00400-0000-4000-8000-000000000701','command','routine_completion.create',
 'intent',jsonb_build_object('kind','increment'),'normalizedResultPatch',jsonb_build_object('routine_completion',jsonb_build_object(
 'id','90c00400-0000-4000-8000-000000000701','user_id','90c00400-0000-4000-8000-000000000001',
 'routine_id','90c00400-0000-4000-8000-000000000601','date_key','2026-12-01',
 'routine_task_id','90c00400-0000-4000-8000-000000000601','date','2026-12-01','increment',1)));
$cmd$;
DO $seed_cmd$ DECLARE r jsonb; s jsonb; BEGIN
 r:=public.sync_apply_offline_command(pg_temp.chain_command('90c00400-0000-4000-8500-000000000001'));
 s:=public.sync_get_offline_command_status('{"operationId":"90c00400-0000-4000-8500-000000000001"}');
 PERFORM pg_temp.chain_assert(r->>'status' IN ('accepted-shadow','applied','idempotent-replay'),'real command fixture accepted');
 IF s->>'appliedToDomainTables' IS DISTINCT FROM 'true' THEN
  RAISE EXCEPTION 'real command fixture domain ACK failed: ingestion=% status=%',r,s;
 END IF;
END; $seed_cmd$;

-- 20 named active/compatibility read functions plus 4 deleted-project cases.
INSERT INTO chain_read_cases VALUES('current_user_id','SELECT public.current_user_id()=''90c00400-0000-4000-8000-000000000001''::uuid',true,false,true,false);
INSERT INTO chain_read_cases VALUES('user_accessible_project_ids','SELECT EXISTS(SELECT 1 FROM public.user_accessible_project_ids() r WHERE r=''90c00400-0000-4000-8000-000000000100''::uuid)',true,false,true,false);
INSERT INTO chain_read_cases VALUES('user_is_project_owner','SELECT public.user_is_project_owner(''90c00400-0000-4000-8000-000000000100'')',true,false,true,false);
INSERT INTO chain_read_cases VALUES('user_has_project_access','SELECT public.user_has_project_access(''90c00400-0000-4000-8000-000000000100'')',true,false,true,false);
INSERT INTO chain_read_cases VALUES('get_accessible_project_probe','SELECT accessible FROM public.get_accessible_project_probe(''90c00400-0000-4000-8000-000000000100'')',true,false,true,false);
INSERT INTO chain_read_cases VALUES('get_resume_recovery_probe','SELECT active_accessible FROM public.get_resume_recovery_probe(''90c00400-0000-4000-8000-000000000100'')',true,false,true,false);
INSERT INTO chain_read_cases VALUES('get_project_sync_watermark','SELECT public.get_project_sync_watermark(''90c00400-0000-4000-8000-000000000100'') IS NOT NULL',true,false,true,false);
INSERT INTO chain_read_cases VALUES('get_user_projects_watermark','SELECT public.get_user_projects_watermark() IS NOT NULL',true,true,true,false);
INSERT INTO chain_read_cases VALUES('get_black_box_sync_watermark','SELECT public.get_black_box_sync_watermark() IS NOT NULL',true,true,true,false);
INSERT INTO chain_read_cases VALUES('get_projects_list','SELECT public.get_projects_list(50,0)::text LIKE ''%90c00400-0000-4000-8000-000000000100%''',true,false,true,false);
INSERT INTO chain_read_cases VALUES('get_user_projects_meta','SELECT public.get_user_projects_meta(''1970-01-01'')::text LIKE ''%90c00400-0000-4000-8000-000000000100%''',true,false,true,true);
INSERT INTO chain_read_cases VALUES('get_all_projects_data','SELECT public.get_all_projects_data(''1970-01-01'')::text LIKE ''%90c00400-0000-4000-8000-000000000100%''',true,false,true,false);
INSERT INTO chain_read_cases VALUES('get_dashboard_stats','SELECT (public.get_dashboard_stats()::jsonb->>''pending'')::int=2',true,false,true,false);
INSERT INTO chain_read_cases VALUES('get_server_time','SELECT isfinite(public.get_server_time())',true,true,true,true);
INSERT INTO chain_read_cases VALUES('list_project_heads_page','SELECT EXISTS(SELECT 1 FROM public.list_project_heads_page(''1970-01-01'',now()+interval ''1 day'',NULL,NULL,100) r WHERE r.project_id=''90c00400-0000-4000-8000-000000000100'')',true,false,false,false);
INSERT INTO chain_read_cases VALUES('batch_get_tombstones','SELECT public.batch_get_tombstones(ARRAY[''90c00400-0000-4000-8000-000000000100''::uuid,''90c00400-0000-4000-8000-000000000101''::uuid])::text LIKE ''%90c00400-0000-4000-8000-000000000211%''',true,false,true,false);
INSERT INTO chain_read_cases VALUES('sync_check_protocol','SELECT public.sync_check_protocol() ?& ARRAY[''minProtocolVersion'',''deploymentEpoch'',''capabilities'']',true,true,true,false);
INSERT INTO chain_read_cases VALUES('sync_pull_offline_commands','SELECT EXISTS(SELECT 1 FROM public.sync_pull_offline_commands() r WHERE r.operation_id=''90c00400-0000-4000-8500-000000000001'')',true,false,true,false);
INSERT INTO chain_read_cases VALUES('sync_pull_offline_projections','SELECT EXISTS(SELECT 1 FROM public.sync_pull_offline_projections() r WHERE r.entity_id=''90c00400-0000-4000-8000-000000000701'')',true,false,true,false);
INSERT INTO chain_read_cases VALUES('sync_get_offline_command_status','SELECT coalesce(public.sync_get_offline_command_status(''{"operationId":"90c00400-0000-4000-8500-000000000001"}''::jsonb)->>''appliedToDomainTables''=''true'',false)',true,false,true,false);
INSERT INTO chain_read_cases VALUES('deleted_project_owner_helper','SELECT public.user_is_project_owner(''90c00400-0000-4000-8000-000000000102'')',false,false,true,false);
INSERT INTO chain_read_cases VALUES('deleted_project_probe','SELECT accessible FROM public.get_accessible_project_probe(''90c00400-0000-4000-8000-000000000102'')',false,false,true,false);
INSERT INTO chain_read_cases VALUES('deleted_project_watermark','SELECT public.get_project_sync_watermark(''90c00400-0000-4000-8000-000000000102'') IS NOT NULL',false,false,true,false);
INSERT INTO chain_read_cases VALUES('deleted_project_resume_probe','SELECT active_accessible FROM public.get_resume_recovery_probe(''90c00400-0000-4000-8000-000000000102'')',false,false,true,false);

-- Source-retired compatibility endpoints are tested for denial, not business data.
-- Their local retirement migrations are separate from stale production grants.
ALTER TABLE chain_read_cases ADD COLUMN retired boolean NOT NULL DEFAULT false;
UPDATE chain_read_cases SET retired=true WHERE name IN
 ('get_all_projects_data','get_dashboard_stats','get_projects_list','get_user_projects_meta');
-- These INVOKER pulls explicitly filter auth.uid(). Their historical source
-- revokes PUBLIC/anon and grants authenticated, but does not revoke an existing
-- service grant. Either service denial or a correctly scoped result is valid.
ALTER TABLE chain_read_cases ADD COLUMN service_optional boolean NOT NULL DEFAULT false;
UPDATE chain_read_cases SET service_allowed=false,service_optional=true WHERE name IN
 ('sync_pull_offline_commands','sync_pull_offline_projections');
DO $reads$
DECLARE r record; actor text; role_name text; subject uuid; actual boolean; expected boolean; verdict text; detail text; err text;
BEGIN
 FOR r IN SELECT * FROM chain_read_cases ORDER BY name LOOP
  FOREACH actor IN ARRAY ARRAY['owner','foreign','anon','service-owner'] LOOP
   role_name:=CASE WHEN actor='anon' THEN 'anon' WHEN actor='service-owner' THEN 'service_role' ELSE 'authenticated' END;
   subject:=CASE WHEN actor='anon' THEN NULL WHEN actor='foreign' THEN '90c00400-0000-4000-8000-000000000002'::uuid ELSE '90c00400-0000-4000-8000-000000000001'::uuid END;
   expected:=CASE WHEN actor='foreign' THEN r.foreign_expected ELSE r.owner_expected END;
   BEGIN
    EXECUTE format('SET LOCAL ROLE %I',role_name);PERFORM pg_temp.chain_claims(subject,role_name);
    EXECUTE r.query INTO actual;RESET ROLE;
    IF r.retired OR (actor='anon' AND NOT r.anon_allowed) OR (actor='service-owner' AND NOT (r.service_allowed OR r.service_optional)) THEN verdict:='FAIL';detail:='unexpected EXECUTE success';
    ELSE verdict:=CASE WHEN actual IS NOT DISTINCT FROM expected THEN 'PASS' ELSE 'FAIL' END;detail:=format('result=%s expected=%s',actual,expected);END IF;
   EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS err=RETURNED_SQLSTATE,detail=MESSAGE_TEXT;RESET ROLE;
    verdict:=CASE WHEN err='42501' AND (r.retired OR (actor='anon' AND NOT r.anon_allowed) OR (actor='service-owner' AND NOT r.service_allowed)) THEN 'PASS'
     WHEN actor='anon' AND err='P0001' AND detail IN ('Authentication required','Not authenticated') THEN 'PASS' ELSE 'FAIL' END;detail:=err||': '||detail;
   END;
   INSERT INTO chain_access_receipts VALUES('read-rpc',r.name,actor,verdict,detail);
  END LOOP;
 END LOOP;
END; $reads$;
-- An allowed service EXECUTE must not turn BYPASSRLS into an owner-predicate
-- bypass: query the owner's actual fixture using a foreign subject and no sub.
DO $service_optional_pull_scope$
DECLARE r record;actor text;subject uuid;actual boolean;verdict text;detail text;err text;
BEGIN
 FOR r IN SELECT * FROM chain_read_cases WHERE service_optional ORDER BY name LOOP
  FOREACH actor IN ARRAY ARRAY['service-foreign','service-no-sub'] LOOP
   subject:=CASE WHEN actor='service-foreign' THEN '90c00400-0000-4000-8000-000000000002'::uuid ELSE NULL END;
   BEGIN
    SET LOCAL ROLE service_role;
    PERFORM pg_temp.chain_claims(subject,'service_role');
    EXECUTE r.query INTO actual;RESET ROLE;
    verdict:=CASE WHEN actual IS FALSE THEN 'PASS' ELSE 'FAIL' END;
    detail:=format('optional service EXECUTE returned owner-target visibility=%s expected=false',actual);
   EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS err=RETURNED_SQLSTATE,detail=MESSAGE_TEXT;RESET ROLE;
    verdict:=CASE WHEN err='42501' THEN 'PASS' ELSE 'FAIL' END;
    detail:='optional service EXECUTE denied / '||err||': '||detail;
   END;
   INSERT INTO chain_access_receipts VALUES('read-rpc',r.name,actor,verdict,detail);
  END LOOP;
 END LOOP;
END; $service_optional_pull_scope$;
SELECT pg_temp.chain_claims('90c00400-0000-4000-8000-000000000001','authenticated');
DO $write_cases$
DECLARE common jsonb;t jsonb;p jsonb;c jsonb;b jsonb;prefs timestamptz;
BEGIN
 SELECT jsonb_build_object('protocol_version',coalesce(min_protocol_version,1),'deployment_epoch',coalesce(deployment_epoch,0),'client_origin','database-chain-access-matrix') INTO common FROM public.sync_protocol_state WHERE scope='global';
 SELECT to_jsonb(row_tasks.*)||'{"title":"changed task","content":"changed task body","write_intent":"task_full_upsert"}'::jsonb INTO t FROM public.tasks row_tasks WHERE id='90c00400-0000-4000-8000-000000000201';
 SELECT to_jsonb(row_projects.*)||'{"title":"changed project"}'::jsonb INTO p FROM public.projects row_projects WHERE id='90c00400-0000-4000-8000-000000000100';
 SELECT to_jsonb(row_connections.*)||'{"title":"changed connection"}'::jsonb INTO c FROM public.connections row_connections WHERE id='90c00400-0000-4000-8000-000000000301';
 SELECT to_jsonb(row_black_box_entries.*)||'{"content":"changed blackbox"}'::jsonb INTO b FROM public.black_box_entries row_black_box_entries WHERE id='90c00400-0000-4000-8000-000000000401';
 SELECT updated_at INTO prefs FROM public.user_preferences WHERE user_id='90c00400-0000-4000-8000-000000000001';
 INSERT INTO chain_write_cases VALUES
 ('sync_upsert_task',common||jsonb_build_object('task',t),$q$SELECT content='changed task body' FROM public.tasks WHERE id='90c00400-0000-4000-8000-000000000201'$q$,false,true),
 ('sync_upsert_project',common||jsonb_build_object('project',p),$q$SELECT title='changed project' FROM public.projects WHERE id='90c00400-0000-4000-8000-000000000100'$q$,true,true),
 ('sync_upsert_connection',common||jsonb_build_object('connection',c),$q$SELECT title='changed connection' FROM public.connections WHERE id='90c00400-0000-4000-8000-000000000301'$q$,true,true),
 ('sync_upsert_blackbox_entry',common||jsonb_build_object('entry',b),$q$SELECT content='changed blackbox' FROM public.black_box_entries WHERE id='90c00400-0000-4000-8000-000000000401'$q$,true,false),
 ('sync_upsert_focus_session',common||jsonb_build_object('focus_session',jsonb_build_object('id','90c00400-0000-4000-8000-000000000501','user_id','90c00400-0000-4000-8000-000000000001','started_at','2026-11-01T00:00:00Z','updated_at','2026-12-01T00:00:00Z','session_state',jsonb_build_object('savedAt','2026-12-01T00:00:00Z','matrix',true))),$q$SELECT session_state->>'matrix'='true' FROM public.focus_sessions WHERE id='90c00400-0000-4000-8000-000000000501'$q$,true,false),
 ('sync_upsert_routine_task',common||jsonb_build_object('user_id','90c00400-0000-4000-8000-000000000001','routine_task',jsonb_build_object('id','90c00400-0000-4000-8000-000000000601','title','changed routine','max_times_per_day',2,'is_enabled',true,'updated_at','2026-12-01T00:00:00Z')),$q$SELECT title='changed routine' FROM public.routine_tasks WHERE id='90c00400-0000-4000-8000-000000000601'$q$,true,false),
 ('sync_upsert_user_preferences',common||jsonb_build_object('user_id','90c00400-0000-4000-8000-000000000001','base_updated_at',prefs,'preferences',jsonb_build_object('color_mode','dark')),$q$SELECT color_mode='dark' FROM public.user_preferences WHERE user_id='90c00400-0000-4000-8000-000000000001'$q$,true,false),
 ('sync_increment_routine_completion',common||jsonb_build_object('user_id','90c00400-0000-4000-8000-000000000001','routine_completion',jsonb_build_object('id','90c00400-0000-4000-8000-000000000701','routine_id','90c00400-0000-4000-8000-000000000601','date_key','2026-12-01')),$q$SELECT count>=2 FROM public.routine_completions WHERE id='90c00400-0000-4000-8000-000000000701'$q$,false,false),
 ('sync_delete_project',common||jsonb_build_object('project_id','90c00400-0000-4000-8000-000000000100','base_updated_at',p->'updated_at'),$q$SELECT deleted_at IS NOT NULL FROM public.projects WHERE id='90c00400-0000-4000-8000-000000000100'$q$,true,true),
 ('sync_delete_tasks',common||jsonb_build_object('project_id','90c00400-0000-4000-8000-000000000100','task_ids',jsonb_build_array('90c00400-0000-4000-8000-000000000201'),'delete_mode','soft','base_updated_at_map',jsonb_build_object('90c00400-0000-4000-8000-000000000201',t->'updated_at')),$q$SELECT deleted_at IS NOT NULL AND content='owner source exact body' FROM public.tasks WHERE id='90c00400-0000-4000-8000-000000000201'$q$,true,true),
 ('sync_apply_offline_command',pg_temp.chain_command('90c00400-0000-4000-8600-000000000000'),$q$SELECT public.sync_get_offline_command_status(jsonb_build_object('operationId',current_setting('test.chain_operation_id')))->>'appliedToDomainTables'='true'$q$,true,false);
END; $write_cases$;

DO $writes$
DECLARE r record;actor text;role_name text;subject uuid;counter integer:=0;op uuid;payload jsonb;result jsonb;replay jsonb;
 before_state jsonb;after_state jsonb;actual boolean;verdict text;detail text;err text;receipt jsonb;before_replay jsonb;
BEGIN
 FOR r IN SELECT * FROM chain_write_cases ORDER BY name LOOP
  FOREACH actor IN ARRAY ARRAY['owner','foreign','anon','service-owner','service-no-sub','deleted-project'] LOOP
   IF actor='deleted-project' AND NOT r.project_bound THEN
    INSERT INTO chain_access_receipts VALUES('write-rpc',r.name,actor,'NOT_APPLICABLE','user-state entity has no project binding');CONTINUE;
   END IF;
   counter:=counter+1;op:=('90c00400-0000-4000-8600-'||lpad(counter::text,12,'0'))::uuid;
   role_name:=CASE WHEN actor='anon' THEN 'anon' WHEN actor LIKE 'service-%' THEN 'service_role' ELSE 'authenticated' END;
   subject:=CASE WHEN actor IN ('anon','service-no-sub') THEN NULL WHEN actor='foreign' THEN '90c00400-0000-4000-8000-000000000002'::uuid ELSE '90c00400-0000-4000-8000-000000000001'::uuid END;
   payload:=r.payload||jsonb_build_object('operation_id',op);
   IF r.name='sync_apply_offline_command' THEN payload:=jsonb_set(payload,'{operationId}',to_jsonb(op));END IF;
   IF actor='deleted-project' THEN
    payload:=replace(replace(replace(replace(replace(payload::text,
     '90c00400-0000-4000-8000-000000000100','90c00400-0000-4000-8000-000000000102'),
     '90c00400-0000-4000-8000-000000000201','90c00400-0000-4000-8000-000000000204'),
     '90c00400-0000-4000-8000-000000000202','90c00400-0000-4000-8000-000000000205'),
     '90c00400-0000-4000-8000-000000000301','90c00400-0000-4000-8000-000000000302'),
     '90c00400-0000-4000-8000-000000000401','90c00400-0000-4000-8000-000000000403')::jsonb;
   END IF;
   before_state:=pg_temp.chain_domain_preimage();verdict:='FAIL';detail:='unreached';result:=NULL;
   BEGIN
    EXECUTE format('SET LOCAL ROLE %I',role_name);PERFORM pg_temp.chain_claims(subject,role_name);
    PERFORM set_config('test.chain_operation_id',op::text,true);
    EXECUTE format('SELECT public.%I($1)',r.name) INTO result USING payload;RESET ROLE;
    after_state:=pg_temp.chain_domain_preimage();
    IF actor='anon' OR (actor LIKE 'service-%' AND NOT r.service_allowed) THEN detail:='unexpected EXECUTE success';
    ELSIF actor IN ('foreign','service-no-sub') THEN
     actual:=result->>'status'='unauthorized' AND after_state IS NOT DISTINCT FROM before_state;
     verdict:=CASE WHEN actual THEN 'PASS' ELSE 'FAIL' END;detail:='status='||coalesce(result->>'status','NULL')||'; exact domain preimage preserved='||(after_state IS NOT DISTINCT FROM before_state)::text;
    ELSIF actor='deleted-project' THEN
     actual:=after_state IS NOT DISTINCT FROM before_state;verdict:=CASE WHEN actual THEN 'PASS' ELSE 'FAIL' END;detail:='deleted project unchanged='||actual::text||'; result='||coalesce(result::text,'NULL');
    ELSE
     EXECUTE r.verify_query INTO actual;
     verdict:=CASE WHEN actual IS TRUE AND result->>'status' IN ('applied','accepted-shadow','idempotent-replay') THEN 'PASS' ELSE 'FAIL' END;
     detail:='real domain effect='||coalesce(actual::text,'NULL')||'; result='||coalesce(result::text,'NULL');
     IF r.name<>'sync_apply_offline_command' THEN
      SELECT to_jsonb(l) INTO receipt FROM public.sync_operation_log l WHERE operation_id=op;
      IF receipt IS NULL OR receipt->>'user_id' IS DISTINCT FROM subject::text THEN verdict:='FAIL';detail:=detail||'; owner receipt missing';END IF;
     END IF;
     before_replay:=pg_temp.chain_domain_preimage();
     EXECUTE format('SET LOCAL ROLE %I',role_name);PERFORM pg_temp.chain_claims(subject,role_name);
     EXECUTE format('SELECT public.%I($1)',r.name) INTO replay USING payload;RESET ROLE;
     IF pg_temp.chain_domain_preimage() IS DISTINCT FROM before_replay THEN verdict:='FAIL';detail:=detail||'; replay applied twice';END IF;
     IF r.name<>'sync_apply_offline_command' AND replay IS DISTINCT FROM result THEN verdict:='FAIL';detail:=detail||'; replay receipt changed';END IF;
    END IF;
    -- Rolling back this subtransaction restores original IDs/content/audit/queue.
    RAISE EXCEPTION USING ERRCODE='ZX001',MESSAGE='synthetic scenario rollback';
   EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL;
   WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS err=RETURNED_SQLSTATE,detail=MESSAGE_TEXT;RESET ROLE;
    verdict:=CASE WHEN err='42501' AND (actor='anon' OR (actor LIKE 'service-%' AND NOT r.service_allowed)) THEN 'PASS' ELSE 'FAIL' END;detail:=err||': '||detail;
   END;
   PERFORM pg_temp.chain_assert(pg_temp.chain_domain_preimage() IS NOT DISTINCT FROM before_state,'scenario rollback preserves original-ID exportable domain state');
   INSERT INTO chain_access_receipts VALUES('write-rpc',r.name,actor,verdict,detail);
  END LOOP;
 END LOOP;
END; $writes$;
INSERT INTO chain_table_cases VALUES('app_config',NULL,true,true,true);
INSERT INTO chain_table_cases VALUES('attachment_cleanup_jobs',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('attachment_object_retirements',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('attachment_scans',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('black_box_entries','id=''90c00400-0000-4000-8000-000000000401''',true,false,false);
INSERT INTO chain_table_cases VALUES('circuit_breaker_logs','id=''90c00400-0000-4000-8000-000000001001''',true,false,false);
INSERT INTO chain_table_cases VALUES('cleanup_logs',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('connection_tombstones','connection_id=''90c00400-0000-4000-8000-000000000311''',true,false,false);
INSERT INTO chain_table_cases VALUES('connections','id=''90c00400-0000-4000-8000-000000000301''',true,false,false);
INSERT INTO chain_table_cases VALUES('data_safety_flag_audit',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('data_safety_flags',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('external_source_links','id=''90c00400-0000-4000-8000-000000000901''',true,false,false);
INSERT INTO chain_table_cases VALUES('focus_sessions','id=''90c00400-0000-4000-8000-000000000501''',true,false,false);
INSERT INTO chain_table_cases VALUES('projects','id=''90c00400-0000-4000-8000-000000000100''',true,false,false);
INSERT INTO chain_table_cases VALUES('purge_rate_limits',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('quarantined_files',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('routine_completion_events',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('routine_completions','id=''90c00400-0000-4000-8000-000000000701''',true,false,false);
INSERT INTO chain_table_cases VALUES('routine_tasks','id=''90c00400-0000-4000-8000-000000000601''',true,false,false);
INSERT INTO chain_table_cases VALUES('sync_command_domain_apply_log','operation_id=''90c00400-0000-4000-8500-000000000001''',true,false,false);
INSERT INTO chain_table_cases VALUES('sync_command_log','operation_id=''90c00400-0000-4000-8500-000000000001''',true,false,false);
INSERT INTO chain_table_cases VALUES('sync_command_projection','entity_id=''90c00400-0000-4000-8000-000000000701''',true,false,false);
INSERT INTO chain_table_cases VALUES('sync_operation_log',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('sync_protocol_state',NULL,true,false,true);
INSERT INTO chain_table_cases VALUES('sync_trusted_client_deployments',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('sync_write_quarantine',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('task_change_audit','task_id=''90c00400-0000-4000-8000-000000000201''',true,false,false);
INSERT INTO chain_table_cases VALUES('task_change_audit_archive',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('task_tombstones','task_id=''90c00400-0000-4000-8000-000000000211''',true,false,false);
INSERT INTO chain_table_cases VALUES('tasks','id=''90c00400-0000-4000-8000-000000000201''',true,false,false);
INSERT INTO chain_table_cases VALUES('transcription_usage','id=''90c00400-0000-4000-8000-000000000801''',true,false,false);
INSERT INTO chain_table_cases VALUES('user_preferences','user_id=''90c00400-0000-4000-8000-000000000001''',true,false,false);
INSERT INTO chain_table_cases VALUES('widget_black_box_action_receipts',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('widget_devices',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('widget_devices_legacy_retired',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('widget_focus_action_receipts',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('widget_instances',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('widget_instances_legacy_retired',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('widget_notify_events',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('widget_notify_throttle',NULL,false,false,false);
INSERT INTO chain_table_cases VALUES('widget_request_rate_limits',NULL,false,false,false);

-- Current init explicitly permits owner audit readback of operation receipts.
UPDATE chain_table_cases SET authenticated_select=true,
 seeded_predicate=$p$operation_id='90c00400-0000-4000-8500-000000000001'$p$ WHERE name='sync_operation_log';
DO $tables$
DECLARE r record;actor text;role_name text;subject uuid;expected_read boolean;actual boolean;verdict text;detail text;err text;
BEGIN
 PERFORM pg_temp.chain_assert((SELECT count(*) FROM chain_table_cases)=41,'all 41 production base tables accounted');
 FOR r IN SELECT * FROM chain_table_cases ORDER BY name LOOP
  FOREACH actor IN ARRAY ARRAY['owner','foreign','anon'] LOOP
   role_name:=CASE WHEN actor='anon' THEN 'anon' ELSE 'authenticated' END;
   subject:=CASE WHEN actor='anon' THEN NULL WHEN actor='foreign' THEN '90c00400-0000-4000-8000-000000000002'::uuid ELSE '90c00400-0000-4000-8000-000000000001'::uuid END;
   IF r.name IN ('widget_devices_legacy_retired','widget_instances_legacy_retired')
    AND to_regclass(format('public.%I',r.name)) IS NULL THEN
    INSERT INTO chain_access_receipts VALUES('table-select',r.name,actor,'NOT_APPLICABLE','historical retired relation exists in production capture but fresh-init intentionally has no legacy rows/table');CONTINUE;
   END IF;
   expected_read:=CASE WHEN actor='anon' THEN r.anon_select ELSE r.authenticated_select END;
   BEGIN
    EXECUTE format('SET LOCAL ROLE %I',role_name);PERFORM pg_temp.chain_claims(subject,role_name);
    EXECUTE format('SELECT EXISTS(SELECT 1 FROM public.%I WHERE %s)',r.name,coalesce(r.seeded_predicate,'true')) INTO actual;RESET ROLE;
    IF NOT expected_read THEN verdict:='FAIL';detail:='unexpected SELECT privilege';
    ELSIF r.seeded_predicate IS NOT NULL THEN verdict:=CASE WHEN actual IS NOT DISTINCT FROM (actor='owner') THEN 'PASS' ELSE 'FAIL' END;detail:='seeded owner row visibility='||actual::text;
    ELSIF r.global_read THEN verdict:='PASS';detail:='intentionally global configuration SELECT';
    ELSE verdict:='NOT_COVERED';detail:='SELECT allowed, but no valid fixture row; no owner isolation claim';END IF;
   EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS err=RETURNED_SQLSTATE,detail=MESSAGE_TEXT;RESET ROLE;
    verdict:=CASE WHEN NOT expected_read AND err='42501' THEN 'PASS' ELSE 'FAIL' END;detail:=err||': '||detail;
   END;
   INSERT INTO chain_access_receipts VALUES('table-select',r.name,actor,verdict,detail);
  END LOOP;
 END LOOP;
END; $tables$;
SELECT pg_temp.chain_claims('90c00400-0000-4000-8000-000000000001','authenticated');
DO $connection_tombstone_boundary$
DECLARE before_state jsonb; verdict text:='FAIL'; detail text:='unreached'; phase text:='setup'; tombstone_written boolean; resurrected boolean; err text;
BEGIN
 before_state:=pg_temp.chain_domain_preimage();
 BEGIN
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.chain_claims('90c00400-0000-4000-8000-000000000001','authenticated');
  phase:='real authenticated DELETE (includes invoker tombstone recorder)';
  DELETE FROM public.connections WHERE id='90c00400-0000-4000-8000-000000000301';
  phase:='read emitted tombstone';
  SELECT EXISTS(SELECT 1 FROM public.connection_tombstones WHERE connection_id='90c00400-0000-4000-8000-000000000301') INTO tombstone_written;
  IF NOT tombstone_written THEN RAISE EXCEPTION 'real DELETE did not record connection tombstone';END IF;
  BEGIN
   phase:='authenticated same-ID INSERT';
   INSERT INTO public.connections(id,project_id,source_id,target_id) VALUES
    ('90c00400-0000-4000-8000-000000000301','90c00400-0000-4000-8000-000000000100','90c00400-0000-4000-8000-000000000201','90c00400-0000-4000-8000-000000000202');
  EXCEPTION WHEN check_violation OR raise_exception THEN NULL;
  END;
  RESET ROLE;
  SELECT EXISTS(SELECT 1 FROM public.connections WHERE id='90c00400-0000-4000-8000-000000000301') INTO resurrected;
  verdict:=CASE WHEN NOT resurrected THEN 'PASS' ELSE 'FAIL' END;
  detail:='real DELETE tombstone='||tombstone_written::text||'; direct authenticated INSERT resurrected='||resurrected::text;
  RAISE EXCEPTION USING ERRCODE='ZX001',MESSAGE='synthetic connection scenario rollback';
 EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL;
 WHEN OTHERS THEN GET STACKED DIAGNOSTICS err=RETURNED_SQLSTATE,detail=MESSAGE_TEXT;RESET ROLE;detail:=phase||' / '||err||': '||detail;
 END;
 PERFORM pg_temp.chain_assert(pg_temp.chain_domain_preimage() IS NOT DISTINCT FROM before_state,'connection counterexample rollback restores original IDs/content');
 INSERT INTO chain_access_receipts VALUES('direct-table-write','connection-permanent-tombstone','owner',verdict,detail);
END; $connection_tombstone_boundary$;
INSERT INTO chain_access_receipts VALUES
 ('remaining','storage-policy-owner-matrix','all','NOT_COVERED','needs real storage rows and target-bound upload/delete smoke'),
 ('remaining','maintenance-bounded-claim-fences','all','COMPANION_REQUIRED','graph-integrity-delete-baseline.sql and attachment-cleanup-recovery.sql actual receipts required'),
 ('remaining','every-table-DML-branch','all','NOT_COVERED','SELECT ACL and seeded RLS do not establish every INSERT/UPDATE/DELETE policy branch'),
 ('remaining','widget-HTTP-provider','all','NOT_COVERED','token/Firebase delivery/actions outside SQL matrix'),
 ('remaining','backup-edge','all','NOT_COVERED','missing backup tables and latent owner binding are in inventory report'),
 ('remaining','platform-internal-triggers','all','NOT_COVERED','outside public source denominator'),
 ('remaining','all-malformed-RPC-inputs','all','NOT_COVERED','baseline malformed inputs in companion SQL; other argument grammar not exhaustive');
SELECT surface,case_name,actor,verdict,detail FROM chain_access_receipts ORDER BY surface,case_name,actor;
SELECT surface,verdict,count(*) AS cases FROM chain_access_receipts GROUP BY surface,verdict ORDER BY surface,verdict;
DO $verdict$ DECLARE failures integer;BEGIN
 SELECT count(*) INTO failures FROM chain_access_receipts WHERE verdict='FAIL';
 IF failures>0 THEN RAISE EXCEPTION 'DATABASE_CHAIN_ACCESS_MATRIX_FAILED: % failed cases (named receipts above)',failures;END IF;
 RAISE NOTICE 'DATABASE_CHAIN_ACCESS_MATRIX_GREEN: only named PASS cases; NOT_COVERED/COMPANION_REQUIRED remain open';
END; $verdict$;
ROLLBACK;
