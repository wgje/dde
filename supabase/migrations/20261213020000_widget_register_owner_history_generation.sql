-- Forward merge: production atomic-generation registration + owner history.
-- Production already carries the explicit-rotate sibling-generation promotion;
-- this forward keeps that behavior and adds owner-scoped host identity so a
-- new account can bind the same installation without erasing prior-owner rows.
-- It is intentionally additive to the frozen 081300/090100 sources; do not
-- replace production with either old body.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

-- Approved preimages are exactly one of:
--   1. one canonical old UNIQUE(device_id, host_instance_id) object (the
--      constraint-backed index is not counted as a second object), or
--   2. the exact canonical owner-scoped unique index, with no old object.
-- Any other unique object, same-name drift, unknown owner, NULL/duplicate
-- candidate, or mixed state aborts before DDL. The preimage row count and ID
-- digest are captured so the postcondition can prove rows and IDs survived.
DO $widget_instance_owner_scope$
DECLARE
  v_table_oid OID := pg_catalog.to_regclass('public.widget_instances');
  v_attnum_id SMALLINT;
  v_attnum_device SMALLINT;
  v_attnum_user SMALLINT;
  v_attnum_host SMALLINT;
  v_old_constraint_count INTEGER := 0;
  v_old_index_count INTEGER := 0;
  v_final_index_count INTEGER := 0;
  v_other_unique_count INTEGER := 0;
  v_old_kind TEXT;
  v_old_name TEXT;
  v_old_def TEXT;
  v_old_index_name TEXT;
  v_old_index_def TEXT;
  v_state TEXT;
  v_duplicate_groups BIGINT := 0;
  v_null_rows BIGINT := 0;
  v_row_count BIGINT := 0;
  v_id_digest TEXT;
  v_register_oid OID := pg_catalog.to_regprocedure('public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)');
