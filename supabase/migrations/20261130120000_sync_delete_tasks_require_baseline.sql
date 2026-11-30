-- Require every task delete to carry a reliable per-task updated_at baseline.
-- Bind this patch to reviewed function bodies, wrapper delegation, owner,
-- search_path, and EXECUTE ACLs. Malformed and non-finite timestamps fail closed.
DO $task_delete_base_guard$
DECLARE
  public_oid OID;
  helper_oid OID;
  target_oid OID;
  wrapper_source TEXT;
  function_definition TEXT;
  function_source TEXT;
  new_function_source TEXT;
  body_sha256 TEXT;
  wrapper_sha256 TEXT;
  wrapper_owner OID;
  helper_owner OID;
  wrapper_config TEXT[];
  helper_config TEXT[];
  is_helper BOOLEAN := FALSE;
  map_start CONSTANT TEXT := 'IF v_base_map IS NOT NULL AND jsonb_typeof(v_base_map) = ''object'' THEN';
  missing_map_start CONSTANT TEXT := 'IF v_missing_base_map THEN';
  old_end CONSTANT TEXT := 'v_task_ids := v_kept;';
  cast_statement CONSTANT TEXT := 'v_base_ts := NULLIF(v_base_str, '''')::TIMESTAMPTZ;';
  old_start_index INTEGER;
  old_end_index INTEGER;
  closing_index INTEGER;
  closing_end_index INTEGER;
  safe_cast CONSTANT TEXT := 'BEGIN' || chr(10)
    || '      v_base_ts := NULLIF(v_base_str, '''')::TIMESTAMPTZ;' || chr(10)
    || '    EXCEPTION WHEN OTHERS THEN' || chr(10)
    || '      v_base_ts := NULL;' || chr(10)
    || '    END;';
  safe_filter CONSTANT TEXT := $safe_filter$
  IF v_base_map IS NULL OR jsonb_typeof(v_base_map) IS DISTINCT FROM 'object' THEN
    v_skipped := v_task_ids;
  ELSE
    FOREACH v_task_id IN ARRAY v_task_ids
    LOOP
      SELECT t.updated_at
        INTO v_existing_updated
        FROM public.tasks t
        WHERE t.id = v_task_id
          AND t.project_id = v_project_id
        FOR UPDATE;

      v_base_str := v_base_map->>(v_task_id::TEXT);
      BEGIN
        v_base_ts := NULLIF(v_base_str, '')::TIMESTAMPTZ;
      EXCEPTION WHEN OTHERS THEN
        v_base_ts := NULL;
      END;

      IF v_base_ts IS NULL
        OR NOT isfinite(v_base_ts)
        OR (
          v_existing_updated IS NOT NULL
          AND v_existing_updated > v_base_ts + v_skew_grace
        )
      THEN
        v_skipped := array_append(v_skipped, v_task_id);
      ELSE
        v_kept := array_append(v_kept, v_task_id);
      END IF;
    END LOOP;
  END IF;
  v_task_ids := v_kept;$safe_filter$;
  allowed_wrapper_hashes CONSTANT TEXT[] := ARRAY[
    -- Exact replay-digest/capped-task-id wrapper shared by the current init and migration chain.
    '32b0dfd88f7f561def71ac1f481ed9f6914143954695cdc4af3426df9ffb69cd'
  ];
  allowed_direct_preimage_hashes CONSTANT TEXT[] := ARRAY[
    -- Production direct implementation read back before this repair.
    'afdb03db83636d69f0b74521959ec8ce8bd1dc635c58a00045411259b5ab3d4e',
    -- Exact 20260613010000 baseline-filter implementation.
    '79559186c373c3ed90730f895dbe58d5d11821da6b017f6f1e58df958657c61b'
  ];
  allowed_helper_preimage_hashes CONSTANT TEXT[] := ARRAY[
    -- Exact fresh-init helper body before timestamp validation was added.
    'f509f47ed189a419f4edc578dd972d2efaa029146dd7b161d4bd49471acd3399'
  ];
  allowed_patched_hashes CONSTANT TEXT[] := ARRAY[
    -- Result of patching the production direct-map body.
    '706eada05887a8d8a24632ca99aeecf333c9bd7d2b91fe67995b560ebe1b8160',
    -- Result of patching the 20260613010000 direct body.
    '5abb35682bf243bebead320c2c82ce4e5b254ccf318ec116b291b0a4e7aeed39',
    -- Result of patching the fresh-init helper body.
    'd47dce64a92924472032d996fcdd7f9ca6a6328b04730770325a62890601b502'
  ];
