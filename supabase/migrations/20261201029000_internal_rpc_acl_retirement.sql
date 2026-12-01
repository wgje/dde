-- Restore explicit owner-only contracts from legacy retirements 20260716002100,
-- 20260716002600, 20260716002700 and 20260716002800. No runtime literal callers
-- were found in the bounded app/deployed-Edge audit; this is not zero-call proof.
-- Both retired point probes keep their existing scoped INVOKER/production
-- DEFINER bodies. PostgreSQL-owned guarded functions/triggers retain execution.
-- safe_delete_tasks is already owner-only and deliberately outside this delta.
DO $internal_rpc_acl_retirement$
DECLARE
  reviewed constant jsonb:='[{"signature":"public.get_full_project_data(uuid)","variants":[{"body_md5":"d6d847177c8684711b6923386e1f6dff","security_definer":false,"language":"plpgsql","config":["search_path=\"\""],"result":"json"},{"body_md5":"8cbef140f077847a4e1357b484db9118","security_definer":false,"language":"plpgsql","config":["search_path=\"\""],"result":"json"}]},{"signature":"public.increment_routine_completion(uuid,uuid,date)","variants":[{"body_md5":"9c8cd68f537dbc6419f1b1185931daa2","security_definer":true,"language":"plpgsql","config":["search_path=pg_catalog, public"],"result":"integer"}]},{"signature":"public.is_connection_tombstoned(uuid)","variants":[{"body_md5":"ef44be77d9bee8ad591d2c4c754f5b9e","security_definer":true,"language":"plpgsql","config":["search_path=pg_catalog, public"],"result":"boolean"},{"body_md5":"079f60a5590b7776632917da1a0e4e94","security_definer":false,"language":"sql","config":["search_path=pg_catalog, pg_temp"],"result":"boolean"}]},{"signature":"public.is_task_tombstoned(uuid)","variants":[{"body_md5":"115130ec00404a998bff30cb882267c6","security_definer":true,"language":"sql","config":["search_path=pg_catalog, public"],"result":"boolean"},{"body_md5":"0461c4272d023c6894002fae5b13a6e0","security_definer":false,"language":"sql","config":["search_path=pg_catalog, pg_temp"],"result":"boolean"}]},{"signature":"public.migrate_all_projects_to_v2()","variants":[{"body_md5":"1e5442c63625d1424e130fae271a35f7","security_definer":true,"language":"plpgsql","config":["search_path=pg_catalog, public"],"result":"TABLE(project_id uuid, project_title text, tasks_migrated integer, connections_migrated integer, errors text[])"},{"body_md5":"1d3dcc2ea942e24adf54a06eda1ef5fe","security_definer":true,"language":"plpgsql","config":["search_path=pg_catalog, public"],"result":"TABLE(project_id uuid, project_title text, tasks_migrated integer, connections_migrated integer, errors text[])"}]},{"signature":"public.migrate_project_data_to_v2(uuid)","variants":[{"body_md5":"8975b145cf1e9754df6c50c316ffd1da","security_definer":true,"language":"plpgsql","config":["search_path=pg_catalog, public"],"result":"TABLE(tasks_migrated integer, connections_migrated integer, errors text[])"},{"body_md5":"b154823ce44e2e3843c865df339c8c11","security_definer":true,"language":"plpgsql","config":["search_path=pg_catalog, public"],"result":"TABLE(tasks_migrated integer, connections_migrated integer, errors text[])"}]},{"signature":"public.prevent_black_box_content_loss()","variants":[{"body_md5":"f688d95c25b1d75366bc0bd2787da181","security_definer":true,"language":"plpgsql","config":["search_path=public, pg_temp"],"result":"trigger"}]},{"signature":"public.record_sync_write_quarantine(uuid,uuid,text,uuid,text,text,text,jsonb)","variants":[{"body_md5":"d8fd7029a04a3d896d37859e0fd32b97","security_definer":true,"language":"plpgsql","config":["search_path=public, extensions, pg_temp"],"result":"bigint"}]},{"signature":"public.sync_canonical_payload_digest(jsonb)","variants":[{"body_md5":"a5ab57410c32a7608789280e5b0aaab8","security_definer":false,"language":"sql","config":["search_path=public, extensions, pg_temp"],"result":"text"}]}]'::jsonb;
  target jsonb;
  actual_variant jsonb;
  source record;
  function_oid oid;
  function_oids oid[]:='{}'::oid[];
  postgres_oid oid:=pg_catalog.to_regrole('postgres');
  service_oid oid:=pg_catalog.to_regrole('service_role');
  metadata_before jsonb;
  metadata_after jsonb;
  triggers_before jsonb;
  triggers_after jsonb;
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout','5s',true);
  PERFORM pg_catalog.set_config('statement_timeout','60s',true);
  IF postgres_oid IS NULL OR service_oid IS NULL THEN RAISE EXCEPTION 'internal RPC retirement required role missing';END IF;
  FOR target IN SELECT value FROM pg_catalog.jsonb_array_elements(reviewed) LOOP
    function_oid:=pg_catalog.to_regprocedure(target->>'signature');
    SELECT p.*,l.lanname INTO source FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid=p.prolang WHERE p.oid=function_oid;
    IF NOT FOUND OR source.proowner<>postgres_oid OR source.prokind<>'f' THEN
      RAISE EXCEPTION 'internal RPC retirement owner/signature drift: %',target->>'signature';
    END IF;
    actual_variant:=pg_catalog.jsonb_build_object(
      'body_md5',pg_catalog.md5(pg_catalog.replace(source.prosrc,E'\r\n',E'\n')),
      'security_definer',source.prosecdef,'language',source.lanname,
      'config',pg_catalog.to_jsonb(source.proconfig),'result',pg_catalog.pg_get_function_result(function_oid));
    IF NOT EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(target->'variants') variant WHERE variant=actual_variant)
      OR EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(source.proacl,pg_catalog.acldefault('f',source.proowner))) acl
        WHERE acl.grantee NOT IN(postgres_oid,service_oid) OR acl.grantor<>postgres_oid
          OR (acl.grantee=service_oid AND acl.is_grantable)) THEN
      RAISE EXCEPTION 'internal RPC retirement unreviewed body/config/ACL source: %',target->>'signature';
    END IF;
    function_oids:=pg_catalog.array_append(function_oids,function_oid);
  END LOOP;
  IF pg_catalog.cardinality(function_oids)<>9 THEN RAISE EXCEPTION 'internal RPC retirement scope mismatch';END IF;
  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(p.*)-'proacl' ORDER BY p.oid)
    INTO metadata_before FROM pg_catalog.pg_proc p WHERE p.oid=ANY(function_oids);
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(t.*) ORDER BY t.oid),'[]'::jsonb)
    INTO triggers_before FROM pg_catalog.pg_trigger t WHERE t.tgfoid=ANY(function_oids);
  FOR target IN SELECT value FROM pg_catalog.jsonb_array_elements(reviewed) LOOP
    EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role',target->>'signature');
  END LOOP;
  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(p.*)-'proacl' ORDER BY p.oid)
    INTO metadata_after FROM pg_catalog.pg_proc p WHERE p.oid=ANY(function_oids);
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(t.*) ORDER BY t.oid),'[]'::jsonb)
    INTO triggers_after FROM pg_catalog.pg_trigger t WHERE t.tgfoid=ANY(function_oids);
  IF metadata_after IS DISTINCT FROM metadata_before OR triggers_after IS DISTINCT FROM triggers_before THEN
    RAISE EXCEPTION 'internal RPC retirement changed non-ACL metadata or trigger bindings';
  END IF;
  FOREACH function_oid IN ARRAY function_oids LOOP
    IF NOT pg_catalog.has_function_privilege('postgres',function_oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('anon',function_oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated',function_oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('service_role',function_oid,'EXECUTE')
      OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p,
        LATERAL pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) acl
        WHERE p.oid=function_oid AND acl.grantee<>postgres_oid AND acl.privilege_type='EXECUTE') THEN
      RAISE EXCEPTION 'internal RPC retirement owner-only postcondition failed: %',function_oid::regprocedure;
    END IF;
  END LOOP;
  PERFORM pg_catalog.pg_notify('pgrst','reload schema');
END;
$internal_rpc_acl_retirement$;
