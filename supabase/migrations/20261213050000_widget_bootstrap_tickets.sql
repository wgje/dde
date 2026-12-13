-- One-time widget bootstrap ticket receipts.
-- The encrypted ticket is issued by the Edge function. This migration stores
-- only a canonical payload digest and a sanitized redemption result. It never
-- stores the opaque ticket, raw device secret, widget token, or secret hash.

BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

-- Approved receipt-table states are only: absent, or the exact reviewed
-- shape below. A same-name view, wrong column/type/default/nullability, extra
-- index, widened ACL, disabled RLS, policy, trigger, or foreign-key drift
-- aborts before the idempotent CREATE statements. Replaying the exact reviewed
-- definition is allowed; any drift still fails closed.
DO $widget_bootstrap_receipts_precondition$
DECLARE
  v_table_oid OID := pg_catalog.to_regclass('public.widget_bootstrap_receipts');
  v_table_state TEXT;
  v_column_count INTEGER := 0;
  v_column_mismatch INTEGER := 0;
  v_constraint_count INTEGER := 0;
  v_index_count INTEGER := 0;
  v_user_attnum SMALLINT;
BEGIN
  IF v_table_oid IS NULL THEN
    v_table_state := 'absent';
    IF pg_catalog.to_regclass('public.idx_widget_bootstrap_receipts_user') IS NOT NULL
      OR pg_catalog.to_regclass('public.idx_widget_bootstrap_receipts_expiry') IS NOT NULL
    THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_ORPHAN_INDEX' USING ERRCODE = 'P0001';
    END IF;
    IF pg_catalog.to_regclass('public.widget_devices') IS NULL
      OR pg_catalog.to_regclass('auth.users') IS NULL
    THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_FOREIGN_KEY_TARGET_MISSING' USING ERRCODE = 'P0001';
    END IF;
    IF pg_catalog.to_regprocedure('public.widget_bootstrap_ticket_uuid(text)') IS NOT NULL
      OR pg_catalog.to_regprocedure('public.widget_bootstrap_ticket_normalize(jsonb,uuid)') IS NOT NULL
      OR pg_catalog.to_regprocedure('public.widget_bootstrap_ticket_resolve_device(uuid,text,text,boolean)') IS NOT NULL
      OR pg_catalog.to_regprocedure('public.widget_bootstrap_ticket_assert_device_snapshot(jsonb,jsonb)') IS NOT NULL
      OR pg_catalog.to_regprocedure('public.inspect_widget_bootstrap_ticket(jsonb,uuid)') IS NOT NULL
      OR pg_catalog.to_regprocedure('public.redeem_widget_bootstrap_context(jsonb,uuid)') IS NOT NULL
      OR pg_catalog.to_regprocedure('public.apply_widget_bootstrap_ticket_binding(jsonb,uuid,jsonb,jsonb,jsonb)') IS NOT NULL
      OR pg_catalog.to_regprocedure('public.cleanup_widget_bootstrap_ticket_receipts(integer)') IS NOT NULL
    THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_ORPHAN_FUNCTION' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_table_state := 'present';
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS class_row
      JOIN pg_catalog.pg_roles AS role_row ON role_row.oid = class_row.relowner
      WHERE class_row.oid = v_table_oid AND class_row.relkind = 'r'
        AND class_row.relpersistence = 'p' AND role_row.rolname = 'postgres'
    ) THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_TABLE_OWNER_OR_KIND_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*) INTO v_column_count
    FROM pg_catalog.pg_attribute AS attribute_row
    WHERE attribute_row.attrelid = v_table_oid AND attribute_row.attnum > 0
      AND NOT attribute_row.attisdropped;
    SELECT count(*) INTO v_column_mismatch
    FROM (VALUES
      (1::SMALLINT, 'ticket_id'::TEXT, 'uuid'::regtype, TRUE, FALSE),
      (2::SMALLINT, 'ticket_digest'::TEXT, 'text'::regtype, TRUE, FALSE),
      (3::SMALLINT, 'user_id'::TEXT, 'uuid'::regtype, TRUE, FALSE),
      (4::SMALLINT, 'device_id'::TEXT, 'uuid'::regtype, TRUE, FALSE),
      (5::SMALLINT, 'installation_id'::TEXT, 'text'::regtype, TRUE, FALSE),
      (6::SMALLINT, 'phase'::TEXT, 'text'::regtype, TRUE, FALSE),
      (7::SMALLINT, 'host_instance_id'::TEXT, 'text'::regtype, TRUE, FALSE),
      (8::SMALLINT, 'bootstrap_nonce'::TEXT, 'uuid'::regtype, TRUE, FALSE),
      (9::SMALLINT, 'instance_id'::TEXT, 'uuid'::regtype, TRUE, FALSE),
      (10::SMALLINT, 'issued_at'::TEXT, 'timestamp with time zone'::regtype, TRUE, FALSE),
      (11::SMALLINT, 'expires_at'::TEXT, 'timestamp with time zone'::regtype, TRUE, FALSE),
      (12::SMALLINT, 'consumed_at'::TEXT, 'timestamp with time zone'::regtype, TRUE, TRUE),
      (13::SMALLINT, 'result'::TEXT, 'jsonb'::regtype, TRUE, FALSE)
    ) AS expected(attnum, attname, atttypid, attnotnull, hasdef)
    LEFT JOIN pg_catalog.pg_attribute AS attribute_row
      ON attribute_row.attrelid = v_table_oid AND attribute_row.attnum = expected.attnum
     AND attribute_row.attname = expected.attname AND NOT attribute_row.attisdropped
    WHERE attribute_row.attname IS NULL OR attribute_row.atttypid <> expected.atttypid
      OR attribute_row.atttypmod <> -1 OR attribute_row.attnotnull <> expected.attnotnull
      OR attribute_row.atthasdef <> expected.hasdef;
    IF v_column_count <> 13 OR v_column_mismatch <> 0 THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_COLUMN_DRIFT columns=% mismatches=%',
        v_column_count, v_column_mismatch USING ERRCODE = 'P0001';
    END IF;
    IF pg_catalog.regexp_replace(
        (SELECT pg_catalog.pg_get_expr(default_row.adbin, default_row.adrelid)
         FROM pg_catalog.pg_attrdef AS default_row
         WHERE default_row.adrelid = v_table_oid AND default_row.adnum = 12),
        '^pg_catalog\.', '') IS DISTINCT FROM 'clock_timestamp()' THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_CONSUMED_AT_DEFAULT_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = constraint_row.conindid
      WHERE constraint_row.conrelid = v_table_oid
        AND constraint_row.conname = 'widget_bootstrap_receipts_pkey'
        AND constraint_row.contype = 'p' AND constraint_row.conkey = ARRAY[1]::SMALLINT[]
        AND constraint_row.condeferrable = FALSE AND constraint_row.condeferred = FALSE
        AND constraint_row.convalidated AND index_meta.indisunique AND index_meta.indisvalid
        AND index_meta.indisready AND index_meta.indislive AND index_meta.indisprimary
        AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
        AND index_meta.indnkeyatts = 1 AND index_meta.indnatts = 1
    ) THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_PRIMARY_KEY_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*) INTO v_constraint_count
    FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'f';
    SELECT attribute_row.attnum INTO v_user_attnum
    FROM pg_catalog.pg_attribute AS attribute_row
    WHERE attribute_row.attrelid = 'auth.users'::regclass AND attribute_row.attname = 'id'
      AND NOT attribute_row.attisdropped;
    IF v_constraint_count <> 1 OR v_user_attnum IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid
          AND constraint_row.conname = 'widget_bootstrap_receipts_user_id_fkey'
          AND constraint_row.contype = 'f' AND constraint_row.conkey = ARRAY[3]::SMALLINT[]
          AND constraint_row.confrelid = 'auth.users'::regclass
          AND constraint_row.confkey = ARRAY[v_user_attnum]::SMALLINT[]
          AND constraint_row.confdeltype = 'c' AND constraint_row.confupdtype = 'a'
          AND constraint_row.confmatchtype = 's' AND constraint_row.condeferrable = FALSE
          AND constraint_row.convalidated
      )
    THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_FOREIGN_KEY_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*) INTO v_constraint_count
    FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c';
    IF v_constraint_count <> 7
      OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
          AND constraint_row.conkey = ARRAY[2]::SMALLINT[] AND constraint_row.convalidated)
      OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
          AND constraint_row.conkey = ARRAY[5]::SMALLINT[] AND constraint_row.convalidated)
      OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
          AND constraint_row.conkey = ARRAY[6]::SMALLINT[] AND constraint_row.convalidated)
      OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
          AND constraint_row.conkey = ARRAY[7]::SMALLINT[] AND constraint_row.convalidated)
      OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
          AND constraint_row.conkey = ARRAY[13]::SMALLINT[] AND constraint_row.convalidated)
      OR (SELECT count(*) FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c'
          AND constraint_row.convalidated
          AND pg_catalog.pg_get_constraintdef(constraint_row.oid, FALSE) LIKE '%expires_at%'
          AND pg_catalog.pg_get_constraintdef(constraint_row.oid, FALSE) LIKE '%issued_at%') <> 2
    THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_CHECK_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    SELECT count(*) INTO v_index_count
    FROM pg_catalog.pg_class AS index_class
    JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = index_class.oid
    WHERE index_meta.indrelid = v_table_oid AND index_class.relkind = 'i';
    IF v_index_count <> 3
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_index AS index_meta
        JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
        JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
        JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
        WHERE index_meta.indrelid = v_table_oid
          AND index_class.relname = 'idx_widget_bootstrap_receipts_user'
          AND index_meta.indisunique = FALSE AND index_meta.indisvalid AND index_meta.indisready
          AND index_meta.indislive AND index_meta.indisprimary = FALSE AND index_meta.indimmediate
          AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
          AND index_meta.indnkeyatts = 1 AND index_meta.indnatts = 1
          AND access_method.amname = 'btree'
          AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
          AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
              'CREATE INDEX idx_widget_bootstrap_receipts_user ON public.widget_bootstrap_receipts USING btree (user_id)'
      )
      OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_index AS index_meta
        JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
        JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
        JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
        WHERE index_meta.indrelid = v_table_oid
          AND index_class.relname = 'idx_widget_bootstrap_receipts_expiry'
          AND index_meta.indisunique = FALSE AND index_meta.indisvalid AND index_meta.indisready
          AND index_meta.indislive AND index_meta.indisprimary = FALSE AND index_meta.indimmediate
          AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
          AND index_meta.indnkeyatts = 2 AND index_meta.indnatts = 2
          AND access_method.amname = 'btree'
          AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
          AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
              'CREATE INDEX idx_widget_bootstrap_receipts_expiry ON public.widget_bootstrap_receipts USING btree (expires_at, ticket_id)'
      )
    THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_INDEX_DRIFT' USING ERRCODE = 'P0001';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS class_row
      WHERE class_row.oid = v_table_oid AND class_row.relrowsecurity AND class_row.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_RLS_DRIFT' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS policy_row WHERE policy_row.polrelid = v_table_oid) THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_POLICY_DRIFT' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
      WHERE trigger_row.tgrelid = v_table_oid AND NOT trigger_row.tgisinternal
    ) THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_TRIGGER_DRIFT' USING ERRCODE = 'P0001';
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
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_ACL_DRIFT' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RAISE NOTICE 'WIDGET_BOOTSTRAP_RECEIPTS_PREIMAGE state=%', v_table_state;
END
$widget_bootstrap_receipts_precondition$;

