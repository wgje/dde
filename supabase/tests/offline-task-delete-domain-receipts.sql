-- Synthetic contract harness: actual domain trigger, controlled delete-RPC receipt.
-- Rolls back function substitution, temporary tables and all inserted command receipts.
BEGIN;
UPDATE public.sync_protocol_state SET capabilities='["domain-apply-v1"]'::jsonb WHERE scope='global';
CREATE TEMP TABLE delete_payload_capture(payload jsonb);
CREATE OR REPLACE FUNCTION public.sync_delete_tasks(payload jsonb) RETURNS jsonb LANGUAGE plpgsql AS $stub$
BEGIN
  INSERT INTO pg_temp.delete_payload_capture VALUES(payload);
  IF current_setting('test.delete_mode',true)='forced-skipped'
    OR payload->'base_updated_at_map'->>(payload->'task_ids'->>0) IS NULL THEN
    RETURN jsonb_build_object('status','applied','deleted_count',0,'skipped_ids',payload->'task_ids');
  END IF;
  IF current_setting('test.delete_mode',true)='malformed' THEN
    RETURN jsonb_build_object('status','applied','deleted_count',1,'skipped_ids','not-an-array');
  END IF;
  RETURN jsonb_build_object('status','applied','deleted_count',1,'skipped_ids','[]'::jsonb);
END;
$stub$;
CREATE TEMP TABLE delete_command_fixture (LIKE public.sync_command_log INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
CREATE TRIGGER test_domain_delete AFTER INSERT ON delete_command_fixture
FOR EACH ROW EXECUTE FUNCTION public.sync_apply_command_domain_tables();
DO $test$
DECLARE
  operation uuid;
  task_id uuid := '6f385035-4315-4d40-b6ff-d56ddc3ca8e7';
  owner_id uuid := '61334dbc-8841-4b1d-bb11-931ac5945d9a';
  v_status text;
  v_result jsonb;
  v_payload jsonb;
  scenario text;
  command_name text;
  baseline text;
BEGIN
  FOREACH scenario IN ARRAY ARRAY['success','missing-baseline','forced-skipped','malformed'] LOOP
    FOREACH command_name IN ARRAY ARRAY['task.delete','task.permanently_delete'] LOOP
      operation := gen_random_uuid();
      baseline := CASE WHEN scenario='missing-baseline' THEN NULL ELSE '2026-12-06T00:00:00Z' END;
      PERFORM set_config('test.delete_mode',scenario,true);
      INSERT INTO pg_temp.delete_command_fixture(operation_id,user_id,installation_id,device_id,
        entity_type,entity_id,command,logical_clock_physical_ms,logical_clock_logical,base_updated_at,
        normalized_result_patch,envelope)
      VALUES(operation,owner_id,'synthetic','synthetic','task',task_id,command_name,1,0,baseline,
        '{}'::jsonb,jsonb_build_object('projectId','80ac69ba-048b-44ec-a119-856b7368f861'));
      SELECT status,result INTO v_status,v_result FROM public.sync_command_domain_apply_log WHERE operation_id=operation;
      SELECT payload INTO v_payload FROM pg_temp.delete_payload_capture ORDER BY ctid DESC LIMIT 1;
      IF scenario='success' THEN
        IF v_status IS DISTINCT FROM 'applied' THEN RAISE EXCEPTION 'success delete not applied: %',v_result; END IF;
      ELSE
        IF v_status IS DISTINCT FROM 'reconciliation-pending' THEN
          RAISE EXCEPTION 'unconfirmed delete acknowledged for %: %',scenario,v_result;
        END IF;
      END IF;
      IF NOT (v_payload ? 'base_updated_at_map')
        OR v_payload->'base_updated_at_map' IS DISTINCT FROM jsonb_build_object(task_id::text,baseline) THEN
        RAISE EXCEPTION 'entity baseline map not forwarded: %',v_payload;
      END IF;
      IF v_payload->>'delete_mode' IS DISTINCT FROM (CASE WHEN command_name='task.delete' THEN 'soft' ELSE 'purge' END) THEN
        RAISE EXCEPTION 'delete mode mismatch';
      END IF;
    END LOOP;
  END LOOP;
  RAISE NOTICE 'PASS: 8 domain-delete receipt scenarios; baseline/mode forwarding and no false ACK';
END;
$test$;
DO $forward_state$
DECLARE
  v_oid oid;
  v_body text;
  v_hash text;
BEGIN
  SELECT p.oid, replace(p.prosrc, chr(13) || chr(10), chr(10)),
    md5(replace(p.prosrc, chr(13) || chr(10), chr(10)))
    INTO v_oid, v_body, v_hash
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'sync_apply_command_domain_tables'
      AND p.pronargs = 0 AND p.prorettype = 'trigger'::regtype;
  IF v_oid IS NULL THEN RAISE EXCEPTION '040 domain helper missing'; END IF;
  IF v_hash NOT IN ('d308f517497e753e3240d203a7d27ce3','a302d3c48f38986a18b3a2a9ab9daf79','771ff983a7688722a7503f8ff00a04b2','8cab17cca4e94a7ce18d8d185025e3a9','afa82b345cb6f8331c5af6c17840db9e') THEN
    RAISE EXCEPTION '040 domain helper is not a reviewed final postimage: %', v_hash;
  END IF;
  IF position('task-delete-not-confirmed' IN v_body) = 0 THEN
    RAISE EXCEPTION '040 domain helper is missing the receipt guard';
  END IF;
  IF has_function_privilege('anon', v_oid, 'EXECUTE')
     OR has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION '040 domain helper is executable by anon/authenticated';
  END IF;
  IF NOT has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION '040 domain helper is not executable by service_role';
  END IF;
  RAISE NOTICE 'PASS: 040 final postimage and helper ACL';
END;
$forward_state$;
ROLLBACK;