BEGIN
  IF v_table_oid IS NULL THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_TABLE_MISSING' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS class_row
    JOIN pg_catalog.pg_roles AS role_row ON role_row.oid = class_row.relowner
    WHERE class_row.oid = v_table_oid AND class_row.relkind = 'r'
      AND role_row.rolname = 'postgres'
  ) THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_TABLE_OWNER_OR_KIND_DRIFT' USING ERRCODE = 'P0001';
  END IF;
  LOCK TABLE public.widget_instances IN SHARE ROW EXCLUSIVE MODE;

  SELECT attribute_row.attnum INTO v_attnum_id
  FROM pg_catalog.pg_attribute AS attribute_row
  WHERE attribute_row.attrelid = v_table_oid AND attribute_row.attname = 'id'
    AND NOT attribute_row.attisdropped AND attribute_row.atttypid = 'uuid'::regtype AND attribute_row.attnotnull;
  SELECT attribute_row.attnum INTO v_attnum_device
  FROM pg_catalog.pg_attribute AS attribute_row
  WHERE attribute_row.attrelid = v_table_oid AND attribute_row.attname = 'device_id'
    AND NOT attribute_row.attisdropped AND attribute_row.atttypid = 'uuid'::regtype AND attribute_row.attnotnull;
  SELECT attribute_row.attnum INTO v_attnum_user
  FROM pg_catalog.pg_attribute AS attribute_row
  WHERE attribute_row.attrelid = v_table_oid AND attribute_row.attname = 'user_id'
    AND NOT attribute_row.attisdropped AND attribute_row.atttypid = 'uuid'::regtype AND attribute_row.attnotnull;
  SELECT attribute_row.attnum INTO v_attnum_host
  FROM pg_catalog.pg_attribute AS attribute_row
  WHERE attribute_row.attrelid = v_table_oid AND attribute_row.attname = 'host_instance_id'
    AND NOT attribute_row.attisdropped AND attribute_row.atttypid = 'text'::regtype AND attribute_row.attnotnull;
  IF v_attnum_id IS NULL OR v_attnum_device IS NULL OR v_attnum_user IS NULL OR v_attnum_host IS NULL THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_REQUIRED_COLUMN_TYPE_OR_NULLABILITY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
    JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = constraint_row.conindid
    WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'p'
      AND constraint_row.conkey = ARRAY[v_attnum_id]::SMALLINT[]
      AND constraint_row.condeferrable = FALSE AND constraint_row.condeferred = FALSE
      AND constraint_row.convalidated AND index_meta.indisunique AND index_meta.indisvalid
      AND index_meta.indisready AND index_meta.indislive AND index_meta.indisprimary
      AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
  ) THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_PRIMARY_KEY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'f'
      AND constraint_row.conkey = ARRAY[v_attnum_device]::SMALLINT[]
      AND constraint_row.confrelid = 'public.widget_devices'::regclass
      AND constraint_row.confdeltype = 'c' AND constraint_row.confupdtype = 'a'
      AND constraint_row.condeferrable = FALSE AND constraint_row.convalidated
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'f'
      AND constraint_row.conkey = ARRAY[v_attnum_user]::SMALLINT[]
      AND constraint_row.confrelid = 'auth.users'::regclass
      AND constraint_row.confdeltype = 'c' AND constraint_row.confupdtype = 'a'
      AND constraint_row.condeferrable = FALSE AND constraint_row.convalidated
  ) THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_FOREIGN_KEY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*), min(constraint_row.conname::TEXT),
         min(pg_catalog.pg_get_constraintdef(constraint_row.oid, TRUE))
  INTO v_old_constraint_count, v_old_name, v_old_def
  FROM pg_catalog.pg_constraint AS constraint_row
  WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'u'
    AND constraint_row.conname = 'widget_instances_device_id_host_instance_id_key';
  IF v_old_constraint_count = 1 THEN
    v_old_kind := 'constraint';
  END IF;
  IF v_old_constraint_count = 1 AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
    JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = constraint_row.conindid
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
    JOIN pg_catalog.pg_class AS table_class ON table_class.oid = constraint_row.conrelid
    JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
    WHERE constraint_row.conrelid = v_table_oid
      AND constraint_row.conname = 'widget_instances_device_id_host_instance_id_key'
      AND constraint_row.conkey = ARRAY[v_attnum_device, v_attnum_host]::SMALLINT[]
      AND constraint_row.condeferrable = FALSE AND constraint_row.condeferred = FALSE
      AND constraint_row.convalidated
      AND pg_catalog.regexp_replace(pg_catalog.pg_get_constraintdef(constraint_row.oid, TRUE), '\s+', ' ', 'g') = 'UNIQUE (device_id, host_instance_id)'
      AND index_meta.indisunique AND index_meta.indisvalid AND index_meta.indisready
      AND index_meta.indislive AND index_meta.indisprimary = FALSE
      AND index_meta.indisexclusion = FALSE AND index_meta.indimmediate
      AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
      AND index_meta.indnkeyatts = 2 AND index_meta.indnatts = 2
      AND access_method.amname = 'btree'
      AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
      AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
          'CREATE UNIQUE INDEX widget_instances_device_id_host_instance_id_key ON public.widget_instances USING btree (device_id, host_instance_id)'
  ) THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_OLD_CONSTRAINT_SHAPE_DRIFT name=% definition=%',
      v_old_name, v_old_def USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*), min(index_class.relname::TEXT),
         min(pg_catalog.pg_get_indexdef(index_meta.indexrelid))
  INTO v_old_index_count, v_old_index_name, v_old_index_def
  FROM pg_catalog.pg_index AS index_meta
  JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
  WHERE index_meta.indrelid = v_table_oid AND index_meta.indisunique
    AND index_class.relname = 'widget_instances_device_id_host_instance_id_key'
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = v_table_oid AND constraint_row.conindid = index_meta.indexrelid
    );
  IF v_old_index_count = 1 THEN
    -- A standalone old index is the preimage; keep its own name/definition.
    v_old_kind := 'index';
    v_old_name := v_old_index_name;
    v_old_def := v_old_index_def;
  ELSIF v_old_constraint_count = 1 THEN
    -- The COUNT above nulls the constraint aliases; restore the validated
    -- constraint identity before the DROP.
    SELECT constraint_row.conname::TEXT,
           pg_catalog.pg_get_constraintdef(constraint_row.oid, TRUE)
    INTO v_old_name, v_old_def
    FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = v_table_oid
      AND constraint_row.contype = 'u'
      AND constraint_row.conname = 'widget_instances_device_id_host_instance_id_key';
    v_old_kind := 'constraint';
  END IF;
  IF v_old_index_count = 1 AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS index_meta
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
    JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
    JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
    WHERE index_meta.indrelid = v_table_oid
      AND index_meta.indisunique AND index_meta.indisvalid AND index_meta.indisready
      AND index_meta.indislive AND index_meta.indisprimary = FALSE
      AND index_meta.indisexclusion = FALSE AND index_meta.indimmediate
      AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
      AND index_meta.indnkeyatts = 2 AND index_meta.indnatts = 2
      AND access_method.amname = 'btree'
      AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
      AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
          'CREATE UNIQUE INDEX widget_instances_device_id_host_instance_id_key ON public.widget_instances USING btree (device_id, host_instance_id)'
      AND (
        SELECT pg_catalog.array_agg(attribute_row.attname::TEXT ORDER BY key_row.ord)
        FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_row(attnum, ord)
        JOIN pg_catalog.pg_attribute AS attribute_row
          ON attribute_row.attrelid = index_meta.indrelid AND attribute_row.attnum = key_row.attnum
      ) = ARRAY['device_id', 'host_instance_id']::TEXT[]
  ) THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_OLD_INDEX_SHAPE_DRIFT name=% definition=%',
      v_old_index_name, v_old_index_def USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_final_index_count
  FROM pg_catalog.pg_index AS index_meta
  JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
  WHERE index_meta.indrelid = v_table_oid AND index_meta.indisunique
    AND index_class.relname = 'widget_instances_device_owner_host_key';
  IF v_final_index_count = 1 AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS index_meta
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
    JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
    JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
    WHERE index_meta.indrelid = v_table_oid
      AND index_meta.indisunique AND index_meta.indisvalid AND index_meta.indisready
      AND index_meta.indislive AND index_meta.indisprimary = FALSE
      AND index_meta.indisexclusion = FALSE AND index_meta.indimmediate
      AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
      AND index_meta.indnkeyatts = 3 AND index_meta.indnatts = 3
      AND access_method.amname = 'btree'
      AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
      AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
          'CREATE UNIQUE INDEX widget_instances_device_owner_host_key ON public.widget_instances USING btree (device_id, user_id, host_instance_id)'
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.conindid = index_meta.indexrelid
      )
      AND (
        SELECT pg_catalog.array_agg(attribute_row.attname::TEXT ORDER BY key_row.ord)
        FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_row(attnum, ord)
        JOIN pg_catalog.pg_attribute AS attribute_row
          ON attribute_row.attrelid = index_meta.indrelid AND attribute_row.attnum = key_row.attnum
      ) = ARRAY['device_id', 'user_id', 'host_instance_id']::TEXT[]
  ) THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_FINAL_INDEX_SHAPE_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  IF pg_catalog.to_regclass('public.widget_instances_device_id_host_instance_id_key') IS NOT NULL
    AND v_old_constraint_count + v_old_index_count = 0 THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_OLD_NAME_DRIFT' USING ERRCODE = 'P0001';
  END IF;
  IF pg_catalog.to_regclass('public.widget_instances_device_owner_host_key') IS NOT NULL
    AND v_final_index_count = 0 THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_FINAL_NAME_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_other_unique_count FROM (
    SELECT constraint_row.oid::TEXT AS object_id FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'u'
      AND constraint_row.conname <> 'widget_instances_device_id_host_instance_id_key'
    UNION ALL
    SELECT index_meta.indexrelid::TEXT FROM pg_catalog.pg_index AS index_meta
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
    WHERE index_meta.indrelid = v_table_oid AND index_meta.indisunique AND NOT index_meta.indisprimary
      AND index_class.relname NOT IN ('widget_instances_device_owner_host_key', 'widget_instances_device_id_host_instance_id_key')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.conindid = index_meta.indexrelid
      )
  ) AS other_unique;
  IF v_other_unique_count <> 0 OR v_old_constraint_count > 1 OR v_old_index_count > 1
    OR v_final_index_count > 1
    OR (v_old_constraint_count + v_old_index_count + v_final_index_count) > 1
  THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_UNIQUE_OBJECT_COUNT old_constraints=% old_indexes=% final_indexes=% other=%',
      v_old_constraint_count, v_old_index_count, v_final_index_count, v_other_unique_count USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_duplicate_groups FROM (
    SELECT 1 FROM public.widget_instances
    GROUP BY device_id, user_id, host_instance_id HAVING count(*) > 1
  ) AS duplicate_candidate;
  SELECT count(*) INTO v_null_rows FROM public.widget_instances
  WHERE device_id IS NULL OR user_id IS NULL OR host_instance_id IS NULL;
  IF v_duplicate_groups <> 0 OR v_null_rows <> 0 THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_DUPLICATE_OR_NULL_CANDIDATE duplicate_groups=% null_rows=%',
      v_duplicate_groups, v_null_rows USING ERRCODE = 'P0001';
  END IF;

  IF v_old_constraint_count + v_old_index_count = 1 AND v_final_index_count = 0 THEN
    v_state := 'pre';
  ELSIF v_old_constraint_count + v_old_index_count = 0 AND v_final_index_count = 1 THEN
    v_state := 'post';
  ELSE
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_PREIMAGE_NOT_APPROVED old_constraints=% old_indexes=% final_indexes=%',
      v_old_constraint_count, v_old_index_count, v_final_index_count USING ERRCODE = 'P0001';
  END IF;

  IF v_register_oid IS NULL
    OR (SELECT count(*) FROM pg_catalog.pg_proc AS function_row
        JOIN pg_catalog.pg_namespace AS namespace_row ON namespace_row.oid = function_row.pronamespace
        WHERE namespace_row.nspname = 'public' AND function_row.proname = 'apply_widget_register_binding') <> 1
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS function_row
      WHERE function_row.oid = v_register_oid
        AND function_row.proowner = 'postgres'::regrole AND function_row.prosecdef
        AND function_row.proconfig = ARRAY['search_path=""']::TEXT[]
        AND function_row.prorettype = 'jsonb'::regtype AND function_row.prokind = 'f'
        AND function_row.pronargdefaults = 1
        AND function_row.proargnames = ARRAY['p_user_id', 'p_device_patch', 'p_observed_device', 'p_instance']::TEXT[]
        AND pg_catalog.has_function_privilege('service_role', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('anon', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('authenticated', function_row.oid, 'EXECUTE')
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.aclexplode(COALESCE(function_row.proacl, pg_catalog.acldefault('f', function_row.proowner))) AS acl
          WHERE acl.grantee NOT IN (function_row.proowner, 'service_role'::regrole) OR acl.grantee = 0
        )
    )
  THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_REGISTER_AUTHORITY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  -- Exact reviewed preimages only. Marker text alone is not authority:
  -- production atomic-generation (edb43840...), the reviewed owner-history
  -- source (e8b5a27f...), or this migration's own final body (e0d1375a...).
  -- The old 081300 body (10a45f0a...) and any spoof are rejected.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
    WHERE function_row.oid = v_register_oid
      AND pg_catalog.md5(function_row.prosrc) = ANY (ARRAY[
        'edb43840d1db3e7705785097f6649429',
        'e8b5a27ff8881e6644b72866fc93b0a8',
        'e0d1375ac51960053cb2b62c66899c7f'
      ]::TEXT[])
      AND (function_row.prosrc LIKE '%v_sibling_promotion_eligible%'
        OR function_row.prosrc LIKE '%v_owner_changed%')
  ) THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_PREIMAGE_UNRECOGNIZED' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*), pg_catalog.md5(COALESCE(pg_catalog.string_agg(id::TEXT, ',' ORDER BY id), ''))
  INTO v_row_count, v_id_digest FROM public.widget_instances;

  DROP TABLE IF EXISTS pg_temp.r160_widget_owner_scope_preimage;
  CREATE TEMP TABLE pg_temp.r160_widget_owner_scope_preimage (
    state TEXT NOT NULL, old_kind TEXT, old_name TEXT, old_def TEXT,
    row_count BIGINT NOT NULL, id_digest TEXT NOT NULL
  ) ON COMMIT DROP;
  INSERT INTO pg_temp.r160_widget_owner_scope_preimage
  VALUES (v_state, v_old_kind, v_old_name, v_old_def, v_row_count, v_id_digest);

  RAISE NOTICE 'WIDGET_OWNER_SCOPE_PREIMAGE state=% old_kind=% old_name=% rows=% id_digest=%',
    v_state, v_old_kind, v_old_name, v_row_count, v_id_digest;

  IF v_state = 'pre' THEN
    IF v_old_kind = 'constraint' THEN
      EXECUTE pg_catalog.format('ALTER TABLE public.widget_instances DROP CONSTRAINT %I', v_old_name);
    ELSE
      EXECUTE pg_catalog.format('DROP INDEX public.%I', v_old_name);
    END IF;
    EXECUTE 'CREATE UNIQUE INDEX widget_instances_device_owner_host_key ON public.widget_instances (device_id, user_id, host_instance_id)';
  END IF;