CREATE TABLE IF NOT EXISTS public.widget_bootstrap_receipts (
  ticket_id UUID PRIMARY KEY,
  ticket_digest TEXT NOT NULL CHECK (ticket_digest ~ '^[0-9a-f]{64}$'),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id UUID NOT NULL,
  installation_id TEXT NOT NULL CHECK (
    installation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  ),
  phase TEXT NOT NULL CHECK (phase IN ('owner-context', 'register')),
  host_instance_id TEXT NOT NULL CHECK (
    host_instance_id ~ '^[1-9][0-9]{0,9}$'
    AND host_instance_id::BIGINT BETWEEN 1 AND 2147483647
  ),
  bootstrap_nonce UUID NOT NULL,
  instance_id UUID NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  result JSONB NOT NULL CHECK (pg_catalog.jsonb_typeof(result) = 'object'),
  CHECK (expires_at > issued_at),
  CHECK (expires_at = issued_at + INTERVAL '300 seconds')
);

ALTER TABLE public.widget_bootstrap_receipts OWNER TO postgres;

CREATE INDEX IF NOT EXISTS idx_widget_bootstrap_receipts_user
  ON public.widget_bootstrap_receipts (user_id);

CREATE INDEX IF NOT EXISTS idx_widget_bootstrap_receipts_expiry
  ON public.widget_bootstrap_receipts (expires_at, ticket_id);

ALTER TABLE public.widget_bootstrap_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_bootstrap_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.widget_bootstrap_receipts
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.widget_bootstrap_ticket_uuid(p_value TEXT)
RETURNS UUID
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $widget_bootstrap_ticket_uuid$
BEGIN
  IF p_value IS NULL
    OR p_value !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_UUID' USING ERRCODE = '22023';
  END IF;
  RETURN p_value::UUID;
END;
$widget_bootstrap_ticket_uuid$;

