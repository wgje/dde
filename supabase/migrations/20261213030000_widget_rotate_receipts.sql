-- Explicit widget rotate idempotency receipt.
-- The existing apply_widget_register_binding RPC remains the only device/instance
-- CAS writer. This wrapper adds an operation receipt and replay validation.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

-- Approved receipt-table states are only: absent, or the exact reviewed
-- shape below. A same-name view, wrong column/type/default/nullability, extra
-- index, widened ACL, disabled RLS, policy, trigger, or foreign-key drift
-- aborts before CREATE TABLE / CREATE INDEX / ALTER TABLE.
DO $widget_rotate_receipts_precondition$
DECLARE
  v_table_oid OID := pg_catalog.to_regclass('public.widget_rotate_receipts');
  v_table_state TEXT;
  v_rotate_oid OID := pg_catalog.to_regprocedure('public.apply_widget_rotate_with_receipt(uuid,uuid,text,integer,jsonb,jsonb,jsonb,timestamp with time zone)');
  v_rotate_count INTEGER := 0;
  v_column_count INTEGER := 0;
  v_column_mismatch INTEGER := 0;
  v_constraint_count INTEGER := 0;
  v_index_count INTEGER := 0;
  v_user_attnum SMALLINT;
  v_device_attnum SMALLINT;