END
$widget_instance_owner_scope$;

CREATE OR REPLACE FUNCTION public.apply_widget_register_binding(
  p_user_id UUID,
  p_device_patch JSONB,
  p_observed_device JSONB,
  p_instance JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $apply_widget_register_binding$
DECLARE
  v_now TIMESTAMPTZ;
  v_action TEXT;
  v_device_id UUID;
  v_platform TEXT;
  v_installation_id TEXT;
  v_secret_hash TEXT;
  v_token_hash TEXT;
  v_patch_generation INTEGER;
  v_expires_at TIMESTAMPTZ;
  v_push_token TEXT;
  v_push_token_present BOOLEAN;
  v_capabilities JSONB;
  v_last_bound_user_hash TEXT;
  v_observed_id UUID;
  v_observed_user_id UUID;
  v_observed_platform TEXT;
  v_observed_installation_id TEXT;
  v_observed_generation INTEGER;
  v_observed_token_hash TEXT;
  v_observed_secret_hash TEXT;
  v_observed_revoked_at TIMESTAMPTZ;
  v_observed_expires_at TIMESTAMPTZ;
  v_instance_id UUID;
  v_instance_host_instance_id TEXT;
  v_instance_size_bucket TEXT;
  v_instance_config_scope TEXT;
  v_instance_privacy_mode TEXT;
  v_instance_generation INTEGER;
  v_device public.widget_devices%ROWTYPE;
  v_installation_owner public.widget_devices%ROWTYPE;
  v_instance public.widget_instances%ROWTYPE;
  v_instance_found BOOLEAN;
  v_device_found BOOLEAN;
  v_generation INTEGER;
  v_previous_generation INTEGER;
  v_sibling_promotion_eligible BOOLEAN := FALSE;
  v_previous_owner_id UUID;
  v_owner_changed BOOLEAN := FALSE;
  v_instance_by_id public.widget_instances%ROWTYPE;
  v_instance_id_result UUID;
  v_keys TEXT[];
  v_allowed TEXT[];
BEGIN
  v_now := pg_catalog.clock_timestamp();
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_OWNER' USING ERRCODE = '22023';
  END IF;
  IF p_device_patch IS NULL OR pg_catalog.jsonb_typeof(p_device_patch) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_DEVICE_PATCH' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.array_agg(key) INTO v_keys FROM pg_catalog.jsonb_object_keys(p_device_patch) AS key;
  v_allowed := ARRAY[
    'action','id','user_id','platform','installation_id','secret_hash','token_hash',
    'capabilities','binding_generation','expires_at','last_bound_user_hash','push_token'
  ];
  IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_keys) AS key WHERE key <> ALL(v_allowed)) THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_UNKNOWN_DEVICE_FIELD' USING ERRCODE = '22023';
  END IF;

  v_action := p_device_patch->>'action';
  IF v_action IS NULL OR v_action NOT IN ('register', 'rotate') THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_ACTION' USING ERRCODE = '22023';
  END IF;
  IF NULLIF(p_device_patch->>'user_id', '')::UUID IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_OWNER_PATCH_MISMATCH' USING ERRCODE = '22023';
  END IF;
  IF NOT (p_device_patch ? 'binding_generation') THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_PATCH_GENERATION_REQUIRED' USING ERRCODE = '22023';
  END IF;

  v_device_id := NULLIF(p_device_patch->>'id', '')::UUID;
  v_platform := NULLIF(p_device_patch->>'platform', '');
  v_installation_id := NULLIF(p_device_patch->>'installation_id', '');
  v_secret_hash := NULLIF(p_device_patch->>'secret_hash', '');
  v_token_hash := NULLIF(p_device_patch->>'token_hash', '');
  v_patch_generation := NULLIF(p_device_patch->>'binding_generation', '')::INTEGER;
  v_expires_at := NULLIF(p_device_patch->>'expires_at', '')::TIMESTAMPTZ;
  v_capabilities := p_device_patch->'capabilities';
  v_last_bound_user_hash := NULLIF(p_device_patch->>'last_bound_user_hash', '');
  v_push_token_present := p_device_patch ? 'push_token';
  v_push_token := p_device_patch->>'push_token';

  IF v_device_id IS NULL OR v_platform IS DISTINCT FROM 'android-widget'
    OR v_installation_id IS NULL OR pg_catalog.length(v_installation_id) > 128
    OR v_secret_hash IS NULL OR v_secret_hash !~ '^[0-9a-f]{64}$'
    OR v_token_hash IS NULL OR v_token_hash !~ '^[0-9a-f]{64}$'
    OR v_patch_generation IS NULL OR v_patch_generation < 1
    OR v_expires_at IS NULL OR v_expires_at <= v_now
    OR v_capabilities IS NULL OR pg_catalog.jsonb_typeof(v_capabilities) IS DISTINCT FROM 'object'
    OR v_last_bound_user_hash IS NULL OR v_last_bound_user_hash !~ '^[0-9a-f]{64}$'
  THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_DEVICE_FIELDS' USING ERRCODE = '22023';
  END IF;
  IF v_push_token_present AND v_push_token IS NOT NULL
    AND (pg_catalog.length(v_push_token) = 0 OR pg_catalog.length(v_push_token) > 4096)
  THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_PUSH_TOKEN' USING ERRCODE = '22023';
  END IF;

  IF p_instance IS NOT NULL THEN
    IF pg_catalog.jsonb_typeof(p_instance) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_INSTANCE' USING ERRCODE = '22023';
    END IF;
    SELECT pg_catalog.array_agg(key) INTO v_keys FROM pg_catalog.jsonb_object_keys(p_instance) AS key;
    v_allowed := ARRAY['id','host_instance_id','size_bucket','config_scope','privacy_mode','binding_generation'];
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_keys) AS key WHERE key <> ALL(v_allowed)) THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_UNKNOWN_INSTANCE_FIELD' USING ERRCODE = '22023';
    END IF;
    IF NOT (p_instance ? 'id')
      OR NOT (p_instance ? 'host_instance_id')
      OR NOT (p_instance ? 'size_bucket')
      OR NOT (p_instance ? 'config_scope')
      OR NOT (p_instance ? 'privacy_mode')
      OR NOT (p_instance ? 'binding_generation')
    THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INCOMPLETE_INSTANCE' USING ERRCODE = '22023';
    END IF;
    v_instance_id := NULLIF(p_instance->>'id', '')::UUID;
    v_instance_host_instance_id := NULLIF(p_instance->>'host_instance_id', '');
    v_instance_size_bucket := NULLIF(p_instance->>'size_bucket', '');
    v_instance_config_scope := NULLIF(p_instance->>'config_scope', '');
    v_instance_privacy_mode := NULLIF(p_instance->>'privacy_mode', '');
    v_instance_generation := NULLIF(p_instance->>'binding_generation', '')::INTEGER;
    IF v_instance_id IS NULL
      OR v_instance_host_instance_id IS NULL OR pg_catalog.length(v_instance_host_instance_id) > 128
      OR v_instance_size_bucket IS NULL OR pg_catalog.length(v_instance_size_bucket) > 32
      OR v_instance_config_scope IS DISTINCT FROM 'global-summary'
      OR v_instance_privacy_mode IS DISTINCT FROM 'minimal'
      OR v_instance_generation IS NULL OR v_instance_generation < 1
    THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_INSTANCE_FIELDS' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF p_observed_device IS NOT NULL THEN
    IF pg_catalog.jsonb_typeof(p_observed_device) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INVALID_OBSERVED_DEVICE' USING ERRCODE = '22023';
    END IF;
    SELECT pg_catalog.array_agg(key) INTO v_keys FROM pg_catalog.jsonb_object_keys(p_observed_device) AS key;
    v_allowed := ARRAY[
      'id','user_id','platform','installation_id','binding_generation','token_hash',
      'secret_hash','revoked_at','expires_at'
    ];
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_keys) AS key WHERE key <> ALL(v_allowed)) THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_UNKNOWN_OBSERVED_FIELD' USING ERRCODE = '22023';
    END IF;
    IF NOT (p_observed_device ? 'id')
      OR NOT (p_observed_device ? 'user_id')
      OR NOT (p_observed_device ? 'platform')
      OR NOT (p_observed_device ? 'installation_id')
      OR NOT (p_observed_device ? 'binding_generation')
      OR NOT (p_observed_device ? 'token_hash')
      OR NOT (p_observed_device ? 'secret_hash')
      OR NOT (p_observed_device ? 'revoked_at')
      OR NOT (p_observed_device ? 'expires_at')
    THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INCOMPLETE_OBSERVED_DEVICE' USING ERRCODE = '22023';
    END IF;
    v_observed_id := NULLIF(p_observed_device->>'id', '')::UUID;
    v_observed_user_id := NULLIF(p_observed_device->>'user_id', '')::UUID;
    v_observed_platform := NULLIF(p_observed_device->>'platform', '');
    v_observed_installation_id := NULLIF(p_observed_device->>'installation_id', '');
    v_observed_generation := NULLIF(p_observed_device->>'binding_generation', '')::INTEGER;
    v_observed_token_hash := NULLIF(p_observed_device->>'token_hash', '');
    v_observed_secret_hash := NULLIF(p_observed_device->>'secret_hash', '');
    v_observed_revoked_at := NULLIF(p_observed_device->>'revoked_at', '')::TIMESTAMPTZ;
    v_observed_expires_at := NULLIF(p_observed_device->>'expires_at', '')::TIMESTAMPTZ;
    IF v_observed_id IS NULL OR v_observed_user_id IS NULL
      OR v_observed_generation IS NULL OR v_observed_generation < 1
      OR v_observed_installation_id IS NULL OR v_observed_platform IS NULL
      OR v_observed_secret_hash IS NULL OR v_observed_expires_at IS NULL
    THEN
      RAISE EXCEPTION 'WIDGET_REGISTER_INCOMPLETE_OBSERVED_DEVICE' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Global lock order: installation namespace -> device namespace -> rows.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-installation:' || v_platform || ':' || v_installation_id, 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-device:' || v_device_id::TEXT, 0)
  );

  SELECT devices.* INTO v_installation_owner
  FROM public.widget_devices AS devices
  WHERE devices.platform = v_platform AND devices.installation_id = v_installation_id
  FOR UPDATE;
  IF v_installation_owner.id IS NOT NULL AND v_installation_owner.id IS DISTINCT FROM v_device_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTALLATION_IDENTITY_CONFLICT',
      'error', 'installationId is already bound to a different device'
    );
  END IF;

  SELECT devices.* INTO v_device
  FROM public.widget_devices AS devices
  WHERE devices.id = v_device_id
  FOR UPDATE;
  v_device_found := FOUND;

  -- Row-lock waits can consume the patch TTL after the advisory locks. The
  -- clock is refreshed only now, and FOUND above is preserved separately.
  v_now := pg_catalog.clock_timestamp();
  IF v_expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_PATCH_EXPIRED',
      'error', 'Widget registration patch expired while waiting for its identity row lock'
    );
  END IF;

  IF v_device_found THEN
    IF p_observed_device IS NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_STALE',
        'error', 'Existing device requires an observed generation and identity'
      );
    END IF;
    IF v_device.id IS DISTINCT FROM v_observed_id
      OR v_device.user_id IS DISTINCT FROM v_observed_user_id
      OR v_device.platform IS DISTINCT FROM v_observed_platform
      OR v_device.installation_id IS DISTINCT FROM v_observed_installation_id
      OR v_device.binding_generation IS DISTINCT FROM v_observed_generation
      OR v_device.token_hash IS DISTINCT FROM v_observed_token_hash
      OR v_device.secret_hash IS DISTINCT FROM v_observed_secret_hash
      OR v_device.revoked_at IS DISTINCT FROM v_observed_revoked_at
      OR v_device.expires_at IS DISTINCT FROM v_observed_expires_at
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_STALE',
        'error', 'Observed widget device identity is stale'
      );
    END IF;
    IF v_device.platform IS DISTINCT FROM v_platform
      OR v_device.installation_id IS DISTINCT FROM v_installation_id
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTALLATION_IDENTITY_CONFLICT',
        'error', 'Patch installation identity does not match the locked device'
      );
    END IF;
    IF v_device.user_id IS DISTINCT FROM p_user_id
      AND v_device.secret_hash IS DISTINCT FROM v_secret_hash
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_OWNER_CONFLICT',
        'error', 'Observed device belongs to another owner without matching secret proof'
      );
    END IF;

    v_previous_generation := v_device.binding_generation;
    v_sibling_promotion_eligible :=
      v_device.user_id = p_user_id
      AND v_device.revoked_at IS NULL
      AND v_device.expires_at > v_now
      AND v_secret_hash = v_device.secret_hash;
    v_previous_owner_id := v_device.user_id;
    v_owner_changed := v_device.user_id IS DISTINCT FROM p_user_id;

    IF v_action = 'rotate' THEN
      v_generation := v_device.binding_generation + 1;
    ELSE
      IF v_device.user_id IS DISTINCT FROM p_user_id
        OR v_device.secret_hash IS DISTINCT FROM v_secret_hash
        OR v_device.revoked_at IS NOT NULL
        OR v_device.expires_at <= v_now
      THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_ROTATION_REQUIRED',
          'error', 'Register requires rotation for owner, secret, revocation or expiry evidence'
        );
      END IF;
      v_generation := v_device.binding_generation;
    END IF;
  ELSE
    IF p_observed_device IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_STALE',
        'error', 'Observed device no longer exists'
      );
    END IF;
    v_generation := 1;
  END IF;

  IF v_generation < 1 OR v_generation > 2147483647 THEN
    RAISE EXCEPTION 'WIDGET_REGISTER_GENERATION_OVERFLOW' USING ERRCODE = '22023';
  END IF;
  IF v_patch_generation IS DISTINCT FROM v_generation THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_DEVICE_GENERATION_CONFLICT',
      'error', 'Patch generation does not match the action-derived generation'
    );
  END IF;
  IF v_instance_generation IS NOT NULL AND v_instance_generation IS DISTINCT FROM v_generation THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTANCE_GENERATION_MISMATCH',
      'error', 'Instance generation does not match device generation'
    );
  END IF;

  IF v_device.id IS NOT NULL AND p_instance IS NOT NULL THEN
    SELECT instances.* INTO v_instance
    FROM public.widget_instances AS instances
    WHERE instances.device_id = v_device_id
      AND instances.host_instance_id = v_instance_host_instance_id
      AND instances.user_id = p_user_id
    FOR UPDATE;
    v_instance_found := FOUND;
    IF v_instance_found AND v_instance.id IS DISTINCT FROM v_instance_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTANCE_IDENTITY_CONFLICT',
        'error', 'hostInstanceId is already bound to a different instance id'
      );
    END IF;

    SELECT instances.* INTO v_instance_by_id
    FROM public.widget_instances AS instances
    WHERE instances.id = v_instance_id
    FOR UPDATE;
    IF v_instance_by_id.id IS NOT NULL AND NOT (
      v_instance_by_id.device_id = v_device_id
      AND v_instance_by_id.user_id = p_user_id
      AND v_instance_by_id.host_instance_id = v_instance_host_instance_id
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_INSTANCE_IDENTITY_CONFLICT',
        'error', 'instance id is already bound to a different owner, device, or host instance'
      );
    END IF;
  END IF;

  IF v_device.id IS NULL THEN
    INSERT INTO public.widget_devices (
      id, user_id, platform, installation_id, push_token, push_token_updated_at,
      secret_hash, token_hash, capabilities, binding_generation, expires_at,
      last_seen_at, last_bound_user_hash, revoked_at, revoke_reason, updated_at
    ) VALUES (
      v_device_id, p_user_id, v_platform, v_installation_id, v_push_token,
      CASE WHEN v_push_token_present THEN v_now ELSE NULL END, v_secret_hash,
      v_token_hash, v_capabilities, v_generation, v_expires_at, v_now,
      v_last_bound_user_hash, NULL, NULL, v_now
    ) RETURNING * INTO v_device;
  ELSE
    UPDATE public.widget_devices AS devices
    SET user_id = p_user_id,
        secret_hash = v_secret_hash,
        token_hash = v_token_hash,
        capabilities = v_capabilities,
        binding_generation = v_generation,
        expires_at = v_expires_at,
        last_seen_at = v_now,
        last_bound_user_hash = v_last_bound_user_hash,
        revoked_at = NULL,
        revoke_reason = NULL,
        push_token = CASE WHEN v_push_token_present THEN v_push_token ELSE devices.push_token END,
        push_token_updated_at = CASE WHEN v_push_token_present THEN v_now ELSE devices.push_token_updated_at END,
        updated_at = v_now
    WHERE devices.id = v_device_id
    RETURNING * INTO v_device;
  END IF;

  -- Explicit rotate only: promote active same-owner siblings from the exact
  -- previous generation. The prior device binding must have been active
  -- (unrevoked and unexpired). Require the caller's submitted secret to
  -- match the locked device and the owner to remain the same. Reviving or
  -- replacing a device binding never promotes sibling instances.
  IF v_action = 'rotate' AND v_device_found AND v_sibling_promotion_eligible THEN
    UPDATE public.widget_instances AS instances
    SET binding_generation = v_generation,
        updated_at = v_now
    WHERE instances.device_id = v_device_id
      AND instances.user_id = p_user_id
      AND instances.platform = v_platform
      AND instances.uninstalled_at IS NULL
      AND instances.binding_generation = v_previous_generation
      AND (v_instance_id IS NULL OR instances.id <> v_instance_id);
  END IF;

  -- Owner transfer retires only the previous owner's active instances. The
  -- owner-scoped host identity remains independent, so the new owner can bind
  -- the same hostInstanceId without overwriting prior-owner history.
  IF v_owner_changed THEN
    UPDATE public.widget_instances AS instances
    SET uninstalled_at = COALESCE(instances.uninstalled_at, v_now),
        updated_at = v_now
    WHERE instances.device_id = v_device_id
      AND instances.user_id = v_previous_owner_id
      AND instances.uninstalled_at IS NULL;
  END IF;

  IF p_instance IS NOT NULL THEN
    SELECT instances.* INTO v_instance
    FROM public.widget_instances AS instances
    WHERE instances.device_id = v_device_id
      AND instances.host_instance_id = v_instance_host_instance_id
      AND instances.user_id = p_user_id
    FOR UPDATE;
    v_instance_found := FOUND;
    IF v_instance_found THEN
      IF v_instance.id IS DISTINCT FROM v_instance_id THEN
        RAISE EXCEPTION 'WIDGET_INSTANCE_IDENTITY_CONFLICT' USING ERRCODE = '23505';
      END IF;
      UPDATE public.widget_instances AS instances
      SET user_id = p_user_id,
          platform = v_platform,
          size_bucket = v_instance_size_bucket,
          config_scope = v_instance_config_scope,
          privacy_mode = v_instance_privacy_mode,
          binding_generation = v_generation,
          installed_at = v_now,
          last_seen_at = v_now,
          uninstalled_at = NULL,
          updated_at = v_now
      WHERE instances.device_id = v_device_id
        AND instances.host_instance_id = v_instance_host_instance_id
        AND instances.user_id = p_user_id
      RETURNING * INTO v_instance;
    ELSE
      INSERT INTO public.widget_instances (
        id, device_id, user_id, platform, host_instance_id, size_bucket,
        config_scope, privacy_mode, binding_generation, installed_at, last_seen_at,
        uninstalled_at, updated_at
      ) VALUES (
        v_instance_id, v_device_id, p_user_id, v_platform, v_instance_host_instance_id,
        v_instance_size_bucket, v_instance_config_scope, v_instance_privacy_mode,
        v_generation, v_now, v_now, NULL, v_now
      ) RETURNING * INTO v_instance;
    END IF;
    v_instance_id_result := v_instance.id;
  ELSE
    v_instance_id_result := NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'device_id', v_device.id,
    'binding_generation', v_device.binding_generation,
    'instance_id', v_instance_id_result
  );