ALTER FUNCTION public.widget_bootstrap_ticket_uuid(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.widget_bootstrap_ticket_uuid(TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.widget_bootstrap_ticket_uuid(TEXT) IS
  'Strict lowercase UUID-v1..v5 parser for widget bootstrap ticket payloads.';
CREATE OR REPLACE FUNCTION public.widget_bootstrap_ticket_normalize(
  p_ticket JSONB,
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $widget_bootstrap_ticket_normalize$
DECLARE
  v_keys TEXT[];
  v_allowed TEXT[] := ARRAY[
    'v','ticketId','phase','deviceId','installationId','hostInstanceId',
    'bootstrapNonce','instanceId','sizeBucket','clientVersion',
    'pendingPushToken','originOwnerUserId','secretHash','deviceOwnerUserId',
    'deviceBindingGeneration','deviceTokenHash','issuedAtMs','expiresAtMs'
  ];
  v_text TEXT;
  v_phase TEXT;
  v_ticket_id UUID;
  v_device_id UUID;
  v_installation_id TEXT;
  v_host_instance_id TEXT;
  v_host_number BIGINT;
  v_bootstrap_nonce UUID;
  v_instance_id UUID;
  v_size_bucket TEXT;
  v_client_version TEXT;
  v_pending_push_token TEXT;
  v_origin_owner_user_id UUID;
  v_secret_hash TEXT;
  v_device_owner_user_id UUID;
  v_device_binding_generation INTEGER;
  v_device_token_hash TEXT;
  v_issued_at_ms BIGINT;
  v_expires_at_ms BIGINT;
  v_now_ms BIGINT;
  v_digest TEXT;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_OWNER' USING ERRCODE = '22023';
  END IF;
  IF p_ticket IS NULL
    OR pg_catalog.jsonb_typeof(p_ticket) IS DISTINCT FROM 'object'
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_TICKET' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.array_agg(key ORDER BY key) INTO v_keys
  FROM pg_catalog.jsonb_object_keys(p_ticket) AS key;
  IF v_keys IS NULL
    OR pg_catalog.cardinality(v_keys) <> 18
    OR NOT (p_ticket ?& v_allowed)
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_TICKET_FIELDS' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_typeof(p_ticket->'v') IS DISTINCT FROM 'number'
    OR p_ticket->>'v' IS DISTINCT FROM '1'
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_VERSION' USING ERRCODE = '22023';
  END IF;

  v_phase := p_ticket->>'phase';
  IF pg_catalog.jsonb_typeof(p_ticket->'phase') IS DISTINCT FROM 'string'
    OR v_phase IS NULL
    OR v_phase NOT IN ('owner-context', 'register')
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_PHASE' USING ERRCODE = '22023';
  END IF;

  v_ticket_id := public.widget_bootstrap_ticket_uuid(p_ticket->>'ticketId');
  v_device_id := public.widget_bootstrap_ticket_uuid(p_ticket->>'deviceId');
  v_installation_id := p_ticket->>'installationId';
  PERFORM public.widget_bootstrap_ticket_uuid(v_installation_id);
  v_bootstrap_nonce := public.widget_bootstrap_ticket_uuid(p_ticket->>'bootstrapNonce');
  v_instance_id := public.widget_bootstrap_ticket_uuid(p_ticket->>'instanceId');

  v_text := p_ticket->>'hostInstanceId';
  IF pg_catalog.jsonb_typeof(p_ticket->'hostInstanceId') IS DISTINCT FROM 'string'
    OR v_text IS NULL
    OR v_text !~ '^[1-9][0-9]{0,9}$'
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_HOST_INSTANCE' USING ERRCODE = '22023';
  END IF;
  v_host_number := v_text::BIGINT;
  IF v_host_number < 1 OR v_host_number > 2147483647 THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_HOST_INSTANCE' USING ERRCODE = '22023';
  END IF;
  v_host_instance_id := v_host_number::TEXT;

  v_size_bucket := p_ticket->>'sizeBucket';
  IF pg_catalog.jsonb_typeof(p_ticket->'sizeBucket') IS DISTINCT FROM 'string'
    OR v_size_bucket IS NULL
    OR pg_catalog.length(v_size_bucket) < 1
    OR pg_catalog.length(v_size_bucket) > 32
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_SIZE_BUCKET' USING ERRCODE = '22023';
  END IF;

  v_client_version := p_ticket->>'clientVersion';
  IF pg_catalog.jsonb_typeof(p_ticket->'clientVersion') IS DISTINCT FROM 'string'
    OR v_client_version IS NULL
    OR pg_catalog.length(v_client_version) < 1
    OR pg_catalog.length(v_client_version) > 128
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_CLIENT_VERSION' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.jsonb_typeof(p_ticket->'pendingPushToken') = 'null' THEN
    v_pending_push_token := NULL;
  ELSIF pg_catalog.jsonb_typeof(p_ticket->'pendingPushToken') = 'string' THEN
    v_pending_push_token := p_ticket->>'pendingPushToken';
    IF v_pending_push_token IS NULL
      OR pg_catalog.length(v_pending_push_token) < 1
      OR pg_catalog.length(v_pending_push_token) > 4096
    THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_PUSH_TOKEN' USING ERRCODE = '22023';
    END IF;
  ELSE
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_PUSH_TOKEN' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_typeof(p_ticket->'originOwnerUserId') = 'null' THEN
    v_origin_owner_user_id := NULL;
  ELSIF pg_catalog.jsonb_typeof(p_ticket->'originOwnerUserId') = 'string' THEN
    v_origin_owner_user_id := public.widget_bootstrap_ticket_uuid(
      p_ticket->>'originOwnerUserId'
    );
  ELSE
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_ORIGIN_OWNER' USING ERRCODE = '22023';
  END IF;

  IF v_phase = 'register' AND v_origin_owner_user_id IS NULL THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_ORIGIN_OWNER_REQUIRED' USING ERRCODE = '22023';
  END IF;

  v_secret_hash := p_ticket->>'secretHash';
  IF pg_catalog.jsonb_typeof(p_ticket->'secretHash') IS DISTINCT FROM 'string'
    OR v_secret_hash IS NULL
    OR v_secret_hash !~ '^[0-9a-f]{64}$'
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_SECRET_HASH' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_typeof(p_ticket->'deviceOwnerUserId') = 'null' THEN
    v_device_owner_user_id := NULL;
  ELSIF pg_catalog.jsonb_typeof(p_ticket->'deviceOwnerUserId') = 'string' THEN
    v_device_owner_user_id := public.widget_bootstrap_ticket_uuid(
      p_ticket->>'deviceOwnerUserId'
    );
  ELSE
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_DEVICE_OWNER' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_typeof(p_ticket->'deviceBindingGeneration') = 'null' THEN
    v_device_binding_generation := NULL;
  ELSIF pg_catalog.jsonb_typeof(p_ticket->'deviceBindingGeneration') = 'number'
    AND p_ticket->>'deviceBindingGeneration' ~ '^[1-9][0-9]{0,9}$'
    AND (p_ticket->>'deviceBindingGeneration')::BIGINT BETWEEN 1 AND 2147483647
  THEN
    v_device_binding_generation := (p_ticket->>'deviceBindingGeneration')::INTEGER;
  ELSE
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_DEVICE_GENERATION' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_typeof(p_ticket->'deviceTokenHash') = 'null' THEN
    v_device_token_hash := NULL;
  ELSIF pg_catalog.jsonb_typeof(p_ticket->'deviceTokenHash') = 'string'
    AND p_ticket->>'deviceTokenHash' ~ '^[0-9a-f]{64}$'
  THEN
    v_device_token_hash := p_ticket->>'deviceTokenHash';
  ELSE
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_DEVICE_TOKEN_HASH' USING ERRCODE = '22023';
  END IF;

  IF v_device_owner_user_id IS NULL THEN
    IF v_device_binding_generation IS NOT NULL OR v_device_token_hash IS NOT NULL THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_DEVICE_SNAPSHOT' USING ERRCODE = '22023';
    END IF;
  ELSIF v_device_binding_generation IS NULL THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_DEVICE_SNAPSHOT' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_typeof(p_ticket->'issuedAtMs') IS DISTINCT FROM 'number' THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_ISSUED_AT' USING ERRCODE = '22023';
  END IF;
  v_text := p_ticket->>'issuedAtMs';
  IF v_text IS NULL OR v_text !~ '^[0-9]{1,15}$' THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_ISSUED_AT' USING ERRCODE = '22023';
  END IF;
  v_issued_at_ms := v_text::BIGINT;

  IF pg_catalog.jsonb_typeof(p_ticket->'expiresAtMs') IS DISTINCT FROM 'number' THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_EXPIRES_AT' USING ERRCODE = '22023';
  END IF;
  v_text := p_ticket->>'expiresAtMs';
  IF v_text IS NULL OR v_text !~ '^[0-9]{1,15}$' THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INVALID_EXPIRES_AT' USING ERRCODE = '22023';
  END IF;
  v_expires_at_ms := v_text::BIGINT;

  v_now_ms := pg_catalog.floor(
    EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000
  )::BIGINT;
  IF v_issued_at_ms < 0
    OR v_expires_at_ms <= v_issued_at_ms
    OR v_expires_at_ms - v_issued_at_ms <> 300000
    OR v_now_ms < v_issued_at_ms - 15000
    OR v_now_ms >= v_expires_at_ms
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_TICKET_EXPIRED' USING ERRCODE = '22023';
  END IF;

  v_digest := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(p_ticket::TEXT, 'UTF8'),
      'sha256'
    ),
    'hex'
  );

  RETURN pg_catalog.jsonb_build_object(
    'ticketId', v_ticket_id,
    'phase', v_phase,
    'deviceId', v_device_id,
    'installationId', v_installation_id,
    'hostInstanceId', v_host_instance_id,
    'bootstrapNonce', v_bootstrap_nonce,
    'instanceId', v_instance_id,
    'sizeBucket', v_size_bucket,
    'clientVersion', v_client_version,
    'pendingPushToken', v_pending_push_token,
    'originOwnerUserId', v_origin_owner_user_id,
    'secretHash', v_secret_hash,
    'deviceOwnerUserId', v_device_owner_user_id,
    'deviceBindingGeneration', v_device_binding_generation,
    'deviceTokenHash', v_device_token_hash,
    'issuedAtMs', v_issued_at_ms,
    'expiresAtMs', v_expires_at_ms,
    'digest', v_digest
  );
END;
$widget_bootstrap_ticket_normalize$;

ALTER FUNCTION public.widget_bootstrap_ticket_normalize(JSONB, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.widget_bootstrap_ticket_normalize(JSONB, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.widget_bootstrap_ticket_normalize(JSONB, UUID) IS
  'Strict ticket shape, identity, owner-phase, and TTL validation shared by bootstrap redemption RPCs.';
CREATE OR REPLACE FUNCTION public.widget_bootstrap_ticket_resolve_device(
  p_device_id UUID,
  p_installation_id TEXT,
  p_secret_hash TEXT,
  p_lock BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $widget_bootstrap_ticket_resolve_device$
DECLARE
  v_by_id public.widget_devices%ROWTYPE;
  v_by_installation public.widget_devices%ROWTYPE;
BEGIN
  IF p_device_id IS NULL
    OR p_installation_id IS NULL
    OR p_secret_hash IS NULL
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 409,
      'code', 'WIDGET_BOOTSTRAP_IDENTITY_CONFLICT',
      'error', 'Widget bootstrap identity is not valid for the current device namespace'
    );
  END IF;

  IF COALESCE(p_lock, FALSE) THEN
    SELECT devices.* INTO v_by_id
    FROM public.widget_devices AS devices
    WHERE devices.id = p_device_id
    FOR UPDATE;

    SELECT devices.* INTO v_by_installation
    FROM public.widget_devices AS devices
    WHERE devices.platform = 'android-widget'
      AND devices.installation_id = p_installation_id
    FOR UPDATE;
  ELSE
    SELECT devices.* INTO v_by_id
    FROM public.widget_devices AS devices
    WHERE devices.id = p_device_id;

    SELECT devices.* INTO v_by_installation
    FROM public.widget_devices AS devices
    WHERE devices.platform = 'android-widget'
      AND devices.installation_id = p_installation_id;
  END IF;

  IF v_by_id.id IS NOT NULL THEN
    IF v_by_id.platform IS DISTINCT FROM 'android-widget'
      OR v_by_id.installation_id IS DISTINCT FROM p_installation_id
      OR v_by_id.secret_hash IS DISTINCT FROM p_secret_hash
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE,
        'status', 409,
        'code', 'WIDGET_BOOTSTRAP_IDENTITY_CONFLICT',
        'error', 'Widget bootstrap identity is not valid for the current device namespace'
      );
    END IF;
    IF v_by_installation.id IS NOT NULL
      AND v_by_installation.id IS DISTINCT FROM v_by_id.id
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE,
        'status', 409,
        'code', 'WIDGET_BOOTSTRAP_IDENTITY_CONFLICT',
        'error', 'Widget bootstrap identity is not valid for the current device namespace'
      );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'ok', TRUE,
      'state', 'existing',
      'deviceId', v_by_id.id,
      'userId', v_by_id.user_id,
      'platform', v_by_id.platform,
      'installationId', v_by_id.installation_id,
      'bindingGeneration', v_by_id.binding_generation,
      'tokenHash', v_by_id.token_hash,
      'revokedAt', v_by_id.revoked_at,
      'expiresAt', v_by_id.expires_at
    );
  END IF;

  IF v_by_installation.id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 409,
      'code', 'WIDGET_BOOTSTRAP_IDENTITY_CONFLICT',
      'error', 'Widget bootstrap identity is not valid for the current device namespace'
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'state', 'new');
END;
$widget_bootstrap_ticket_resolve_device$;

