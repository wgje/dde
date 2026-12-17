-- Explicit rollback for the exact metadata-null postimage. Preserves all user facts.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $rollback_metadata_null_equivalence$
DECLARE
  v_oid oid:=pg_catalog.to_regprocedure('public.sync_task_changed_fields(uuid,jsonb)');
  v_body text; v_definition text; v_owner oid; v_acl aclitem[]; v_config text[];
  v_field text; v_old text; v_new text; v_count integer;
BEGIN
  SELECT prosrc,proowner,proacl,proconfig INTO v_body,v_owner,v_acl,v_config
    FROM pg_catalog.pg_proc WHERE oid=v_oid;
  IF v_oid IS NULL OR md5(v_body)<>'63c14d37ff753a31118e21e877aae880'
    OR v_owner<>'postgres'::regrole
    OR NOT(SELECT prosecdef AND provolatile='s' FROM pg_catalog.pg_proc WHERE oid=v_oid)
    OR v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[]
    OR EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(v_acl,pg_catalog.acldefault('f',v_owner))) a
      WHERE a.grantee<>v_owner AND a.privilege_type='EXECUTE')
  THEN RAISE EXCEPTION 'metadata null rollback source/owner/path/private ACL drift: body %',md5(v_body); END IF;
  FOREACH v_field IN ARRAY ARRAY['parking_meta','attention_meta'] LOOP
    v_old:=format('nullif(v_remote.%s,''null''::jsonb) is distinct from',v_field);
    v_new:=format('v_remote.%s is distinct from',v_field);
    v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
    IF v_count<>1 THEN RAISE EXCEPTION 'metadata null rollback expected one occurrence: %, %',v_field,v_count; END IF;
    v_body:=replace(v_body,v_old,v_new);
  END LOOP;
  IF md5(v_body)<>'86b33a18fa8de2f4cd4fd7c41021e86f' THEN RAISE EXCEPTION 'metadata null rollback postimage mismatch'; END IF;
  SELECT pg_catalog.pg_get_functiondef(v_oid) INTO v_definition;
  EXECUTE replace(v_definition,(SELECT prosrc FROM pg_catalog.pg_proc WHERE oid=v_oid),v_body);
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_proc WHERE oid=v_oid AND
    (proowner IS DISTINCT FROM v_owner OR proacl IS DISTINCT FROM v_acl OR proconfig IS DISTINCT FROM v_config
      OR NOT prosecdef OR provolatile<>'s' OR md5(prosrc)<>'86b33a18fa8de2f4cd4fd7c41021e86f'))
  THEN RAISE EXCEPTION 'metadata null rollback changed function contract'; END IF;
END;
$rollback_metadata_null_equivalence$;
NOTIFY pgrst,'reload schema';