BEGIN
  SELECT count(*) INTO v_rotate_count
  FROM pg_catalog.pg_proc AS function_row
  JOIN pg_catalog.pg_namespace AS namespace_row ON namespace_row.oid = function_row.pronamespace
  WHERE namespace_row.nspname = 'public' AND function_row.proname = 'apply_widget_rotate_with_receipt';

  IF v_rotate_count > 1 THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_FUNCTION_OVERLOAD_COUNT=%', v_rotate_count USING ERRCODE = 'P0001';
  END IF;

  IF v_table_oid IS NULL THEN
    v_table_state := 'absent';
    IF pg_catalog.to_regclass('public.idx_widget_rotate_receipts_device') IS NOT NULL THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_ORPHAN_INDEX' USING ERRCODE = 'P0001';
    END IF;
    IF v_rotate_count <> 0 THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_ORPHAN_FUNCTION' USING ERRCODE = 'P0001';
    END IF;
    IF pg_catalog.to_regclass('public.widget_devices') IS NULL OR pg_catalog.to_regclass('auth.users') IS NULL THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_FOREIGN_KEY_TARGET_MISSING' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_table_state := 'present';
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS class_row
      JOIN pg_catalog.pg_roles AS role_row ON role_row.oid = class_row.relowner
      WHERE class_row.oid = v_table_oid AND class_row.relkind = 'r'
        AND class_row.relpersistence = 'p' AND role_row.rolname = 'postgres'
    ) THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_TABLE_OWNER_OR_KIND_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*) INTO v_column_count
    FROM pg_catalog.pg_attribute AS attribute_row
    WHERE attribute_row.attrelid = v_table_oid AND attribute_row.attnum > 0
      AND NOT attribute_row.attisdropped;
    SELECT count(*) INTO v_column_mismatch
    FROM (VALUES
      (1::SMALLINT, 'user_id'::TEXT, 'uuid'::regtype, TRUE, FALSE),
      (2::SMALLINT, 'device_id'::TEXT, 'uuid'::regtype, TRUE, FALSE),
      (3::SMALLINT, 'operation_id'::TEXT, 'uuid'::regtype, TRUE, FALSE),
      (4::SMALLINT, 'request_digest'::TEXT, 'text'::regtype, TRUE, FALSE),
      (5::SMALLINT, 'expected_generation'::TEXT, 'integer'::regtype, TRUE, FALSE),
      (6::SMALLINT, 'resulting_generation'::TEXT, 'integer'::regtype, TRUE, FALSE),
      (7::SMALLINT, 'token_hash'::TEXT, 'text'::regtype, TRUE, FALSE),
      (8::SMALLINT, 'instance_id'::TEXT, 'uuid'::regtype, FALSE, FALSE),
      (9::SMALLINT, 'binding_expires_at'::TEXT, 'timestamp with time zone'::regtype, TRUE, FALSE),
      (10::SMALLINT, 'replaced_at'::TEXT, 'timestamp with time zone'::regtype, TRUE, TRUE)
    ) AS expected(attnum, attname, atttypid, attnotnull, hasdef)
    LEFT JOIN pg_catalog.pg_attribute AS attribute_row
      ON attribute_row.attrelid = v_table_oid AND attribute_row.attnum = expected.attnum
     AND attribute_row.attname = expected.attname AND NOT attribute_row.attisdropped
    WHERE attribute_row.attname IS NULL OR attribute_row.atttypid <> expected.atttypid
      OR attribute_row.atttypmod <> -1 OR attribute_row.attnotnull <> expected.attnotnull
      OR attribute_row.atthasdef <> expected.hasdef;
    IF v_column_count <> 10 OR v_column_mismatch <> 0 THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_COLUMN_DRIFT columns=% mismatches=%',
        v_column_count, v_column_mismatch USING ERRCODE = 'P0001';
    END IF;
    IF (SELECT pg_catalog.pg_get_expr(default_row.adbin, default_row.adrelid)
        FROM pg_catalog.pg_attrdef AS default_row
        WHERE default_row.adrelid = v_table_oid AND default_row.adnum = 10) IS DISTINCT FROM 'now()' THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_REPLACED_AT_DEFAULT_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = constraint_row.conindid
      WHERE constraint_row.conrelid = v_table_oid
        AND constraint_row.conname = 'widget_rotate_receipts_pkey'
        AND constraint_row.contype = 'p' AND constraint_row.conkey = ARRAY[1,2,3]::SMALLINT[]
        AND constraint_row.condeferrable = FALSE AND constraint_row.condeferred = FALSE
        AND constraint_row.convalidated AND index_meta.indisunique AND index_meta.indisvalid
        AND index_meta.indisready AND index_meta.indislive AND index_meta.indisprimary
        AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
        AND index_meta.indnkeyatts = 3 AND index_meta.indnatts = 3
    ) THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_PRIMARY_KEY_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*) INTO v_constraint_count
    FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'f';
    SELECT attribute_row.attnum INTO v_user_attnum
    FROM pg_catalog.pg_attribute AS attribute_row
    WHERE attribute_row.attrelid = 'auth.users'::regclass AND attribute_row.attname = 'id'
      AND NOT attribute_row.attisdropped;
    SELECT attribute_row.attnum INTO v_device_attnum
    FROM pg_catalog.pg_attribute AS attribute_row
    WHERE attribute_row.attrelid = 'public.widget_devices'::regclass AND attribute_row.attname = 'id'
      AND NOT attribute_row.attisdropped;
    IF v_constraint_count <> 2 OR v_user_attnum IS NULL OR v_device_attnum IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid
          AND constraint_row.conname = 'widget_rotate_receipts_user_id_fkey'
          AND constraint_row.contype = 'f' AND constraint_row.conkey = ARRAY[1]::SMALLINT[]
          AND constraint_row.confrelid = 'auth.users'::regclass
          AND constraint_row.confkey = ARRAY[v_user_attnum]::SMALLINT[]
          AND constraint_row.confdeltype = 'c' AND constraint_row.confupdtype = 'a'
          AND constraint_row.confmatchtype = 's' AND constraint_row.condeferrable = FALSE
          AND constraint_row.convalidated
      )
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid
          AND constraint_row.conname = 'widget_rotate_receipts_device_id_fkey'
          AND constraint_row.contype = 'f' AND constraint_row.conkey = ARRAY[2]::SMALLINT[]
          AND constraint_row.confrelid = 'public.widget_devices'::regclass
          AND constraint_row.confkey = ARRAY[v_device_attnum]::SMALLINT[]
          AND constraint_row.confdeltype = 'c' AND constraint_row.confupdtype = 'a'
          AND constraint_row.confmatchtype = 's' AND constraint_row.condeferrable = FALSE
          AND constraint_row.convalidated
      )
    THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_FOREIGN_KEY_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*) INTO v_constraint_count
    FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c';
    IF v_constraint_count <> 4
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
          AND constraint_row.conname = 'widget_rotate_receipts_request_digest_check'
          AND constraint_row.conkey = ARRAY[4]::SMALLINT[] AND constraint_row.condeferrable = FALSE
          AND constraint_row.convalidated
          AND regexp_replace(regexp_replace(pg_catalog.pg_get_constraintdef(constraint_row.oid, FALSE), ':[:]text', '', 'g'), '\s+', '', 'g')
              = $r160_check$CHECK((request_digest~'^[0-9a-f]{64}$'))$r160_check$
      )
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
          AND constraint_row.conname = 'widget_rotate_receipts_expected_generation_check'
          AND constraint_row.conkey = ARRAY[5]::SMALLINT[] AND constraint_row.condeferrable = FALSE
          AND constraint_row.convalidated
          AND pg_catalog.regexp_replace(pg_catalog.pg_get_constraintdef(constraint_row.oid, FALSE), '\s+', '', 'g')
              = $r160_check$CHECK((expected_generation>=1))$r160_check$
      )
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
          AND constraint_row.conname = 'widget_rotate_receipts_resulting_generation_check'
          AND constraint_row.conkey = ARRAY[6]::SMALLINT[] AND constraint_row.condeferrable = FALSE
          AND constraint_row.convalidated
          AND pg_catalog.regexp_replace(pg_catalog.pg_get_constraintdef(constraint_row.oid, FALSE), '\s+', '', 'g')
              = $r160_check$CHECK((resulting_generation>=2))$r160_check$
      )
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
          AND constraint_row.conname = 'widget_rotate_receipts_token_hash_check'
          AND constraint_row.conkey = ARRAY[7]::SMALLINT[] AND constraint_row.condeferrable = FALSE
          AND constraint_row.convalidated
          AND regexp_replace(regexp_replace(pg_catalog.pg_get_constraintdef(constraint_row.oid, FALSE), ':[:]text', '', 'g'), '\s+', '', 'g')
              = $r160_check$CHECK((token_hash~'^[0-9a-f]{64}$'))$r160_check$
      )
    THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_CHECK_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*) INTO v_index_count
    FROM pg_catalog.pg_class AS index_class
    JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = index_class.oid
    WHERE index_meta.indrelid = v_table_oid AND index_class.relkind = 'i';
    IF v_index_count NOT IN (2, 3)
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_index AS index_meta
        JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
        JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
        JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
        WHERE index_meta.indrelid = v_table_oid
          AND index_class.relname = 'idx_widget_rotate_receipts_device'
          AND index_meta.indisunique = FALSE AND index_meta.indisvalid AND index_meta.indisready
          AND index_meta.indislive AND index_meta.indisprimary = FALSE AND index_meta.indimmediate
          AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
          AND index_meta.indnkeyatts = 2 AND index_meta.indnatts = 2
          AND access_method.amname = 'btree'
          AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
          AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
              'CREATE INDEX idx_widget_rotate_receipts_device ON public.widget_rotate_receipts USING btree (device_id, user_id)'
          AND (
            SELECT pg_catalog.array_agg(attribute_row.attname::TEXT ORDER BY key_row.ord)
            FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_row(attnum, ord)
            JOIN pg_catalog.pg_attribute AS attribute_row
              ON attribute_row.attrelid = index_meta.indrelid AND attribute_row.attnum = key_row.attnum
          ) = ARRAY['device_id', 'user_id']::TEXT[]
      )
      OR (
        v_index_count = 3 AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_index AS index_meta
          JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
          JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
          JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
          WHERE index_meta.indrelid = v_table_oid
            AND index_class.relname = 'idx_widget_rotate_receipts_retention'
            AND index_meta.indisunique = FALSE AND index_meta.indisvalid AND index_meta.indisready
            AND index_meta.indislive AND index_meta.indisprimary = FALSE AND index_meta.indimmediate
            AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
            AND index_meta.indnkeyatts = 3 AND index_meta.indnatts = 3
            AND access_method.amname = 'btree'
            AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
            AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
                'CREATE INDEX idx_widget_rotate_receipts_retention ON public.widget_rotate_receipts USING btree (binding_expires_at, device_id, operation_id)'
            AND (
              SELECT pg_catalog.array_agg(attribute_row.attname::TEXT ORDER BY key_row.ord)
              FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_row(attnum, ord)
              JOIN pg_catalog.pg_attribute AS attribute_row
                ON attribute_row.attrelid = index_meta.indrelid AND attribute_row.attnum = key_row.attnum
            ) = ARRAY['binding_expires_at', 'device_id', 'operation_id']::TEXT[]
        )
      )
    THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_INDEX_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS class_row
      WHERE class_row.oid = v_table_oid AND class_row.relrowsecurity AND class_row.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_RLS_DRIFT' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS policy_row WHERE policy_row.polrelid = v_table_oid) THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POLICY_DRIFT' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
      WHERE trigger_row.tgrelid = v_table_oid AND NOT trigger_row.tgisinternal
    ) THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_TRIGGER_DRIFT' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS class_row
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(class_row.relacl, pg_catalog.acldefault('r', class_row.relowner))) AS acl
      WHERE class_row.oid = v_table_oid AND acl.grantee <> class_row.relowner
    ) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute AS attribute_row
      WHERE attribute_row.attrelid = v_table_oid AND attribute_row.attnum > 0
        AND attribute_row.attacl IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_ACL_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    IF v_rotate_count = 1 AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS function_row
      WHERE function_row.oid = v_rotate_oid
        AND function_row.proowner = 'postgres'::regrole AND function_row.prosecdef
        AND function_row.proconfig = ARRAY['search_path=""']::TEXT[]
        AND function_row.prorettype = 'jsonb'::regtype AND function_row.prokind = 'f'
        AND function_row.pronargdefaults = 0
        AND pg_catalog.has_function_privilege('service_role', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('anon', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('authenticated', function_row.oid, 'EXECUTE')
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.aclexplode(COALESCE(function_row.proacl, pg_catalog.acldefault('f', function_row.proowner))) AS acl
          WHERE acl.grantee NOT IN (function_row.proowner, 'service_role'::regrole) OR acl.grantee = 0
        )
    ) THEN
      RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_EXISTING_FUNCTION_AUTHORITY_DRIFT' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
    WHERE function_row.oid = pg_catalog.to_regprocedure('public.apply_widget_register_binding(uuid,jsonb,jsonb,jsonb)')
      AND function_row.proowner = 'postgres'::regrole AND function_row.prosecdef
      AND function_row.proconfig = ARRAY['search_path=""']::TEXT[]
      AND function_row.prorettype = 'jsonb'::regtype AND function_row.prokind = 'f'
      AND function_row.pronargdefaults = 1
      AND pg_catalog.has_function_privilege('service_role', function_row.oid, 'EXECUTE')
      AND NOT pg_catalog.has_function_privilege('anon', function_row.oid, 'EXECUTE')
      AND NOT pg_catalog.has_function_privilege('authenticated', function_row.oid, 'EXECUTE')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.aclexplode(COALESCE(function_row.proacl, pg_catalog.acldefault('f', function_row.proowner))) AS acl
        WHERE acl.grantee NOT IN (function_row.proowner, 'service_role'::regrole) OR acl.grantee = 0
      )
  ) THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_REGISTER_DEPENDENCY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  RAISE NOTICE 'WIDGET_ROTATE_RECEIPTS_PREIMAGE state=%', v_table_state;