ALTER FUNCTION public.widget_bootstrap_ticket_resolve_device(UUID, TEXT, TEXT, BOOLEAN) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.widget_bootstrap_ticket_resolve_device(UUID, TEXT, TEXT, BOOLEAN)
  FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.widget_bootstrap_ticket_resolve_device(UUID, TEXT, TEXT, BOOLEAN) IS
  'Validates a ticket device identity against the exact device and installation namespaces, optionally locking rows.';
CREATE OR REPLACE FUNCTION public.widget_bootstrap_ticket_assert_device_snapshot(
  p_ticket JSONB,
  p_device_state JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $widget_bootstrap_ticket_assert_device_snapshot$
DECLARE
  v_snapshot_owner UUID := NULLIF(p_ticket->>'deviceOwnerUserId', '')::UUID;
  v_snapshot_generation INTEGER := NULLIF(p_ticket->>'deviceBindingGeneration', '')::INTEGER;
  v_snapshot_token_hash TEXT := NULLIF(p_ticket->>'deviceTokenHash', '');
  v_state TEXT := p_device_state->>'state';
BEGIN
  IF v_snapshot_owner IS NULL THEN
    IF v_state IS DISTINCT FROM 'new' THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_DEVICE_CHANGED',
        'error', 'Widget device namespace changed; start a fresh bootstrap attempt'
      );
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', TRUE);
  END IF;

  IF v_state IS DISTINCT FROM 'existing'
    OR p_device_state->>'userId' IS DISTINCT FROM v_snapshot_owner::TEXT
    OR (p_device_state->>'bindingGeneration')::INTEGER IS DISTINCT FROM v_snapshot_generation
    OR NULLIF(p_device_state->>'tokenHash', '') IS DISTINCT FROM v_snapshot_token_hash
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_DEVICE_CHANGED',
      'error', 'Widget device namespace changed; start a fresh bootstrap attempt'
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object('ok', TRUE);
END;
$widget_bootstrap_ticket_assert_device_snapshot$;

