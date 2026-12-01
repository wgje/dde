-- Synthetic root-owned database only. No production Auth/business test writes.
BEGIN;
INSERT INTO auth.users(id) VALUES('2f912fde-86b1-4b92-b004-639040424bf8');
SELECT set_config('request.jwt.claim.sub','2f912fde-86b1-4b92-b004-639040424bf8',true);
SELECT set_config('request.jwt.claims','{"sub":"2f912fde-86b1-4b92-b004-639040424bf8","role":"authenticated"}',true);
CREATE TEMP TABLE nf_022_trigger_fixture(id uuid PRIMARY KEY,updated_at timestamptz);
CREATE TRIGGER guard_before_stamp BEFORE INSERT OR UPDATE ON nf_022_trigger_fixture
  FOR EACH ROW EXECUTE FUNCTION public.prevent_tombstoned_connection_writes();
CREATE TRIGGER stamp_fixture BEFORE UPDATE ON nf_022_trigger_fixture
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();
GRANT SELECT,INSERT,UPDATE ON TABLE nf_022_trigger_fixture TO authenticated;
DO $$DECLARE temp_schema name;
BEGIN
 SELECT nspname INTO temp_schema FROM pg_namespace WHERE oid=pg_my_temp_schema();
 EXECUTE format('GRANT USAGE ON SCHEMA %I TO authenticated',temp_schema);
END;$$;
SET LOCAL ROLE authenticated;
DO $trigger_acl_public_behavior$
DECLARE
 name text;target oid;old_stamp timestamptz;guard_message text;
 v_owner_id uuid:='2f912fde-86b1-4b92-b004-639040424bf8';
 v_project_id uuid:='37c36c7b-fd6b-4fab-a48f-85129ee0c60b';
 task_one uuid:='82496309-e0a0-4127-bd8e-15d3b520e6e1';
 task_two uuid:='4ffefaf7-0c60-4072-8f2a-344427d3bc90';
 v_connection_id uuid:='e8e58e18-bb8c-4694-9cc3-148ba9062788';
 invalid_id uuid:='d8ad070f-0ebf-4199-9dd2-e4b75e9656d8';
BEGIN
 -- An internal trigger cannot be called directly through an exposed RPC name.
 FOREACH name IN ARRAY ARRAY['update_updated_at_column','trigger_set_updated_at',
  'user_preferences_keep_latest_backup_proof','prevent_tombstoned_connection_writes',
  'record_connection_tombstone','prevent_tombstoned_task_writes','check_version_increment',
  'validate_task_data','prevent_soft_deleted_row_resurrection'] LOOP
  target:=to_regprocedure(format('public.%I()',name));
  IF has_function_privilege('anon',target,'EXECUTE') OR has_function_privilege('authenticated',target,'EXECUTE')
    OR has_function_privilege('service_role',target,'EXECUTE') THEN RAISE EXCEPTION 'direct trigger EXECUTE remains: %',name; END IF;
  BEGIN
   EXECUTE format('SELECT public.%I()',name);
   RAISE EXCEPTION 'direct trigger call unexpectedly succeeded: %',name;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
 END LOOP;
 INSERT INTO public.projects(id,owner_id,title,version) VALUES(v_project_id,v_owner_id,'ACL fixture project',1);
 INSERT INTO public.tasks(id,project_id,title,content,updated_at) VALUES
   (task_one,v_project_id,'ACL fixture one','preserve existing content',now()-interval '1 day'),
   (task_two,v_project_id,'ACL fixture two','preserve second content',now()-interval '1 day');
 SELECT updated_at INTO old_stamp FROM public.tasks WHERE id=task_one;
 UPDATE public.tasks SET title='task trigger still runs' WHERE id=task_one;
 IF NOT EXISTS(SELECT 1 FROM public.tasks WHERE id=task_one AND title='task trigger still runs' AND content='preserve existing content' AND updated_at>=old_stamp)
 THEN RAISE EXCEPTION 'ordinary authenticated task update lost trigger behavior'; END IF;
 -- Validation still rejects bad data without requiring caller EXECUTE.
 BEGIN
  INSERT INTO public.tasks(id,project_id,title,content) VALUES(invalid_id,v_project_id,'','');
  RAISE EXCEPTION 'validation trigger was disabled';
 EXCEPTION WHEN SQLSTATE 'P0001' THEN
  IF EXISTS(SELECT 1 FROM public.tasks WHERE id=invalid_id) THEN RAISE; END IF;
 END;
 UPDATE public.projects SET title='project trigger still runs',version=version+1 WHERE id=v_project_id;
 IF NOT EXISTS(SELECT 1 FROM public.projects WHERE id=v_project_id AND version=2) THEN RAISE EXCEPTION 'project version trigger no longer works'; END IF;
 INSERT INTO public.user_preferences(id,user_id,theme,last_backup_proof_at)
  VALUES(v_owner_id,v_owner_id,'default',now())
  ON CONFLICT(user_id) DO UPDATE SET last_backup_proof_at=EXCLUDED.last_backup_proof_at;
 UPDATE public.user_preferences SET last_backup_proof_at=now()-interval '1 day' WHERE user_id=v_owner_id;
 IF NOT EXISTS(SELECT 1 FROM public.user_preferences WHERE user_id=v_owner_id AND last_backup_proof_at=now())
 THEN RAISE EXCEPTION 'latest backup proof trigger no longer protects monotonic evidence'; END IF;
 INSERT INTO public.connections(id,project_id,source_id,target_id) VALUES(v_connection_id,v_project_id,task_one,task_two);
 UPDATE public.connections SET deleted_at=now() WHERE id=v_connection_id;
 BEGIN
  UPDATE public.connections SET deleted_at=NULL WHERE id=v_connection_id;
 EXCEPTION WHEN SQLSTATE 'P0001' THEN
  GET STACKED DIAGNOSTICS guard_message=MESSAGE_TEXT;
  IF guard_message NOT LIKE 'soft-deleted % row cannot be resurrected via sync write' THEN RAISE; END IF;
 END;
 IF EXISTS(SELECT 1 FROM public.connections WHERE id=v_connection_id AND deleted_at IS NULL)
 THEN RAISE EXCEPTION 'soft-delete guard was bypassed by ACL convergence'; END IF;
 DELETE FROM public.connections WHERE id=v_connection_id;
 IF NOT EXISTS(SELECT 1 FROM public.connection_tombstones ct WHERE ct.connection_id=v_connection_id AND ct.project_id=v_project_id)
 THEN RAISE EXCEPTION 'authenticated DELETE no longer invokes the definer tombstone recorder'; END IF;
 -- Exercise the preserved legacy/unattached trigger functions via synthetic
 -- table attachments created by the owner before SET ROLE, not new API grants.
 INSERT INTO nf_022_trigger_fixture(id,updated_at) VALUES('fbebd8c3-e58c-4e3a-bbc5-292d7ce63338',now()-interval '1 day');
 UPDATE nf_022_trigger_fixture SET updated_at=now()-interval '2 days';
 IF NOT EXISTS(SELECT 1 FROM nf_022_trigger_fixture WHERE updated_at=now()) THEN RAISE EXCEPTION 'existing trigger function cannot run without direct caller EXECUTE'; END IF;
 RAISE NOTICE 'PASS trigger-only ACL and authenticated trigger execution: validate/timestamp/version/backup/soft-delete/tombstone';
END;
$trigger_acl_public_behavior$;
RESET ROLE;
ROLLBACK;