END;
$apply_widget_register_binding$;

ALTER FUNCTION public.apply_widget_register_binding(UUID, JSONB, JSONB, JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.apply_widget_register_binding(UUID, JSONB, JSONB, JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_register_binding(UUID, JSONB, JSONB, JSONB) TO service_role;
COMMENT ON FUNCTION public.apply_widget_register_binding(UUID, JSONB, JSONB, JSONB) IS
  'Atomically CASes widget device identity and upserts its instance; owner changes retain and retire prior-owner instances while owner-scoped host identity stays unique.';


-- Postcondition: exact final index present, canonical old object absent, no
-- other unique object, rows/IDs preserved, and the RPC retains its reviewed
-- signature, owner, search_path, and service_role-only authority.
DO $widget_instance_owner_scope_postcondition$
DECLARE
  v_preimage RECORD;
  v_table_oid OID := 'public.widget_instances'::regclass;
  v_final_index_oid OID := pg_catalog.to_regclass('public.widget_instances_device_owner_host_key');
  v_old_constraint_count INTEGER := 0;
  v_old_index_count INTEGER := 0;
  v_final_index_count INTEGER := 0;
  v_other_unique_count INTEGER := 0;
  v_duplicate_groups BIGINT := 0;
  v_row_count BIGINT := 0;
  v_id_digest TEXT;
  v_register_oid OID := pg_catalog.to_regprocedure('public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)');
BEGIN
  SELECT * INTO v_preimage FROM pg_temp.r160_widget_owner_scope_preimage;
  IF v_preimage.state IS NULL THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_PREIMAGE_MISSING' USING ERRCODE = 'P0001';
  END IF;

  IF v_final_index_oid IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS index_meta
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
    JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
    JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
    WHERE index_meta.indexrelid = v_final_index_oid AND index_meta.indrelid = v_table_oid
      AND index_meta.indisunique AND index_meta.indisvalid AND index_meta.indisready
      AND index_meta.indislive AND index_meta.indisprimary = FALSE
      AND index_meta.indisexclusion = FALSE AND index_meta.indimmediate
      AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
      AND index_meta.indnkeyatts = 3 AND index_meta.indnatts = 3
      AND access_method.amname = 'btree'
      AND index_class.relowner = 'postgres'::regrole
      AND table_class.relowner = 'postgres'::regrole
      AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
          'CREATE UNIQUE INDEX widget_instances_device_owner_host_key ON public.widget_instances USING btree (device_id, user_id, host_instance_id)'
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.conindid = index_meta.indexrelid
      )
      AND (
        SELECT pg_catalog.array_agg(attribute_row.attname::TEXT ORDER BY key_row.ord)
        FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_row(attnum, ord)
        JOIN pg_catalog.pg_attribute AS attribute_row
          ON attribute_row.attrelid = index_meta.indrelid AND attribute_row.attnum = key_row.attnum
      ) = ARRAY['device_id', 'user_id', 'host_instance_id']::TEXT[]
  ) THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_FINAL_INDEX_MISSING_OR_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_old_constraint_count FROM pg_catalog.pg_constraint AS constraint_row
  WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'u'
    AND constraint_row.conname = 'widget_instances_device_id_host_instance_id_key';
  SELECT count(*) INTO v_old_index_count FROM pg_catalog.pg_index AS index_meta
  JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
  WHERE index_meta.indrelid = v_table_oid
    AND index_class.relname = 'widget_instances_device_id_host_instance_id_key'
    AND index_meta.indisunique
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = v_table_oid AND constraint_row.conindid = index_meta.indexrelid
    );
  IF v_old_constraint_count <> 0 OR v_old_index_count <> 0 THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_OLD_UNIQUE_OBJECT_REMAINS old_constraints=% old_indexes=%',
      v_old_constraint_count, v_old_index_count USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_final_index_count FROM pg_catalog.pg_index AS index_meta
  JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
  WHERE index_meta.indrelid = v_table_oid
    AND index_class.relname = 'widget_instances_device_owner_host_key' AND index_meta.indisunique;
  IF v_final_index_count <> 1 THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_FINAL_INDEX_COUNT=%', v_final_index_count USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_other_unique_count FROM (
    SELECT constraint_row.oid::TEXT AS object_id FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'u'
      AND constraint_row.conname <> 'widget_instances_device_id_host_instance_id_key'
    UNION ALL
    SELECT index_meta.indexrelid::TEXT FROM pg_catalog.pg_index AS index_meta
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
    WHERE index_meta.indrelid = v_table_oid AND index_meta.indisunique AND NOT index_meta.indisprimary
      AND index_class.relname NOT IN ('widget_instances_device_owner_host_key', 'widget_instances_device_id_host_instance_id_key')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.conindid = index_meta.indexrelid
      )
  ) AS other_unique;
  IF v_other_unique_count <> 0 THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_OTHER_UNIQUE_OBJECT_COUNT=%', v_other_unique_count USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_duplicate_groups FROM (
    SELECT 1 FROM public.widget_instances
    GROUP BY device_id, user_id, host_instance_id HAVING count(*) > 1
  ) AS duplicate_candidate;
  IF v_duplicate_groups <> 0 THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_POST_DUPLICATE_GROUPS=%', v_duplicate_groups USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*), pg_catalog.md5(COALESCE(pg_catalog.string_agg(id::TEXT, ',' ORDER BY id), ''))
  INTO v_row_count, v_id_digest FROM public.widget_instances;
  IF v_row_count <> v_preimage.row_count OR v_id_digest IS DISTINCT FROM v_preimage.id_digest THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_ROWS_OR_IDS_CHANGED before_rows=% before_digest=% after_rows=% after_digest=%',
      v_preimage.row_count, v_preimage.id_digest, v_row_count, v_id_digest USING ERRCODE = 'P0001';
  END IF;

  IF v_register_oid IS NULL
    OR (SELECT count(*) FROM pg_catalog.pg_proc AS function_row
        JOIN pg_catalog.pg_namespace AS namespace_row ON namespace_row.oid = function_row.pronamespace
        WHERE namespace_row.nspname = 'public' AND function_row.proname = 'apply_widget_register_binding') <> 1
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS function_row
      WHERE function_row.oid = v_register_oid
        AND function_row.proowner = 'postgres'::regrole AND function_row.prosecdef
        AND function_row.proconfig = ARRAY['search_path=""']::TEXT[]
        AND function_row.prorettype = 'jsonb'::regtype AND function_row.prokind = 'f'
        AND function_row.pronargdefaults = 1
        AND function_row.proargnames = ARRAY['p_user_id', 'p_device_patch', 'p_observed_device', 'p_instance']::TEXT[]
        AND pg_catalog.has_function_privilege('service_role', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('anon', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('authenticated', function_row.oid, 'EXECUTE')
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.aclexplode(COALESCE(function_row.proacl, pg_catalog.acldefault('f', function_row.proowner))) AS acl
          WHERE acl.grantee NOT IN (function_row.proowner, 'service_role'::regrole) OR acl.grantee = 0
        )
    )
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS function_row
      WHERE function_row.oid = v_register_oid
        AND pg_catalog.md5(function_row.prosrc) = 'e0d1375ac51960053cb2b62c66899c7f'
        AND function_row.prosrc LIKE '%v_sibling_promotion_eligible%'
        AND function_row.prosrc LIKE '%v_owner_changed%'
    )
  THEN
    RAISE EXCEPTION 'WIDGET_OWNER_SCOPE_POST_REGISTER_AUTHORITY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  RAISE NOTICE 'WIDGET_OWNER_SCOPE_POSTCONDITION rows=% id_digest=% final_index=%',
    v_row_count, v_id_digest, v_final_index_oid;
END
$widget_instance_owner_scope_postcondition$;

COMMIT;