BEGIN
  public_oid := to_regprocedure('public.sync_delete_tasks(jsonb)')::OID;
  helper_oid := to_regprocedure('public.sync_delete_tasks__unguarded_20260628(jsonb)')::OID;
  IF public_oid IS NULL THEN
    RAISE EXCEPTION 'sync_delete_tasks public target function is missing';
  END IF;

  IF helper_oid IS NOT NULL THEN
    SELECT p.prosrc, p.proowner, p.proconfig, p.prosecdef
      INTO wrapper_source, wrapper_owner, wrapper_config, is_helper
      FROM pg_proc p WHERE p.oid = public_oid;
    IF is_helper IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'sync_delete_tasks public wrapper is not SECURITY DEFINER';
    END IF;
    wrapper_sha256 := encode(extensions.digest(convert_to(wrapper_source, 'UTF8'), 'sha256'), 'hex');
    SELECT p.proowner, p.proconfig, p.prosecdef
      INTO helper_owner, helper_config, is_helper
      FROM pg_proc p WHERE p.oid = helper_oid;
    IF wrapper_sha256 <> ALL (allowed_wrapper_hashes)
      OR position('RETURN public.sync_delete_tasks__unguarded_20260628(payload);' IN wrapper_source) = 0
      OR wrapper_owner IS DISTINCT FROM helper_owner
      OR wrapper_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::TEXT[]
      OR (
        helper_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::TEXT[]
        AND helper_config IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::TEXT[]
      )
      OR is_helper IS DISTINCT FROM TRUE
      OR NOT has_function_privilege('authenticated', public_oid, 'EXECUTE')
      OR has_function_privilege('anon', public_oid, 'EXECUTE')
      OR has_function_privilege('authenticated', helper_oid, 'EXECUTE')
      OR has_function_privilege('anon', helper_oid, 'EXECUTE')
      OR has_function_privilege('service_role', helper_oid, 'EXECUTE')
    THEN
      RAISE EXCEPTION 'sync_delete_tasks wrapper/helper delegation, owner, search_path, or ACL drift; review required';
    END IF;
    target_oid := helper_oid;
  ELSE
    target_oid := public_oid;
  END IF;

  SELECT pg_get_functiondef(p.oid), p.prosrc, p.prosecdef, p.proconfig
    INTO function_definition, function_source, is_helper, helper_config
    FROM pg_proc p
    WHERE p.oid = target_oid;
  body_sha256 := encode(extensions.digest(convert_to(function_source, 'UTF8'), 'sha256'), 'hex');
  IF is_helper IS DISTINCT FROM TRUE
    OR (
      helper_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::TEXT[]
      AND helper_config IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::TEXT[]
    )
  THEN
    RAISE EXCEPTION 'sync_delete_tasks target SECURITY DEFINER/search_path drift; review required';
  END IF;

  IF helper_oid IS NULL AND (
    NOT has_function_privilege('authenticated', public_oid, 'EXECUTE')
    OR has_function_privilege('anon', public_oid, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'sync_delete_tasks direct RPC ACL drift; review required';
  END IF;

  -- Replays are a no-op only for one of the exact reviewed post-patch bodies.
  IF body_sha256 = ANY (allowed_patched_hashes) THEN
    RETURN;
  END IF;

  old_start_index := position(map_start IN function_source);
  IF old_start_index > 0 THEN
    IF helper_oid IS NOT NULL
      OR NOT (body_sha256 = ANY (allowed_direct_preimage_hashes))
    THEN
      RAISE EXCEPTION 'sync_delete_tasks direct baseline preimage hash changed: %', body_sha256;
    END IF;
    IF position(map_start IN substring(function_source FROM old_start_index + length(map_start))) > 0 THEN
      RAISE EXCEPTION 'sync_delete_tasks baseline filter preimage is ambiguous';
    END IF;
    old_end_index := position(old_end IN substring(function_source FROM old_start_index + length(map_start)));
    IF old_end_index = 0 THEN
      RAISE EXCEPTION 'sync_delete_tasks baseline filter end marker changed; review required';
    END IF;
    old_end_index := old_start_index + length(map_start) + old_end_index + length(old_end) - 2;
    closing_index := position('END IF;' IN substring(function_source FROM old_end_index + 1));
    IF closing_index = 0 THEN
      RAISE EXCEPTION 'sync_delete_tasks baseline filter ending changed; review required';
    END IF;
    closing_end_index := old_end_index + closing_index + length('END IF;') - 1;
    new_function_source := substring(function_source FROM 1 FOR old_start_index - 1)
      || safe_filter
      || substring(function_source FROM closing_end_index + 1);
  ELSE
    IF NOT (
      body_sha256 = ANY (allowed_helper_preimage_hashes)
      OR (helper_oid IS NULL AND body_sha256 = ANY (allowed_direct_preimage_hashes))
    )
      OR position(missing_map_start IN function_source) = 0
      OR position(cast_statement IN function_source) = 0
      OR position(cast_statement IN substring(function_source FROM position(cast_statement IN function_source) + length(cast_statement))) > 0
      OR position('IF v_base_ts IS NULL' IN function_source) = 0
      OR position('IF v_base_ts IS NULL' IN substring(function_source FROM position('IF v_base_ts IS NULL' IN function_source) + length('IF v_base_ts IS NULL'))) > 0
    THEN
      RAISE EXCEPTION 'sync_delete_tasks guarded baseline preimage hash/shape changed: %', body_sha256;
    END IF;
    new_function_source := replace(function_source, cast_statement, safe_cast);
    new_function_source := replace(new_function_source,
      'IF v_base_ts IS NULL', 'IF v_base_ts IS NULL OR NOT isfinite(v_base_ts)');
  END IF;

  IF new_function_source IS NULL OR new_function_source = function_source THEN
    RAISE EXCEPTION 'sync_delete_tasks reviewed baseline patch made no change';
  END IF;
  function_definition := replace(function_definition, function_source, new_function_source);
  EXECUTE function_definition;
END
$task_delete_base_guard$;

COMMENT ON FUNCTION public.sync_delete_tasks(jsonb) IS
  'Each task delete requires a finite, parseable per-task base_updated_at_map value; absent, malformed, non-finite, or stale baselines are skipped and returned in skipped_ids.';