END
$widget_rotate_receipts_precondition$;

CREATE TABLE IF NOT EXISTS public.widget_rotate_receipts (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES public.widget_devices(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  request_digest TEXT NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  expected_generation INTEGER NOT NULL CHECK (expected_generation >= 1),
  resulting_generation INTEGER NOT NULL CHECK (resulting_generation >= 2),
  token_hash TEXT NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  instance_id UUID NULL,
  binding_expires_at TIMESTAMPTZ NOT NULL,
  replaced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, device_id, operation_id)
);

CREATE INDEX IF NOT EXISTS idx_widget_rotate_receipts_device
  ON public.widget_rotate_receipts (device_id, user_id);

ALTER TABLE public.widget_rotate_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_rotate_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.widget_rotate_receipts FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.apply_widget_rotate_with_receipt(
  p_user_id UUID,
  p_operation_id UUID,
  p_request_digest TEXT,
  p_expected_generation INTEGER,
  p_device_patch JSONB,
  p_observed_device JSONB,
  p_instance JSONB,
  p_binding_expires_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $apply_widget_rotate_with_receipt$
DECLARE
  v_device_id UUID;
  v_platform TEXT;
  v_installation_id TEXT;
  v_action TEXT;
  v_token_hash TEXT;
  v_device public.widget_devices%ROWTYPE;
  v_receipt public.widget_rotate_receipts%ROWTYPE;
  v_core JSONB;
  v_generation INTEGER;
  v_instance_id UUID;
  v_stored_owner UUID;
  v_stored_token_hash TEXT;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_INVALID_OWNER' USING ERRCODE = '22023';
  END IF;
  IF p_operation_id IS NULL THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_OPERATION_ID_REQUIRED' USING ERRCODE = '22023';
  END IF;
  IF p_request_digest IS NULL OR p_request_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_INVALID_DIGEST' USING ERRCODE = '22023';
  END IF;
  IF p_expected_generation IS NULL OR p_expected_generation < 1 THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_INVALID_EXPECTED_GENERATION' USING ERRCODE = '22023';
  END IF;
  IF p_binding_expires_at IS NULL THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_INVALID_BINDING_EXPIRY' USING ERRCODE = '22023';
  END IF;
  IF p_device_patch IS NULL OR pg_catalog.jsonb_typeof(p_device_patch) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_INVALID_DEVICE_PATCH' USING ERRCODE = '22023';
  END IF;

  v_action := p_device_patch->>'action';
  IF v_action IS DISTINCT FROM 'rotate' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_ROTATE_INVALID_ACTION',
      'error', 'Rotate wrapper requires action=rotate'
    );
  END IF;

  v_device_id := NULLIF(p_device_patch->>'id', '')::UUID;
  v_platform := NULLIF(p_device_patch->>'platform', '');
  v_installation_id := NULLIF(p_device_patch->>'installation_id', '');
  v_token_hash := NULLIF(p_device_patch->>'token_hash', '');
  IF v_device_id IS NULL OR v_platform IS DISTINCT FROM 'android-widget'
    OR v_installation_id IS NULL OR pg_catalog.length(v_installation_id) > 128
    OR v_token_hash IS NULL OR v_token_hash !~ '^[0-9a-f]{64}$'
    OR NULLIF(p_device_patch->>'expires_at', '')::TIMESTAMPTZ IS DISTINCT FROM p_binding_expires_at
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_ROTATE_INVALID_DEVICE_PATCH',
      'error', 'Rotate wrapper received invalid device patch fields'
    );
  END IF;

  -- Same global lock order as apply_widget_register_binding:
  -- installation namespace -> device namespace -> rows.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-installation:' || v_platform || ':' || v_installation_id, 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-device:' || v_device_id::TEXT, 0)
  );

  SELECT devices.* INTO v_device
  FROM public.widget_devices AS devices
  WHERE devices.id = v_device_id
  FOR UPDATE;

  IF v_device.id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_ROTATE_DEVICE_NOT_FOUND',
      'error', 'Widget device is not registered'
    );
  END IF;

  SELECT receipts.* INTO v_receipt
  FROM public.widget_rotate_receipts AS receipts
  WHERE receipts.user_id = p_user_id
    AND receipts.device_id = v_device_id
    AND receipts.operation_id = p_operation_id
  FOR UPDATE;

  IF v_receipt.operation_id IS NOT NULL THEN
    IF v_receipt.request_digest IS DISTINCT FROM p_request_digest
      OR v_receipt.expected_generation IS DISTINCT FROM p_expected_generation
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_ROTATE_OPERATION_CONFLICT',
        'error', 'Rotate operationId was reused with a different request identity'
      );
    END IF;

    IF v_device.user_id IS DISTINCT FROM p_user_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_ROTATE_OWNER_CONFLICT',
        'error', 'Rotate receipt belongs to a different current owner'
      );
    END IF;

    -- A replay must never hand back a bearer that is already dead.
    IF v_device.revoked_at IS NOT NULL OR v_device.expires_at <= pg_catalog.clock_timestamp() THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_ROTATE_RECEIPT_INACTIVE',
        'error', 'Widget rotate receipt binding is revoked or expired',
        'binding_generation', v_device.binding_generation
      );
    END IF;

    IF v_device.binding_generation IS DISTINCT FROM v_receipt.resulting_generation
      OR v_device.token_hash IS DISTINCT FROM v_receipt.token_hash
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'STALE_BINDING_GENERATION',
        'error', 'Widget binding moved past the rotate receipt',
        'binding_generation', v_device.binding_generation
      );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'ok', TRUE,
      'replayed', TRUE,
      'device_id', v_receipt.device_id,
      'binding_generation', v_receipt.resulting_generation,
      'instance_id', v_receipt.instance_id,
      'token_hash', v_receipt.token_hash,
      'binding_expires_at', v_receipt.binding_expires_at
    );
  END IF;

  IF v_device.binding_generation IS DISTINCT FROM p_expected_generation THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'STALE_BINDING_GENERATION',
      'error', 'Widget binding generation changed before rotate',
      'binding_generation', v_device.binding_generation
    );
  END IF;

  v_core := public.apply_widget_register_binding(
    p_user_id,
    p_device_patch,
    p_observed_device,
    p_instance
  );

  IF COALESCE((v_core->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_core;
  END IF;

  v_generation := (v_core->>'binding_generation')::INTEGER;
  v_instance_id := NULLIF(v_core->>'instance_id', '')::UUID;
  -- Returning an error payload here would COMMIT the core device/instance write
  -- without a receipt. Raise instead so the whole RPC call rolls back atomically.
  IF v_generation IS DISTINCT FROM p_expected_generation + 1 THEN
    RAISE EXCEPTION 'ROTATE_GENERATION_INVARIANT_VIOLATED expected % got %',
      p_expected_generation + 1, v_generation
      USING ERRCODE = 'XX000';
  END IF;

  -- The receipt must describe the row that was actually committed, not only
  -- what the core function reported.
  SELECT devices.user_id, devices.token_hash
  INTO v_stored_owner, v_stored_token_hash
  FROM public.widget_devices AS devices
  WHERE devices.id = v_device_id;
  IF v_stored_owner IS DISTINCT FROM p_user_id
    OR v_stored_token_hash IS DISTINCT FROM v_token_hash
  THEN
    RAISE EXCEPTION 'ROTATE_DEVICE_READBACK_MISMATCH'
      USING ERRCODE = 'XX000';
  END IF;

  INSERT INTO public.widget_rotate_receipts (
    user_id, device_id, operation_id, request_digest, expected_generation,
    resulting_generation, token_hash, instance_id, binding_expires_at
  ) VALUES (
    p_user_id, v_device_id, p_operation_id, p_request_digest, p_expected_generation,
    v_generation, v_token_hash, v_instance_id, p_binding_expires_at
  );

  RETURN pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'replayed', FALSE,
    'device_id', v_device_id,
    'binding_generation', v_generation,
    'instance_id', v_instance_id,
    'token_hash', v_token_hash,
    'binding_expires_at', p_binding_expires_at
  );
END;
$apply_widget_rotate_with_receipt$;

ALTER FUNCTION public.apply_widget_rotate_with_receipt(UUID, UUID, TEXT, INTEGER, JSONB, JSONB, JSONB, TIMESTAMPTZ)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.apply_widget_rotate_with_receipt(UUID, UUID, TEXT, INTEGER, JSONB, JSONB, JSONB, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_rotate_with_receipt(UUID, UUID, TEXT, INTEGER, JSONB, JSONB, JSONB, TIMESTAMPTZ)
  TO service_role;

COMMENT ON FUNCTION public.apply_widget_rotate_with_receipt(UUID, UUID, TEXT, INTEGER, JSONB, JSONB, JSONB, TIMESTAMPTZ) IS
  'Idempotently rotates a widget binding using the existing atomic register core plus an operation receipt; replay requires the current owner, generation and token hash to match.';

-- Postcondition: the receipt table and rotate RPC are exactly the reviewed
-- shape, with no widened ACL, no policy, no trigger, and no extra index.
DO $widget_rotate_receipts_postcondition$
DECLARE
  v_table_oid OID := pg_catalog.to_regclass('public.widget_rotate_receipts');
  v_rotate_oid OID := pg_catalog.to_regprocedure('public.apply_widget_rotate_with_receipt(uuid,uuid,text,integer,jsonb,jsonb,jsonb,timestamp with time zone)');
  v_column_count INTEGER := 0;
  v_column_mismatch INTEGER := 0;
  v_constraint_count INTEGER := 0;
  v_index_count INTEGER := 0;
  v_user_attnum SMALLINT;
  v_device_attnum SMALLINT;
BEGIN
  IF v_table_oid IS NULL THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POST_TABLE_MISSING' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS class_row
    JOIN pg_catalog.pg_roles AS role_row ON role_row.oid = class_row.relowner
    WHERE class_row.oid = v_table_oid AND class_row.relkind = 'r'
      AND class_row.relpersistence = 'p' AND role_row.rolname = 'postgres'
  ) THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POST_TABLE_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_column_count FROM pg_catalog.pg_attribute AS attribute_row
  WHERE attribute_row.attrelid = v_table_oid AND attribute_row.attnum > 0 AND NOT attribute_row.attisdropped;
  SELECT count(*) INTO v_column_mismatch
  FROM (VALUES
    (1::SMALLINT, 'user_id'::TEXT, 'uuid'::regtype, TRUE, FALSE),
    (2::SMALLINT, 'device_id'::TEXT, 'uuid'::regtype, TRUE, FALSE),
    (3::SMALLINT, 'operation_id'::TEXT, 'uuid'::regtype, TRUE, FALSE),
    (4::SMALLINT, 'request_digest'::TEXT, 'text'::regtype, TRUE, FALSE),
    (5::SMALLINT, 'expected_generation'::TEXT, 'integer'::regtype, TRUE, FALSE),
    (6::SMALLINT, 'resulting_generation'::TEXT, 'integer'::regtype, TRUE, FALSE),
    (7::SMALLINT, 'token_hash'::TEXT, 'text'::regtype, TRUE, FALSE),
    (8::SMALLINT, 'instance_id'::TEXT, 'uuid'::regtype, FALSE, FALSE),
    (9::SMALLINT, 'binding_expires_at'::TEXT, 'timestamp with time zone'::regtype, TRUE, FALSE),
    (10::SMALLINT, 'replaced_at'::TEXT, 'timestamp with time zone'::regtype, TRUE, TRUE)
  ) AS expected(attnum, attname, atttypid, attnotnull, hasdef)
  LEFT JOIN pg_catalog.pg_attribute AS attribute_row
    ON attribute_row.attrelid = v_table_oid AND attribute_row.attnum = expected.attnum
   AND attribute_row.attname = expected.attname AND NOT attribute_row.attisdropped
  WHERE attribute_row.attname IS NULL OR attribute_row.atttypid <> expected.atttypid
    OR attribute_row.atttypmod <> -1 OR attribute_row.attnotnull <> expected.attnotnull
    OR attribute_row.atthasdef <> expected.hasdef;
  IF v_column_count <> 10 OR v_column_mismatch <> 0 THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POST_COLUMN_DRIFT columns=% mismatches=%',
      v_column_count, v_column_mismatch USING ERRCODE = 'P0001';
  END IF;
  IF (SELECT pg_catalog.pg_get_expr(default_row.adbin, default_row.adrelid)
      FROM pg_catalog.pg_attrdef AS default_row
      WHERE default_row.adrelid = v_table_oid AND default_row.adnum = 10) IS DISTINCT FROM 'now()' THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POST_DEFAULT_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
    JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = constraint_row.conindid
    WHERE constraint_row.conrelid = v_table_oid
      AND constraint_row.conname = 'widget_rotate_receipts_pkey'
      AND constraint_row.contype = 'p' AND constraint_row.conkey = ARRAY[1,2,3]::SMALLINT[]
      AND constraint_row.condeferrable = FALSE AND constraint_row.condeferred = FALSE
      AND constraint_row.convalidated AND index_meta.indisunique AND index_meta.indisvalid
      AND index_meta.indisready AND index_meta.indislive AND index_meta.indisprimary
      AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
      AND index_meta.indnkeyatts = 3 AND index_meta.indnatts = 3
  ) THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POST_PRIMARY_KEY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_constraint_count FROM pg_catalog.pg_constraint AS constraint_row
  WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'f';
  SELECT attribute_row.attnum INTO v_user_attnum FROM pg_catalog.pg_attribute AS attribute_row
  WHERE attribute_row.attrelid = 'auth.users'::regclass AND attribute_row.attname = 'id' AND NOT attribute_row.attisdropped;
  SELECT attribute_row.attnum INTO v_device_attnum FROM pg_catalog.pg_attribute AS attribute_row
  WHERE attribute_row.attrelid = 'public.widget_devices'::regclass AND attribute_row.attname = 'id' AND NOT attribute_row.attisdropped;
  IF v_constraint_count <> 2 OR v_user_attnum IS NULL OR v_device_attnum IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = v_table_oid AND constraint_row.conname = 'widget_rotate_receipts_user_id_fkey'
        AND constraint_row.contype = 'f' AND constraint_row.conkey = ARRAY[1]::SMALLINT[]
        AND constraint_row.confrelid = 'auth.users'::regclass AND constraint_row.confkey = ARRAY[v_user_attnum]::SMALLINT[]
        AND constraint_row.confdeltype = 'c' AND constraint_row.confupdtype = 'a'
        AND constraint_row.confmatchtype = 's' AND constraint_row.condeferrable = FALSE AND constraint_row.convalidated
    )
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = v_table_oid AND constraint_row.conname = 'widget_rotate_receipts_device_id_fkey'
        AND constraint_row.contype = 'f' AND constraint_row.conkey = ARRAY[2]::SMALLINT[]
        AND constraint_row.confrelid = 'public.widget_devices'::regclass AND constraint_row.confkey = ARRAY[v_device_attnum]::SMALLINT[]
        AND constraint_row.confdeltype = 'c' AND constraint_row.confupdtype = 'a'
        AND constraint_row.confmatchtype = 's' AND constraint_row.condeferrable = FALSE AND constraint_row.convalidated
    )
  THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POST_FOREIGN_KEY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_constraint_count FROM pg_catalog.pg_constraint AS constraint_row
  WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c';
  IF v_constraint_count <> 4
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
        AND constraint_row.conname = 'widget_rotate_receipts_request_digest_check'
        AND constraint_row.conkey = ARRAY[4]::SMALLINT[] AND constraint_row.condeferrable = FALSE
        AND constraint_row.convalidated
        AND regexp_replace(regexp_replace(pg_catalog.pg_get_constraintdef(constraint_row.oid, FALSE), ':[:]text', '', 'g'), '\s+', '', 'g')
            = $r160_check$CHECK((request_digest~'^[0-9a-f]{64}$'))$r160_check$
    )
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
        AND constraint_row.conname = 'widget_rotate_receipts_expected_generation_check'
        AND constraint_row.conkey = ARRAY[5]::SMALLINT[] AND constraint_row.condeferrable = FALSE
        AND constraint_row.convalidated
        AND pg_catalog.regexp_replace(pg_catalog.pg_get_constraintdef(constraint_row.oid, FALSE), '\s+', '', 'g')
            = $r160_check$CHECK((expected_generation>=1))$r160_check$
    )
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
        AND constraint_row.conname = 'widget_rotate_receipts_resulting_generation_check'
        AND constraint_row.conkey = ARRAY[6]::SMALLINT[] AND constraint_row.condeferrable = FALSE
        AND constraint_row.convalidated
        AND pg_catalog.regexp_replace(pg_catalog.pg_get_constraintdef(constraint_row.oid, FALSE), '\s+', '', 'g')
            = $r160_check$CHECK((resulting_generation>=2))$r160_check$
    )
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
        AND constraint_row.conname = 'widget_rotate_receipts_token_hash_check'
        AND constraint_row.conkey = ARRAY[7]::SMALLINT[] AND constraint_row.condeferrable = FALSE
        AND constraint_row.convalidated
        AND regexp_replace(regexp_replace(pg_catalog.pg_get_constraintdef(constraint_row.oid, FALSE), ':[:]text', '', 'g'), '\s+', '', 'g')
            = $r160_check$CHECK((token_hash~'^[0-9a-f]{64}$'))$r160_check$
    )
  THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POST_CHECK_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_index_count FROM pg_catalog.pg_class AS index_class
  JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = index_class.oid
  WHERE index_meta.indrelid = v_table_oid AND index_class.relkind = 'i';
  IF v_index_count NOT IN (2, 3) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS index_meta
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
    JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
    JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
    WHERE index_meta.indrelid = v_table_oid AND index_class.relname = 'idx_widget_rotate_receipts_device'
      AND index_meta.indisunique = FALSE AND index_meta.indisvalid AND index_meta.indisready
      AND index_meta.indislive AND index_meta.indisprimary = FALSE AND index_meta.indimmediate
      AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
      AND index_meta.indnkeyatts = 2 AND index_meta.indnatts = 2 AND access_method.amname = 'btree'
      AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
      AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
          'CREATE INDEX idx_widget_rotate_receipts_device ON public.widget_rotate_receipts USING btree (device_id, user_id)'
      AND (
        SELECT pg_catalog.array_agg(attribute_row.attname::TEXT ORDER BY key_row.ord)
        FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_row(attnum, ord)
        JOIN pg_catalog.pg_attribute AS attribute_row
          ON attribute_row.attrelid = index_meta.indrelid AND attribute_row.attnum = key_row.attnum
      ) = ARRAY['device_id', 'user_id']::TEXT[]
  )
  OR (
    v_index_count = 3 AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_index AS index_meta
      JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
      JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
      JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
      WHERE index_meta.indrelid = v_table_oid
        AND index_class.relname = 'idx_widget_rotate_receipts_retention'
        AND index_meta.indisunique = FALSE AND index_meta.indisvalid AND index_meta.indisready
        AND index_meta.indislive AND index_meta.indisprimary = FALSE AND index_meta.indimmediate
        AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
        AND index_meta.indnkeyatts = 3 AND index_meta.indnatts = 3
        AND access_method.amname = 'btree'
        AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
        AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
            'CREATE INDEX idx_widget_rotate_receipts_retention ON public.widget_rotate_receipts USING btree (binding_expires_at, device_id, operation_id)'
        AND (
          SELECT pg_catalog.array_agg(attribute_row.attname::TEXT ORDER BY key_row.ord)
          FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_row(attnum, ord)
          JOIN pg_catalog.pg_attribute AS attribute_row
            ON attribute_row.attrelid = index_meta.indrelid AND attribute_row.attnum = key_row.attnum
        ) = ARRAY['binding_expires_at', 'device_id', 'operation_id']::TEXT[]
    )
  ) THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POST_INDEX_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS class_row
    WHERE class_row.oid = v_table_oid AND class_row.relrowsecurity AND class_row.relforcerowsecurity
  ) OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS policy_row WHERE policy_row.polrelid = v_table_oid)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row WHERE trigger_row.tgrelid = v_table_oid AND NOT trigger_row.tgisinternal)
    OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS class_row
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(class_row.relacl, pg_catalog.acldefault('r', class_row.relowner))) AS acl
      WHERE class_row.oid = v_table_oid AND acl.grantee <> class_row.relowner
    )
    OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute AS attribute_row
      WHERE attribute_row.attrelid = v_table_oid AND attribute_row.attnum > 0 AND attribute_row.attacl IS NOT NULL
    )
  THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POST_SECURITY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  IF v_rotate_oid IS NULL
    OR (SELECT count(*) FROM pg_catalog.pg_proc AS function_row
        JOIN pg_catalog.pg_namespace AS namespace_row ON namespace_row.oid = function_row.pronamespace
        WHERE namespace_row.nspname = 'public' AND function_row.proname = 'apply_widget_rotate_with_receipt') <> 1
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS function_row
      WHERE function_row.oid = v_rotate_oid
        AND function_row.proowner = 'postgres'::regrole AND function_row.prosecdef
        AND function_row.proconfig = ARRAY['search_path=""']::TEXT[]
        AND function_row.prorettype = 'jsonb'::regtype AND function_row.prokind = 'f'
        AND function_row.pronargdefaults = 0
        AND function_row.proargnames = ARRAY['p_user_id','p_operation_id','p_request_digest','p_expected_generation','p_device_patch','p_observed_device','p_instance','p_binding_expires_at']::TEXT[]
        AND pg_catalog.has_function_privilege('service_role', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('anon', function_row.oid, 'EXECUTE')
        AND NOT pg_catalog.has_function_privilege('authenticated', function_row.oid, 'EXECUTE')
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.aclexplode(COALESCE(function_row.proacl, pg_catalog.acldefault('f', function_row.proowner))) AS acl
          WHERE acl.grantee NOT IN (function_row.proowner, 'service_role'::regrole) OR acl.grantee = 0
        )
    )
  THEN
    RAISE EXCEPTION 'WIDGET_ROTATE_RECEIPTS_POST_FUNCTION_AUTHORITY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  RAISE NOTICE 'WIDGET_ROTATE_RECEIPTS_POSTCONDITION ok';
END
$widget_rotate_receipts_postcondition$;
COMMIT;