ALTER FUNCTION public.widget_bootstrap_ticket_assert_device_snapshot(JSONB, JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.widget_bootstrap_ticket_assert_device_snapshot(JSONB, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.widget_bootstrap_ticket_assert_device_snapshot(JSONB, JSONB) IS
  'Compares an issued ticket device snapshot with the current owner/generation/token namespace; absent devices must remain absent until the exact ticket consumes them.';

CREATE OR REPLACE FUNCTION public.inspect_widget_bootstrap_ticket(
  p_ticket JSONB,
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $inspect_widget_bootstrap_ticket$
DECLARE
  v_ticket JSONB;
  v_receipt public.widget_bootstrap_receipts%ROWTYPE;
  v_device JSONB;
  v_origin_owner UUID;
  v_ticket_id UUID;
  v_digest TEXT;
  v_snapshot JSONB;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_INVALID_OWNER',
      'error', 'Authenticated widget bootstrap owner is required'
    );
  END IF;

  v_ticket := public.widget_bootstrap_ticket_normalize(p_ticket, p_user_id);
  v_ticket_id := (v_ticket->>'ticketId')::UUID;
  v_digest := v_ticket->>'digest';
  v_origin_owner := NULLIF(v_ticket->>'originOwnerUserId', '')::UUID;

  IF v_origin_owner IS NOT NULL AND v_origin_owner IS DISTINCT FROM p_user_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_OWNER_CONFLICT',
      'error', 'Widget bootstrap ticket is pinned to another owner'
    );
  END IF;

  v_device := public.widget_bootstrap_ticket_resolve_device(
    (v_ticket->>'deviceId')::UUID,
    v_ticket->>'installationId',
    v_ticket->>'secretHash',
    FALSE
  );
  IF COALESCE((v_device->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_device;
  END IF;

  SELECT receipts.* INTO v_receipt
  FROM public.widget_bootstrap_receipts AS receipts
  WHERE receipts.ticket_id = v_ticket_id;

  IF FOUND THEN
    IF v_receipt.ticket_digest IS DISTINCT FROM v_digest
      OR v_receipt.user_id IS DISTINCT FROM p_user_id
      OR v_receipt.phase IS DISTINCT FROM v_ticket->>'phase'
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_TICKET_CONFLICT',
        'error', 'Widget bootstrap ticket conflicts with an existing receipt'
      );
    END IF;
    -- A historical receipt is evidence, not authority to resurrect a retired token.
    -- New, unconsumed tickets still reach the core so they can rotate/rebind.
    IF v_receipt.phase = 'register' AND NOT EXISTS (
      SELECT 1
      FROM public.widget_devices AS current_device
      JOIN public.widget_instances AS current_instance
        ON current_instance.id = v_receipt.instance_id
        AND current_instance.device_id = current_device.id
      WHERE current_device.id = v_receipt.device_id
        AND current_device.user_id = p_user_id
        AND current_device.platform = 'android-widget'
        AND current_device.installation_id = v_ticket->>'installationId'
        AND current_device.secret_hash = v_ticket->>'secretHash'
        AND current_device.revoked_at IS NULL
        AND current_device.expires_at > pg_catalog.clock_timestamp()
        AND current_device.expires_at = (v_receipt.result->>'expiresAt')::TIMESTAMPTZ
        AND current_device.token_hash = v_receipt.result->>'tokenHash'
        AND current_device.binding_generation = (v_receipt.result->>'bindingGeneration')::INTEGER
        AND current_instance.user_id = p_user_id
        AND current_instance.platform = 'android-widget'
        AND current_instance.host_instance_id = v_ticket->>'hostInstanceId'
        AND current_instance.size_bucket = v_ticket->>'sizeBucket'
        AND current_instance.binding_generation = current_device.binding_generation
        AND current_instance.uninstalled_at IS NULL
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_RECEIPT_STALE',
        'error', 'Widget binding changed; start a fresh bootstrap attempt'
      );
    END IF;
    IF v_receipt.phase = 'owner-context' THEN
      v_snapshot := public.widget_bootstrap_ticket_assert_device_snapshot(v_ticket, v_device);
      IF COALESCE((v_snapshot->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
        RETURN v_snapshot;
      END IF;
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'ok', TRUE, 'consumed', TRUE, 'result', v_receipt.result
    );
  END IF;

  v_snapshot := public.widget_bootstrap_ticket_assert_device_snapshot(v_ticket, v_device);
  IF COALESCE((v_snapshot->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_snapshot;
  END IF;

  RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'consumed', FALSE);
END;
$inspect_widget_bootstrap_ticket$;

ALTER FUNCTION public.inspect_widget_bootstrap_ticket(JSONB, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.inspect_widget_bootstrap_ticket(JSONB, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.inspect_widget_bootstrap_ticket(JSONB, UUID) TO service_role;
COMMENT ON FUNCTION public.inspect_widget_bootstrap_ticket(JSONB, UUID) IS
  'Read-only ticket inspection: validates TTL and identity, then reports whether the ticket has a same-owner receipt.';
CREATE OR REPLACE FUNCTION public.redeem_widget_bootstrap_context(
  p_ticket JSONB,
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $redeem_widget_bootstrap_context$
DECLARE
  v_ticket JSONB;
  v_ticket_id UUID;
  v_device_id UUID;
  v_installation_id TEXT;
  v_digest TEXT;
  v_origin_owner UUID;
  v_receipt public.widget_bootstrap_receipts%ROWTYPE;
  v_device JSONB;
  v_instance_id UUID;
  v_instance_count BIGINT;
  v_result JSONB;
  v_snapshot JSONB;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_INVALID_OWNER',
      'error', 'Authenticated widget bootstrap owner is required'
    );
  END IF;

  v_ticket := public.widget_bootstrap_ticket_normalize(p_ticket, p_user_id);
  IF v_ticket->>'phase' IS DISTINCT FROM 'owner-context' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_INVALID_PHASE',
      'error', 'Context redemption requires the owner-context ticket phase'
    );
  END IF;

  v_origin_owner := NULLIF(v_ticket->>'originOwnerUserId', '')::UUID;
  IF v_origin_owner IS NOT NULL AND v_origin_owner IS DISTINCT FROM p_user_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_OWNER_CONFLICT',
      'error', 'Widget bootstrap ticket is pinned to another owner'
    );
  END IF;

  v_ticket_id := (v_ticket->>'ticketId')::UUID;
  v_device_id := (v_ticket->>'deviceId')::UUID;
  v_installation_id := v_ticket->>'installationId';
  v_digest := v_ticket->>'digest';

  -- Global lock order: installation namespace -> device namespace ->
  -- ticket namespace -> device row -> receipt row.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'widget-installation:android-widget:' || v_installation_id, 0
    )
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-device:' || v_device_id::TEXT, 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-bootstrap-ticket:' || v_ticket_id::TEXT, 0)
  );

  PERFORM 1
  FROM public.widget_devices AS devices
  WHERE devices.id = v_device_id
  FOR UPDATE;

  SELECT receipts.* INTO v_receipt
  FROM public.widget_bootstrap_receipts AS receipts
  WHERE receipts.ticket_id = v_ticket_id
  FOR UPDATE;

  v_device := public.widget_bootstrap_ticket_resolve_device(
    v_device_id,
    v_installation_id,
    v_ticket->>'secretHash',
    TRUE
  );
  IF COALESCE((v_device->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_device;
  END IF;
  -- Lock waits must not extend the encrypted ticket's authorization window.
  -- Use the original payload; the normalized object also contains a digest.
  v_ticket := public.widget_bootstrap_ticket_normalize(p_ticket, p_user_id);

  IF v_receipt.ticket_id IS NOT NULL THEN
    IF v_receipt.ticket_digest IS DISTINCT FROM v_digest
      OR v_receipt.user_id IS DISTINCT FROM p_user_id
      OR v_receipt.phase IS DISTINCT FROM 'owner-context'
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_TICKET_CONFLICT',
        'error', 'Widget bootstrap ticket conflicts with an existing receipt'
      );
    END IF;
    v_snapshot := public.widget_bootstrap_ticket_assert_device_snapshot(v_ticket, v_device);
    IF COALESCE((v_snapshot->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
      RETURN v_snapshot;
    END IF;
    RETURN v_receipt.result;
  END IF;

  v_snapshot := public.widget_bootstrap_ticket_assert_device_snapshot(v_ticket, v_device);
  IF COALESCE((v_snapshot->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_snapshot;
  END IF;

  SELECT count(*), min(instances.id::TEXT)::UUID
  INTO v_instance_count, v_instance_id
  FROM public.widget_instances AS instances
  WHERE instances.device_id = v_device_id
    AND instances.user_id = p_user_id
    AND instances.host_instance_id = v_ticket->>'hostInstanceId';

  IF v_instance_count > 1 THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_HISTORY_AMBIGUOUS' USING ERRCODE = 'XX000';
  END IF;
  v_result := pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'protocolVersion', 3,
    'phase', 'owner-context',
    'ticketId', v_ticket_id,
    'ownerUserId', p_user_id,
    'deviceId', v_device_id,
    'installationId', v_installation_id,
    'hostInstanceId', v_ticket->>'hostInstanceId',
    'bootstrapNonce', (v_ticket->>'bootstrapNonce')::UUID,
    'instanceId', v_instance_id
  );

  INSERT INTO public.widget_bootstrap_receipts (
    ticket_id, ticket_digest, user_id, device_id, installation_id, phase,
    host_instance_id, bootstrap_nonce, instance_id, issued_at, expires_at, result
  ) VALUES (
    v_ticket_id,
    v_digest,
    p_user_id,
    v_device_id,
    v_installation_id,
    'owner-context',
    v_ticket->>'hostInstanceId',
    (v_ticket->>'bootstrapNonce')::UUID,
    (v_ticket->>'instanceId')::UUID,
    TIMESTAMPTZ 'epoch' + ((v_ticket->>'issuedAtMs')::DOUBLE PRECISION * INTERVAL '1 millisecond'),
    TIMESTAMPTZ 'epoch' + ((v_ticket->>'expiresAtMs')::DOUBLE PRECISION * INTERVAL '1 millisecond'),
    v_result
  )
  ON CONFLICT (ticket_id) DO NOTHING;

  IF NOT FOUND THEN
    SELECT receipts.* INTO v_receipt
    FROM public.widget_bootstrap_receipts AS receipts
    WHERE receipts.ticket_id = v_ticket_id
    FOR UPDATE;
    IF NOT FOUND
      OR v_receipt.ticket_digest IS DISTINCT FROM v_digest
      OR v_receipt.user_id IS DISTINCT FROM p_user_id
      OR v_receipt.phase IS DISTINCT FROM 'owner-context'
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_TICKET_CONFLICT',
        'error', 'Widget bootstrap ticket conflicts with an existing receipt'
      );
    END IF;
    RETURN v_receipt.result;
  END IF;

  RETURN v_result;
END;
$redeem_widget_bootstrap_context$;

ALTER FUNCTION public.redeem_widget_bootstrap_context(JSONB, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_widget_bootstrap_context(JSONB, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.redeem_widget_bootstrap_context(JSONB, UUID) TO service_role;
COMMENT ON FUNCTION public.redeem_widget_bootstrap_context(JSONB, UUID) IS
  'Consumes one owner-context ticket and returns exact authenticated-user host history without writing device or instance bindings.';
CREATE OR REPLACE FUNCTION public.apply_widget_bootstrap_ticket_binding(
  p_ticket JSONB,
  p_user_id UUID,
  p_device_patch JSONB,
  p_observed_device JSONB,
  p_instance JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $apply_widget_bootstrap_ticket_binding$
DECLARE
  v_ticket JSONB;
  v_ticket_id UUID;
  v_device_id UUID;
  v_installation_id TEXT;
  v_secret_hash TEXT;
  v_digest TEXT;
  v_origin_owner UUID;
  v_receipt public.widget_bootstrap_receipts%ROWTYPE;
  v_device_state JSONB;
  v_core JSONB;
  v_result JSONB;
  v_device public.widget_devices%ROWTYPE;
  v_instance public.widget_instances%ROWTYPE;
  v_observed JSONB;
  v_generation INTEGER;
  v_instance_id UUID;
  v_snapshot JSONB;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_INVALID_OWNER',
      'error', 'Authenticated widget bootstrap owner is required'
    );
  END IF;

  v_ticket := public.widget_bootstrap_ticket_normalize(p_ticket, p_user_id);
  IF v_ticket->>'phase' IS DISTINCT FROM 'register' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_INVALID_PHASE',
      'error', 'Binding redemption requires the register ticket phase'
    );
  END IF;

  v_origin_owner := NULLIF(v_ticket->>'originOwnerUserId', '')::UUID;
  IF v_origin_owner IS NULL OR v_origin_owner IS DISTINCT FROM p_user_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_OWNER_CONFLICT',
      'error', 'Widget bootstrap ticket is pinned to another owner'
    );
  END IF;

  IF p_device_patch IS NULL
    OR pg_catalog.jsonb_typeof(p_device_patch) IS DISTINCT FROM 'object'
    OR p_instance IS NULL
    OR pg_catalog.jsonb_typeof(p_instance) IS DISTINCT FROM 'object'
    OR (p_observed_device IS NOT NULL
        AND pg_catalog.jsonb_typeof(p_observed_device) NOT IN ('object', 'null'))
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_INVALID_PATCH',
      'error', 'Widget bootstrap binding requires an object device patch and instance'
    );
  END IF;

  v_ticket_id := (v_ticket->>'ticketId')::UUID;
  v_device_id := (v_ticket->>'deviceId')::UUID;
  v_installation_id := v_ticket->>'installationId';
  v_secret_hash := v_ticket->>'secretHash';
  v_digest := v_ticket->>'digest';

  IF p_device_patch->>'id' IS DISTINCT FROM v_ticket->>'deviceId'
    OR p_device_patch->>'user_id' IS DISTINCT FROM p_user_id::TEXT
    OR p_device_patch->>'platform' IS DISTINCT FROM 'android-widget'
    OR p_device_patch->>'installation_id' IS DISTINCT FROM v_installation_id
    OR p_device_patch->>'secret_hash' IS DISTINCT FROM v_secret_hash
    OR p_device_patch->>'action' IS NULL
    OR p_device_patch->>'action' NOT IN ('register', 'rotate')
    OR p_device_patch->>'token_hash' IS NULL
    OR p_device_patch->>'token_hash' !~ '^[0-9a-f]{64}$'
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_PATCH_MISMATCH',
      'error', 'Widget bootstrap device patch does not match the ticket identity'
    );
  END IF;

  IF p_instance->>'id' IS DISTINCT FROM v_ticket->>'instanceId'
    OR p_instance->>'host_instance_id' IS DISTINCT FROM v_ticket->>'hostInstanceId'
    OR p_instance->>'size_bucket' IS DISTINCT FROM v_ticket->>'sizeBucket'
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_PATCH_MISMATCH',
      'error', 'Widget bootstrap instance does not match the ticket scope'
    );
  END IF;

  IF v_ticket->'pendingPushToken' = 'null'::JSONB THEN
    IF p_device_patch ? 'push_token' THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_PATCH_MISMATCH',
        'error', 'Widget bootstrap device patch contains an unexpected push token'
      );
    END IF;
  ELSIF p_device_patch->>'push_token' IS DISTINCT FROM v_ticket->>'pendingPushToken' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_PATCH_MISMATCH',
      'error', 'Widget bootstrap device patch does not match the ticket push token'
    );
  END IF;
  IF p_observed_device IS NOT NULL
    AND pg_catalog.jsonb_typeof(p_observed_device) = 'object'
  THEN
    IF p_observed_device->>'id' IS DISTINCT FROM v_ticket->>'deviceId'
      OR p_observed_device->>'platform' IS DISTINCT FROM 'android-widget'
      OR p_observed_device->>'installation_id' IS DISTINCT FROM v_installation_id
      OR p_observed_device->>'secret_hash' IS DISTINCT FROM v_secret_hash
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 400, 'code', 'WIDGET_BOOTSTRAP_PATCH_MISMATCH',
        'error', 'Widget bootstrap observed device does not match the ticket identity'
      );
    END IF;
    v_observed := p_observed_device;
  ELSE
    v_observed := NULL;
  END IF;

  -- Global lock order: installation namespace -> device namespace ->
  -- ticket namespace -> device row -> receipt row -> core rows.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'widget-installation:android-widget:' || v_installation_id, 0
    )
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-device:' || v_device_id::TEXT, 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('widget-bootstrap-ticket:' || v_ticket_id::TEXT, 0)
  );

  PERFORM 1
  FROM public.widget_devices AS devices
  WHERE devices.id = v_device_id
  FOR UPDATE;

  SELECT receipts.* INTO v_receipt
  FROM public.widget_bootstrap_receipts AS receipts
  WHERE receipts.ticket_id = v_ticket_id
  FOR UPDATE;

  v_device_state := public.widget_bootstrap_ticket_resolve_device(
    v_device_id,
    v_installation_id,
    v_secret_hash,
    TRUE
  );
  IF COALESCE((v_device_state->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_device_state;
  END IF;
  -- Lock waits must not extend the encrypted ticket's authorization window.
  -- Use the original payload; the normalized object also contains a digest.
  v_ticket := public.widget_bootstrap_ticket_normalize(p_ticket, p_user_id);

  IF v_receipt.ticket_id IS NOT NULL THEN
    IF v_receipt.ticket_digest IS DISTINCT FROM v_digest
      OR v_receipt.user_id IS DISTINCT FROM p_user_id
      OR v_receipt.phase IS DISTINCT FROM 'register'
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_TICKET_CONFLICT',
        'error', 'Widget bootstrap ticket conflicts with an existing receipt'
      );
    END IF;
    -- A historical receipt is evidence, not authority to resurrect a retired token.
    -- New, unconsumed tickets still reach the core so they can rotate/rebind.
    IF v_receipt.phase = 'register' AND NOT EXISTS (
      SELECT 1
      FROM public.widget_devices AS current_device
      JOIN public.widget_instances AS current_instance
        ON current_instance.id = v_receipt.instance_id
        AND current_instance.device_id = current_device.id
      WHERE current_device.id = v_receipt.device_id
        AND current_device.user_id = p_user_id
        AND current_device.platform = 'android-widget'
        AND current_device.installation_id = v_ticket->>'installationId'
        AND current_device.secret_hash = v_ticket->>'secretHash'
        AND current_device.revoked_at IS NULL
        AND current_device.expires_at > pg_catalog.clock_timestamp()
        AND current_device.expires_at = (v_receipt.result->>'expiresAt')::TIMESTAMPTZ
        AND current_device.token_hash = v_receipt.result->>'tokenHash'
        AND current_device.binding_generation = (v_receipt.result->>'bindingGeneration')::INTEGER
        AND current_instance.user_id = p_user_id
        AND current_instance.platform = 'android-widget'
        AND current_instance.host_instance_id = v_ticket->>'hostInstanceId'
        AND current_instance.size_bucket = v_ticket->>'sizeBucket'
        AND current_instance.binding_generation = current_device.binding_generation
        AND current_instance.uninstalled_at IS NULL
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'WIDGET_BOOTSTRAP_RECEIPT_STALE',
        'error', 'Widget binding changed; start a fresh bootstrap attempt'
      );
    END IF;
    RETURN v_receipt.result;
  END IF;

  v_snapshot := public.widget_bootstrap_ticket_assert_device_snapshot(v_ticket, v_device_state);
  IF COALESCE((v_snapshot->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_snapshot;
  END IF;

  v_core := public.apply_widget_register_binding(
    p_user_id,
    p_device_patch,
    v_observed,
    p_instance
  );
  IF COALESCE((v_core->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RETURN v_core;
  END IF;

  IF v_core->>'device_id' IS DISTINCT FROM v_device_id::TEXT THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_CORE_DEVICE_MISMATCH' USING ERRCODE = 'XX000';
  END IF;
  v_generation := (v_core->>'binding_generation')::INTEGER;
  v_instance_id := NULLIF(v_core->>'instance_id', '')::UUID;
  IF v_instance_id IS NULL
    OR v_instance_id IS DISTINCT FROM (v_ticket->>'instanceId')::UUID
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_CORE_INSTANCE_MISMATCH' USING ERRCODE = 'XX000';
  END IF;
  SELECT devices.* INTO v_device
  FROM public.widget_devices AS devices
  WHERE devices.id = v_device_id;
  IF NOT FOUND
    OR v_device.user_id IS DISTINCT FROM p_user_id
    OR v_device.platform IS DISTINCT FROM 'android-widget'
    OR v_device.installation_id IS DISTINCT FROM v_installation_id
    OR v_device.secret_hash IS DISTINCT FROM v_secret_hash
    OR v_device.binding_generation IS DISTINCT FROM v_generation
    OR v_device.token_hash IS DISTINCT FROM p_device_patch->>'token_hash'
    OR v_device.expires_at IS DISTINCT FROM NULLIF(p_device_patch->>'expires_at', '')::TIMESTAMPTZ
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_DEVICE_READBACK_MISMATCH' USING ERRCODE = 'XX000';
  END IF;

  SELECT instances.* INTO v_instance
  FROM public.widget_instances AS instances
  WHERE instances.id = v_instance_id;
  IF NOT FOUND
    OR v_instance.device_id IS DISTINCT FROM v_device_id
    OR v_instance.user_id IS DISTINCT FROM p_user_id
    OR v_instance.platform IS DISTINCT FROM 'android-widget'
    OR v_instance.host_instance_id IS DISTINCT FROM v_ticket->>'hostInstanceId'
    OR v_instance.size_bucket IS DISTINCT FROM v_ticket->>'sizeBucket'
    OR v_instance.binding_generation IS DISTINCT FROM v_generation
    OR v_instance.uninstalled_at IS NOT NULL
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_INSTANCE_READBACK_MISMATCH' USING ERRCODE = 'XX000';
  END IF;

  v_result := pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'protocolVersion', 3,
    'phase', 'register',
    'ticketId', v_ticket_id,
    'ownerUserId', p_user_id,
    'deviceId', v_device_id,
    'installationId', v_installation_id,
    'hostInstanceId', v_ticket->>'hostInstanceId',
    'bootstrapNonce', (v_ticket->>'bootstrapNonce')::UUID,
    'instanceId', v_instance_id,
    'bindingGeneration', v_generation,
    'expiresAt', v_device.expires_at,
    'tokenHash', v_device.token_hash
  );

  INSERT INTO public.widget_bootstrap_receipts (
    ticket_id, ticket_digest, user_id, device_id, installation_id, phase,
    host_instance_id, bootstrap_nonce, instance_id, issued_at, expires_at, result
  ) VALUES (
    v_ticket_id,
    v_digest,
    p_user_id,
    v_device_id,
    v_installation_id,
    'register',
    v_ticket->>'hostInstanceId',
    (v_ticket->>'bootstrapNonce')::UUID,
    (v_ticket->>'instanceId')::UUID,
    TIMESTAMPTZ 'epoch' + ((v_ticket->>'issuedAtMs')::DOUBLE PRECISION * INTERVAL '1 millisecond'),
    TIMESTAMPTZ 'epoch' + ((v_ticket->>'expiresAtMs')::DOUBLE PRECISION * INTERVAL '1 millisecond'),
    v_result
  );

  RETURN v_result;
END;
$apply_widget_bootstrap_ticket_binding$;

ALTER FUNCTION public.apply_widget_bootstrap_ticket_binding(JSONB, UUID, JSONB, JSONB, JSONB)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.apply_widget_bootstrap_ticket_binding(JSONB, UUID, JSONB, JSONB, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_bootstrap_ticket_binding(JSONB, UUID, JSONB, JSONB, JSONB)
  TO service_role;
COMMENT ON FUNCTION public.apply_widget_bootstrap_ticket_binding(JSONB, UUID, JSONB, JSONB, JSONB) IS
  'Atomically applies the existing widget register binding core and commits one sanitized ticket receipt; core failures do not consume the ticket.';

CREATE OR REPLACE FUNCTION public.cleanup_widget_bootstrap_ticket_receipts(
  p_limit INTEGER DEFAULT 1000
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $cleanup_widget_bootstrap_ticket_receipts$
DECLARE
  v_limit INTEGER;
  v_deleted INTEGER;
BEGIN
  v_limit := LEAST(GREATEST(COALESCE(p_limit, 1000), 1), 1000);

  WITH doomed AS (
    SELECT receipts.ticket_id
    FROM public.widget_bootstrap_receipts AS receipts
    WHERE receipts.expires_at < pg_catalog.clock_timestamp() - INTERVAL '7 days'
    ORDER BY receipts.expires_at, receipts.ticket_id
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.widget_bootstrap_receipts AS receipts
  USING doomed
  WHERE receipts.ticket_id = doomed.ticket_id;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$cleanup_widget_bootstrap_ticket_receipts$;

ALTER FUNCTION public.cleanup_widget_bootstrap_ticket_receipts(INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cleanup_widget_bootstrap_ticket_receipts(INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_widget_bootstrap_ticket_receipts(INTEGER)
  TO service_role;
COMMENT ON FUNCTION public.cleanup_widget_bootstrap_ticket_receipts(INTEGER) IS
  'Deletes at most 1000 bootstrap receipts whose ticket expired more than seven days ago; no scheduler is installed.';

-- Postcondition: the receipt table and every bootstrap RPC are exactly the
-- reviewed shape and authority. A replayed definition either matches this
-- state or aborts; it never silently widens ACL, RLS or signature surface.
DO $widget_bootstrap_receipts_postcondition$
DECLARE
  v_table_oid OID := pg_catalog.to_regclass('public.widget_bootstrap_receipts');
  v_column_count INTEGER := 0;
  v_constraint_count INTEGER := 0;
  v_index_count INTEGER := 0;
  v_function_oid OID;
  v_function_signature TEXT;
BEGIN
  IF v_table_oid IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS class_row
    JOIN pg_catalog.pg_roles AS role_row ON role_row.oid = class_row.relowner
    WHERE class_row.oid = v_table_oid AND class_row.relkind = 'r'
      AND class_row.relpersistence = 'p' AND role_row.rolname = 'postgres'
  ) THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_POST_TABLE_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_column_count
  FROM pg_catalog.pg_attribute AS attribute_row
  WHERE attribute_row.attrelid = v_table_oid AND attribute_row.attnum > 0
    AND NOT attribute_row.attisdropped;
  SELECT count(*) INTO v_constraint_count
  FROM pg_catalog.pg_constraint AS constraint_row
  WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'c';
  SELECT count(*) INTO v_index_count
  FROM pg_catalog.pg_class AS index_class
  JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = index_class.oid
  WHERE index_meta.indrelid = v_table_oid AND index_class.relkind = 'i';
  IF v_column_count <> 13 OR v_constraint_count <> 7 OR v_index_count <> 3
    OR (SELECT count(*) FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'f') <> 1
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = v_table_oid AND constraint_row.contype = 'p'
        AND constraint_row.conname = 'widget_bootstrap_receipts_pkey'
        AND constraint_row.conkey = ARRAY[1]::SMALLINT[]
    )
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_POST_SHAPE_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  IF (SELECT count(*) FROM pg_catalog.pg_index AS index_meta
      WHERE index_meta.indrelid = v_table_oid
        AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) IN (
          'CREATE INDEX idx_widget_bootstrap_receipts_user ON public.widget_bootstrap_receipts USING btree (user_id)',
          'CREATE INDEX idx_widget_bootstrap_receipts_expiry ON public.widget_bootstrap_receipts USING btree (expires_at, ticket_id)'
        )) <> 2
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_POST_INDEX_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS class_row
    WHERE class_row.oid = v_table_oid AND class_row.relrowsecurity AND class_row.relforcerowsecurity
  )
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS policy_row WHERE policy_row.polrelid = v_table_oid)
    OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
      WHERE trigger_row.tgrelid = v_table_oid AND NOT trigger_row.tgisinternal
    )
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
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_POST_SECURITY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  FOREACH v_function_signature IN ARRAY ARRAY[
    'public.widget_bootstrap_ticket_uuid(text)',
    'public.widget_bootstrap_ticket_normalize(jsonb,uuid)',
    'public.widget_bootstrap_ticket_resolve_device(uuid,text,text,boolean)',
    'public.widget_bootstrap_ticket_assert_device_snapshot(jsonb,jsonb)',
    'public.inspect_widget_bootstrap_ticket(jsonb,uuid)',
    'public.redeem_widget_bootstrap_context(jsonb,uuid)',
    'public.apply_widget_bootstrap_ticket_binding(jsonb,uuid,jsonb,jsonb,jsonb)',
    'public.cleanup_widget_bootstrap_ticket_receipts(integer)'
  ]::TEXT[]
  LOOP
    v_function_oid := pg_catalog.to_regprocedure(v_function_signature);
    IF v_function_oid IS NULL OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS function_row
      WHERE function_row.oid = v_function_oid
        AND function_row.proowner = 'postgres'::regrole AND function_row.prosecdef
        AND function_row.proconfig = ARRAY['search_path=""']::TEXT[]
        AND function_row.prokind = 'f'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.aclexplode(COALESCE(function_row.proacl, pg_catalog.acldefault('f', function_row.proowner))) AS acl
          WHERE acl.grantee NOT IN (function_row.proowner, 'service_role'::regrole) OR acl.grantee = 0
        )
    ) THEN
      RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_POST_FUNCTION_AUTHORITY_DRIFT %', v_function_signature USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  IF NOT pg_catalog.has_function_privilege('service_role', 'public.inspect_widget_bootstrap_ticket(jsonb,uuid)', 'EXECUTE')
    OR NOT pg_catalog.has_function_privilege('service_role', 'public.redeem_widget_bootstrap_context(jsonb,uuid)', 'EXECUTE')
    OR NOT pg_catalog.has_function_privilege('service_role', 'public.apply_widget_bootstrap_ticket_binding(jsonb,uuid,jsonb,jsonb,jsonb)', 'EXECUTE')
    OR NOT pg_catalog.has_function_privilege('service_role', 'public.cleanup_widget_bootstrap_ticket_receipts(integer)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('anon', 'public.inspect_widget_bootstrap_ticket(jsonb,uuid)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('authenticated', 'public.inspect_widget_bootstrap_ticket(jsonb,uuid)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('anon', 'public.redeem_widget_bootstrap_context(jsonb,uuid)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('authenticated', 'public.redeem_widget_bootstrap_context(jsonb,uuid)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('anon', 'public.apply_widget_bootstrap_ticket_binding(jsonb,uuid,jsonb,jsonb,jsonb)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('authenticated', 'public.apply_widget_bootstrap_ticket_binding(jsonb,uuid,jsonb,jsonb,jsonb)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('service_role', 'public.widget_bootstrap_ticket_normalize(jsonb,uuid)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('service_role', 'public.widget_bootstrap_ticket_resolve_device(uuid,text,text,boolean)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('service_role', 'public.widget_bootstrap_ticket_assert_device_snapshot(jsonb,jsonb)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('service_role', 'public.widget_bootstrap_ticket_uuid(text)', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'WIDGET_BOOTSTRAP_RECEIPTS_POST_EXECUTE_ACL_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  RAISE NOTICE 'WIDGET_BOOTSTRAP_RECEIPTS_POSTCONDITION ok';
END
$widget_bootstrap_receipts_postcondition$;
COMMIT;
