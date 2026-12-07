BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Operation-bound structural pre/post manifest for keep-children deletes.
-- Candidate only: requires 20261206070000_task_structure_revision.sql.
-- This migration does not alter legacy sync_delete_tasks or client transport.
--
-- A manifest is trustworthy only when:
--   * the owner comes from auth.uid(), never from the payload;
--   * every member preimage is read under row lock inside this transaction;
--   * every member matches its explicit expected pre structure_revision;
--   * exactly the declared member set changes, with no missing or extra rows;
--   * forward and restore are each one database transaction.
-- Full task rows, title, content, attachments, tags and attention metadata are
-- deliberately not stored: restore writes structure fields only.

-- Never silently replace a same-signature manual hotfix. Absent signatures are
-- admitted for first install; exact reviewed prior/final bodies plus metadata
-- are admitted for convergence. Retain helper OIDs instead of DROP/CREATE.
DO $structure_function_preimages$
DECLARE expected record; existing record; function_oid oid;
BEGIN
  FOR expected IN
    SELECT * FROM (VALUES
      ('public.task_structure_manifest_digest(uuid, uuid, uuid, text, jsonb)', ARRAY['78f01f44b006512e0e87776682b0af5c']::text[], false, 'search_path=pg_catalog', 'sql', 'i'),
      ('public.task_structure_validate_members(jsonb)', ARRAY['a0e2a402c33afbb83e30c1629a2a778e']::text[], false, 'search_path=pg_catalog', 'plpgsql', 'v'),
      ('public.task_structure_assert_valid_tree(uuid)', ARRAY['9deab8f4819c773964f67467108a4f4a']::text[], false, 'search_path=pg_catalog, pg_temp', 'plpgsql', 'v'),
      ('public.sync_apply_task_structure_keep_children_v1(jsonb)', ARRAY['6352dcf23f585e69a5608d52a485ccea', 'e7b3f30625bfcaa460f5c9cf0c37b1c2']::text[], true, 'search_path=pg_catalog, pg_temp', 'plpgsql', 'v'),
      ('public.sync_restore_task_structure_operation_v1(jsonb)', ARRAY['463ffd2aef96b9fcd470b256d3d37f79', '0d5bc53b205a31a4b17c5368b8171ea7']::text[], true, 'search_path=pg_catalog, pg_temp', 'plpgsql', 'v'),
      ('public.sync_read_task_structure_members_v1(jsonb)', ARRAY['3a1b703a5bd43097b68910438e1e4394', '7576098bd853587ecb03e9b3ae907a14']::text[], true, 'search_path=pg_catalog, pg_temp', 'plpgsql', 'v'),
      ('public.sync_get_task_structure_operation_v1(jsonb)', ARRAY['069c0aebb4e3c4d04e84fc6a86678905', '1d31897edcbd22ba4694fc734e77ff6a']::text[], true, 'search_path=pg_catalog, pg_temp', 'plpgsql', 'v'),
      ('public.sync_get_task_structure_operation_for_task_v1(jsonb)', ARRAY['f38f5f79f5a3c917e8e9ee371009708a', '76c599f72ed4799ff19a2bfd9cf95fdb']::text[], true, 'search_path=pg_catalog, pg_temp', 'plpgsql', 'v')
    ) AS reviewed(signature, body_md5s, security_definer, search_path, language_name, volatility)
  LOOP
    function_oid := pg_catalog.to_regprocedure(expected.signature);
    IF function_oid IS NULL THEN CONTINUE; END IF;
    SELECT p.*, l.lanname INTO existing FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid=p.prolang WHERE p.oid=function_oid;
    IF pg_catalog.md5(pg_catalog.replace(existing.prosrc, chr(13)||chr(10), chr(10))) <> ALL(expected.body_md5s)
      OR existing.proowner IS DISTINCT FROM 'postgres'::regrole
      OR existing.prosecdef IS DISTINCT FROM expected.security_definer
      OR existing.proconfig IS DISTINCT FROM ARRAY[expected.search_path]::text[]
      OR existing.lanname IS DISTINCT FROM expected.language_name
      OR existing.provolatile::text IS DISTINCT FROM expected.volatility
      OR pg_catalog.has_function_privilege('anon', function_oid, 'EXECUTE')
      OR pg_catalog.has_function_privilege('service_role', function_oid, 'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated', function_oid, 'EXECUTE') IS DISTINCT FROM expected.security_definer
      OR EXISTS (
        SELECT 1 FROM pg_catalog.aclexplode(
          COALESCE(existing.proacl, pg_catalog.acldefault('f', existing.proowner))) a
        WHERE a.privilege_type <> 'EXECUTE' OR a.grantee NOT IN (existing.proowner,
          CASE WHEN expected.security_definer THEN 'authenticated'::regrole::oid ELSE existing.proowner END)
          OR (a.grantee <> existing.proowner AND a.is_grantable)
      )
    THEN
      RAISE EXCEPTION 'unreviewed task structure function: %', expected.signature;
    END IF;
  END LOOP;
END;
$structure_function_preimages$;

DO $preflight$
BEGIN
  IF to_regclass('public.tasks') IS NULL OR to_regclass('public.projects') IS NULL THEN
    RAISE EXCEPTION '20261207110000 requires public.tasks and public.projects';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.tasks'::regclass
      AND a.attname = 'structure_revision'
      AND NOT a.attisdropped
      AND a.atttypid = 'bigint'::regtype
      AND a.attnotnull
  ) THEN
    RAISE EXCEPTION '20261207110000 requires 20261206070000_task_structure_revision.sql';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.tasks'::regclass
      AND t.tgname = 'zz_task_structure_revision_guard'
      AND t.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION '20261207110000 requires the enabled structure revision trigger';
  END IF;
END;
$preflight$;

-- The global connection resurrection guard stays fail-closed for normal sync writes.
-- A keep-children restore may clear connection.deleted_at only while the trusted
-- SECURITY DEFINER restore function is executing as the manifest-table owner and
-- only for the exact connection ids pre-authorized in this transaction.
--
-- Reviewed-source gate: replace only the exact production preimage
-- (body_md5=7c2379ec42612b40d67ef36dd6f31951) or the exact postimage emitted by
-- this migration (body_md5=9dd156243dc3fb13d1f23839e5a52748). Unknown drift
-- fails closed before the global guard is rewritten.
DO $resurrection_guard_source_gate$
DECLARE
  v_oid OID := pg_catalog.to_regprocedure('public.prevent_soft_deleted_row_resurrection()');
  v_md5 TEXT;
  v_config TEXT;
  v_owner TEXT;
  v_security BOOLEAN;
BEGIN
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'prevent_soft_deleted_row_resurrection() is missing; review required';
  END IF;
  SELECT pg_catalog.md5(p.prosrc),
         pg_catalog.replace(COALESCE(pg_catalog.array_to_string(p.proconfig, ','), ''), ' ', ''),
         pg_catalog.pg_get_userbyid(p.proowner),
         p.prosecdef
    INTO v_md5, v_config, v_owner, v_security
    FROM pg_catalog.pg_proc p
   WHERE p.oid = v_oid;
  IF v_security IS DISTINCT FROM FALSE
    OR v_owner IS DISTINCT FROM 'postgres'
    OR v_config NOT IN ('search_path=public,pg_temp', 'search_path=pg_catalog,pg_temp')
    OR v_md5 NOT IN (
      '7c2379ec42612b40d67ef36dd6f31951',
      '9dd156243dc3fb13d1f23839e5a52748'
    ) THEN
    RAISE EXCEPTION 'prevent_soft_deleted_row_resurrection source drift; review required'
      USING DETAIL = pg_catalog.format(
        'md5=%s config=%s owner=%s secdef=%s', v_md5, v_config, v_owner, v_security
      );
  END IF;
  IF pg_catalog.has_function_privilege('anon', v_oid, 'EXECUTE')
    OR pg_catalog.has_function_privilege('authenticated', v_oid, 'EXECUTE')
    OR pg_catalog.has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'prevent_soft_deleted_row_resurrection ACL drift; review required';
  END IF;
END;
$resurrection_guard_source_gate$;

CREATE OR REPLACE FUNCTION public.prevent_soft_deleted_row_resurrection()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    IF TG_TABLE_NAME = 'connections'
      AND current_user = (
        SELECT pg_catalog.pg_get_userbyid(c.relowner)
        FROM pg_catalog.pg_class c
        WHERE c.oid = 'public.task_structure_operation_manifests'::REGCLASS
      )
      AND NEW.id::TEXT = ANY (
        pg_catalog.string_to_array(
          COALESCE(pg_catalog.current_setting('nanoflow.connection_structure_restore_ids', true), ''),
          ','
        )
      )
    THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'soft-deleted % row cannot be resurrected via sync write', TG_TABLE_NAME
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.format('id=%s old_deleted_at=%s', COALESCE(NEW.id::TEXT, '<unknown>'), OLD.deleted_at::TEXT),
            HINT = 'Pull latest remote state instead of clearing deleted_at.';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.prevent_soft_deleted_row_resurrection() FROM PUBLIC, anon, authenticated, service_role;

DO $resurrection_guard_postimage$
DECLARE
  v_md5 TEXT;
BEGIN
  SELECT pg_catalog.md5(p.prosrc) INTO v_md5
    FROM pg_catalog.pg_proc p
   WHERE p.oid = pg_catalog.to_regprocedure('public.prevent_soft_deleted_row_resurrection()');
  IF v_md5 IS DISTINCT FROM '9dd156243dc3fb13d1f23839e5a52748' THEN
    RAISE EXCEPTION 'prevent_soft_deleted_row_resurrection postimage mismatch'
      USING DETAIL = pg_catalog.format('md5=%s', v_md5);
  END IF;
END;
$resurrection_guard_postimage$;

CREATE TABLE IF NOT EXISTS public.task_structure_operation_manifests (
  operation_id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind = 'keep-children'),
  request_digest TEXT NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  manifest_digest TEXT NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  member_count INTEGER NOT NULL CONSTRAINT task_structure_operation_manifests_member_count_min CHECK (member_count >= 1),
  connection_count INTEGER NOT NULL DEFAULT 0 CHECK (connection_count >= 0),
  connection_manifest JSONB NOT NULL DEFAULT '[]'::JSONB CHECK (jsonb_typeof(connection_manifest) = 'array'),
  status TEXT NOT NULL CHECK (status IN ('applied', 'restored')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  restored_at TIMESTAMPTZ,
  restore_operation_id UUID,
  restore_request_digest TEXT CHECK (
    restore_request_digest IS NULL OR restore_request_digest ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT task_structure_operation_manifests_restore_shape CHECK (
    (status = 'applied' AND restored_at IS NULL AND restore_operation_id IS NULL
      AND restore_request_digest IS NULL)
    OR
    (status = 'restored' AND restored_at IS NOT NULL AND restore_operation_id IS NOT NULL
      AND restore_request_digest IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS public.task_structure_operation_members (
  operation_id UUID NOT NULL
    REFERENCES public.task_structure_operation_manifests(operation_id) ON DELETE CASCADE,
  task_id UUID NOT NULL,
  pre_structure_revision BIGINT NOT NULL CHECK (pre_structure_revision >= 0),
  post_structure_revision BIGINT NOT NULL,
  pre_parent_id UUID,
  pre_stage INTEGER,
  pre_order INTEGER,
  pre_rank NUMERIC,
  pre_x NUMERIC,
  pre_y NUMERIC,
  pre_short_id VARCHAR(20),
  pre_deleted_at TIMESTAMPTZ,
  pre_parking_meta JSONB,
  post_parent_id UUID,
  post_stage INTEGER,
  post_order INTEGER,
  post_rank NUMERIC,
  post_x NUMERIC,
  post_y NUMERIC,
  post_short_id VARCHAR(20),
  post_deleted_at TIMESTAMPTZ,
  post_parking_meta JSONB,
  PRIMARY KEY (operation_id, task_id),
  CONSTRAINT task_structure_operation_members_revision_forward
    CHECK (post_structure_revision > pre_structure_revision),
  CONSTRAINT task_structure_operation_members_structural_change CHECK (
    ROW(pre_parent_id, pre_stage, pre_order, pre_rank, pre_x, pre_y, pre_short_id, pre_deleted_at, pre_parking_meta)
      IS DISTINCT FROM
    ROW(post_parent_id, post_stage, post_order, post_rank, post_x, post_y, post_short_id, post_deleted_at, post_parking_meta)
  )
);

ALTER TABLE public.task_structure_operation_members
  ADD COLUMN IF NOT EXISTS pre_parking_meta JSONB,
  ADD COLUMN IF NOT EXISTS post_parking_meta JSONB;

ALTER TABLE public.task_structure_operation_manifests
  ADD COLUMN IF NOT EXISTS connection_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS connection_manifest JSONB NOT NULL DEFAULT '[]'::JSONB;

ALTER TABLE public.task_structure_operation_manifests
  DROP CONSTRAINT IF EXISTS task_structure_operation_manifests_member_count_check,
  DROP CONSTRAINT IF EXISTS task_structure_operation_manifests_member_count_min;
ALTER TABLE public.task_structure_operation_manifests
  ADD CONSTRAINT task_structure_operation_manifests_member_count_min CHECK (member_count >= 1);

ALTER TABLE public.task_structure_operation_members
  DROP CONSTRAINT IF EXISTS task_structure_operation_members_structural_change;
ALTER TABLE public.task_structure_operation_members
  ADD CONSTRAINT task_structure_operation_members_structural_change CHECK (
    ROW(pre_parent_id, pre_stage, pre_order, pre_rank, pre_x, pre_y, pre_short_id, pre_deleted_at, pre_parking_meta)
      IS DISTINCT FROM
    ROW(post_parent_id, post_stage, post_order, post_rank, post_x, post_y, post_short_id, post_deleted_at, post_parking_meta)
  );

CREATE INDEX IF NOT EXISTS idx_task_structure_manifests_owner_project
  ON public.task_structure_operation_manifests (owner_id, project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_structure_manifests_project_id
  ON public.task_structure_operation_manifests (project_id);
CREATE INDEX IF NOT EXISTS idx_task_structure_members_task
  ON public.task_structure_operation_members (task_id);

ALTER TABLE public.task_structure_operation_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_structure_operation_manifests FORCE ROW LEVEL SECURITY;
ALTER TABLE public.task_structure_operation_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_structure_operation_members FORCE ROW LEVEL SECURITY;
-- FORCE RLS applies even to the table owner. SECURITY DEFINER functions may
-- write only when their owner has BYPASSRLS (or is superuser); the post-create
-- preflight below refuses deployment instead of silently weakening FORCE.
-- Policies below are bound to the actual function owner, not a hard-coded role.
DROP POLICY IF EXISTS task_structure_manifests_owner_access
  ON public.task_structure_operation_manifests;
DROP POLICY IF EXISTS task_structure_members_owner_access
  ON public.task_structure_operation_members;

REVOKE ALL ON TABLE public.task_structure_operation_manifests
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.task_structure_operation_members
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.task_structure_manifest_digest(
  p_owner_id UUID,
  p_project_id UUID,
  p_operation_id UUID,
  p_kind TEXT,
  p_body JSONB
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
  SELECT encode(extensions.digest(
    convert_to(
      jsonb_build_object(
        'owner_id', p_owner_id,
        'project_id', p_project_id,
        'operation_id', p_operation_id,
        'kind', p_kind,
        'body', p_body
      )::text,
      'UTF8'
    ),
    'sha256'
  ), 'hex');
$function$;

REVOKE ALL ON FUNCTION public.task_structure_manifest_digest(uuid, uuid, uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- Validate the caller declaration without touching business rows.
CREATE OR REPLACE FUNCTION public.task_structure_validate_members(p_members JSONB)
RETURNS TABLE (
  task_id UUID,
  expected_pre_revision BIGINT,
  pre_parent_id UUID,
  pre_stage INTEGER,
  pre_order INTEGER,
  pre_rank NUMERIC,
  pre_x NUMERIC,
  pre_y NUMERIC,
  pre_short_id VARCHAR(20),
  pre_deleted_at TIMESTAMPTZ,
  pre_parking_meta JSONB,
  post_parent_id UUID,
  post_stage INTEGER,
  post_order INTEGER,
  post_rank NUMERIC,
  post_x NUMERIC,
  post_y NUMERIC,
  post_short_id VARCHAR(20),
  post_deleted_at TIMESTAMPTZ,
  post_parking_meta JSONB
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_count INTEGER;
  v_distinct INTEGER;
BEGIN
  IF p_members IS NULL OR jsonb_typeof(p_members) <> 'array'
    OR jsonb_array_length(p_members) < 1 THEN
    RAISE EXCEPTION 'keep-children member-set-incomplete' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_members) item
    WHERE jsonb_typeof(item) <> 'object'
  ) THEN
    RAISE EXCEPTION 'keep-children member must be an object' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_members) item
    WHERE NOT (item ?& ARRAY[
      'task_id','expected_pre_revision','parent_id','stage','order','rank','x','y','short_id','deleted_at','parking_meta',
      'post_parent_id','post_stage','post_order','post_rank','post_x','post_y','post_short_id','post_deleted_at','post_parking_meta'
    ])
  ) THEN
    RAISE EXCEPTION 'keep-children member is missing pre/post fields' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_members) item
    WHERE jsonb_typeof(item->'parking_meta') NOT IN ('object','null')
       OR jsonb_typeof(item->'post_parking_meta') NOT IN ('object','null')
  ) THEN
    RAISE EXCEPTION 'keep-children parking metadata must be object or null' USING ERRCODE = '22023';
  END IF;
  SELECT count(*), count(DISTINCT item->>'task_id')
    INTO v_count, v_distinct
  FROM jsonb_array_elements(p_members) item;
  IF v_count <> v_distinct THEN
    RAISE EXCEPTION 'keep-children duplicate member task_id' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT
    (item->>'task_id')::UUID,
    (item->>'expected_pre_revision')::BIGINT,
    NULLIF(item->>'parent_id', '')::UUID,
    NULLIF(item->>'stage', '')::INTEGER,
    (item->>'order')::INTEGER,
    (item->>'rank')::NUMERIC,
    (item->>'x')::NUMERIC,
    (item->>'y')::NUMERIC,
    NULLIF(item->>'short_id', '')::VARCHAR(20),
    NULLIF(item->>'deleted_at', '')::TIMESTAMPTZ,
    NULLIF(item->'parking_meta', 'null'::JSONB),
    NULLIF(item->>'post_parent_id', '')::UUID,
    NULLIF(item->>'post_stage', '')::INTEGER,
    (item->>'post_order')::INTEGER,
    (item->>'post_rank')::NUMERIC,
    (item->>'post_x')::NUMERIC,
    (item->>'post_y')::NUMERIC,
    NULLIF(item->>'post_short_id', '')::VARCHAR(20),
    NULLIF(item->>'post_deleted_at', '')::TIMESTAMPTZ,
    NULLIF(item->'post_parking_meta', 'null'::JSONB)
  FROM jsonb_array_elements(p_members) AS item;
END;
$function$;

REVOKE ALL ON FUNCTION public.task_structure_validate_members(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.task_structure_assert_valid_tree(p_project_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_active_count BIGINT;
  v_walk_count BIGINT;
  v_max_depth INTEGER;
BEGIN
  SELECT count(*) INTO v_active_count FROM public.tasks
  WHERE project_id = p_project_id AND deleted_at IS NULL;
  WITH RECURSIVE walk(id, parent_id, stage, depth, path) AS (
    SELECT t.id, t.parent_id, t.stage, 1, ARRAY[t.id]
    FROM public.tasks t
    WHERE t.project_id = p_project_id AND t.deleted_at IS NULL AND t.parent_id IS NULL
    UNION ALL
    SELECT c.id, c.parent_id, c.stage, w.depth + 1, w.path || c.id
    FROM walk w
    JOIN public.tasks c ON c.parent_id = w.id AND c.project_id = p_project_id AND c.deleted_at IS NULL
    WHERE w.depth < 100 AND NOT c.id = ANY(w.path)
  )
  SELECT count(*), COALESCE(max(depth), 0) INTO v_walk_count, v_max_depth FROM walk;
  IF v_walk_count <> v_active_count THEN
    RAISE EXCEPTION 'task structure tree has cycle/orphan/cross-project parent' USING ERRCODE = 'P0001';
  END IF;
  IF v_max_depth > 100 THEN
    RAISE EXCEPTION 'task structure tree exceeds max depth 100' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.tasks c JOIN public.tasks p
      ON p.id = c.parent_id AND p.project_id = c.project_id
    WHERE c.project_id = p_project_id AND c.deleted_at IS NULL AND p.deleted_at IS NULL
      AND c.stage IS NOT NULL AND p.stage IS NOT NULL AND c.stage <> p.stage + 1
  ) THEN
    RAISE EXCEPTION 'task structure tree has invalid stage depth' USING ERRCODE = 'P0001';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.task_structure_assert_valid_tree(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Forward: one transaction applies the complete keep-children structure and
-- writes the actual pre/post manifest. No caller-supplied preimage is trusted;
-- the declared structure values are compared with the locked actual rows.
CREATE OR REPLACE FUNCTION public.sync_apply_task_structure_keep_children_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_project_id UUID := NULLIF(payload->>'project_id', '')::UUID;
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_deleted_task_id UUID := NULLIF(payload->>'deleted_task_id', '')::UUID;
  v_members JSONB := payload->'members';
  v_connections JSONB := COALESCE(payload->'connections', '[]'::JSONB);
  v_request_digest TEXT;
  v_existing public.task_structure_operation_manifests%ROWTYPE;
  v_count INTEGER;
  v_declared_count INTEGER;
  v_actual_count INTEGER;
  v_direct_child_count INTEGER;
  v_changed_count INTEGER;
  v_connection_count INTEGER;
  v_actual_connection_count INTEGER;
  v_connection_manifest JSONB := '[]'::JSONB;
  v_pre_parent_id UUID;
  v_pre_parent_stage INTEGER;
  v_manifest_digest TEXT;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_deployment_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
BEGIN
  IF v_owner IS NULL OR v_project_id IS NULL OR v_operation_id IS NULL OR v_deleted_task_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  DROP TABLE IF EXISTS pg_temp._declared_members;
  CREATE TEMP TABLE _declared_members ON COMMIT DROP AS
  SELECT * FROM public.task_structure_validate_members(v_members);
  SELECT count(*) INTO v_declared_count FROM pg_temp._declared_members;
  IF v_declared_count < 1 THEN
    RAISE EXCEPTION 'keep-children member-set-incomplete' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_temp._declared_members m WHERE m.task_id = v_deleted_task_id) THEN
    RAISE EXCEPTION 'deleted_task_id must be a member' USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(v_connections) <> 'array'
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_connections) item
      WHERE jsonb_typeof(item) <> 'object' OR NOT (item ? 'connection_id')
    ) THEN
    RAISE EXCEPTION 'keep-children connections must be concrete objects' USING ERRCODE = '22023';
  END IF;
  DROP TABLE IF EXISTS pg_temp._declared_connections;
  CREATE TEMP TABLE _declared_connections ON COMMIT DROP AS
  SELECT DISTINCT (item->>'connection_id')::UUID AS connection_id
  FROM jsonb_array_elements(v_connections) AS item;
  IF (SELECT count(*) FROM pg_temp._declared_connections) <> jsonb_array_length(v_connections) THEN
    RAISE EXCEPTION 'keep-children duplicate connection_id' USING ERRCODE = '22023';
  END IF;

  v_request_digest := public.task_structure_manifest_digest(
    v_owner, v_project_id, v_operation_id, 'keep-children',
    jsonb_build_object(
      'members', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'task_id', m.task_id,
          'expected_pre_revision', m.expected_pre_revision::text,
          'parent_id', m.pre_parent_id, 'stage', m.pre_stage, 'order', m.pre_order,
          'rank', m.pre_rank, 'x', m.pre_x, 'y', m.pre_y, 'short_id', m.pre_short_id,
          'deleted_at', m.pre_deleted_at, 'parking_meta', m.pre_parking_meta,
          'post_parent_id', m.post_parent_id, 'post_stage', m.post_stage, 'post_order', m.post_order,
          'post_rank', m.post_rank, 'post_x', m.post_x, 'post_y', m.post_y,
          'post_short_id', m.post_short_id, 'post_deleted_at', m.post_deleted_at,
          'post_parking_meta', m.post_parking_meta
        ) ORDER BY m.task_id)
        FROM pg_temp._declared_members m
      ), '[]'::jsonb),
      'connections', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('connection_id', c.connection_id) ORDER BY c.connection_id)
        FROM pg_temp._declared_connections c
      ), '[]'::jsonb)
    )
  );

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_operation_id::text, 0));

  SELECT * INTO v_existing FROM public.task_structure_operation_manifests m
  WHERE m.operation_id = v_operation_id FOR UPDATE;

  -- Recheck the live project after locking the operation. This serializes owner
  -- transfers with replay/restore and keeps a retired project from exposing or
  -- mutating its structural recovery manifest.
  PERFORM 1 FROM public.projects p
  WHERE p.id = v_project_id AND p.owner_id = v_owner AND p.deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned_or_deleted');
  END IF;

  IF v_existing.operation_id IS NOT NULL THEN
    IF v_existing.owner_id <> v_owner OR v_existing.project_id <> v_project_id OR v_existing.kind <> 'keep-children' THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_identity_mismatch');
    END IF;
    IF v_existing.request_digest <> v_request_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_payload_mismatch');
    END IF;
    IF v_existing.status = 'restored' THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_already_restored', 'operation_id', v_operation_id);
    END IF;
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status,
      protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload
    ) VALUES (
      v_operation_id, v_owner, 'task-structure-keep-children', v_project_id, 'idempotent-replay',
      v_protocol, v_deployment_epoch, v_deployment_target, v_client_git, v_client_origin,
      jsonb_build_object(
        'status', 'idempotent-replay', 'operation_id', v_operation_id, 'project_id', v_project_id,
        'member_count', v_existing.member_count, 'connection_count', v_existing.connection_count,
        'request_digest', v_existing.request_digest, 'manifest_digest', v_existing.manifest_digest
      )
    ) ON CONFLICT (operation_id) DO NOTHING;
    RETURN jsonb_build_object(
      'status', 'idempotent-replay', 'operation_id', v_operation_id, 'project_id', v_project_id,
      'member_count', v_existing.member_count, 'connection_count', v_existing.connection_count,
      'request_digest', v_existing.request_digest, 'manifest_digest', v_existing.manifest_digest,
      'connection_manifest', v_existing.connection_manifest,
      'members', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'task_id', m.task_id, 'pre_revision', m.pre_structure_revision::text,
          'post_revision', m.post_structure_revision::text
        ) ORDER BY m.task_id)
        FROM public.task_structure_operation_members m WHERE m.operation_id = v_operation_id
      ), '[]'::jsonb)
    );
  END IF;

  PERFORM 1 FROM public.tasks t WHERE t.project_id = v_project_id ORDER BY t.id FOR UPDATE;

  SELECT count(*) INTO v_actual_count FROM public.tasks t
  WHERE t.project_id = v_project_id AND t.id IN (SELECT task_id FROM pg_temp._declared_members);
  IF v_actual_count <> v_declared_count THEN
    RAISE EXCEPTION 'keep-children member missing' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_temp._declared_members m
    JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_project_id
    WHERE t.structure_revision <> m.expected_pre_revision
      OR t.parent_id IS DISTINCT FROM m.pre_parent_id
      OR t.stage IS DISTINCT FROM m.pre_stage
      OR t."order" IS DISTINCT FROM m.pre_order
      OR t.rank IS DISTINCT FROM m.pre_rank
      OR t.x IS DISTINCT FROM m.pre_x
      OR t.y IS DISTINCT FROM m.pre_y
      OR t.short_id IS DISTINCT FROM m.pre_short_id
      OR t.deleted_at IS DISTINCT FROM m.pre_deleted_at
      OR t.parking_meta IS DISTINCT FROM m.pre_parking_meta
  ) THEN
    RAISE EXCEPTION 'keep-children declared preimage mismatch' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_temp._declared_members m
    JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_project_id
    WHERE m.pre_parent_id IS NOT DISTINCT FROM m.post_parent_id
      AND m.pre_stage IS NOT DISTINCT FROM m.post_stage
      AND m.pre_order IS NOT DISTINCT FROM m.post_order
      AND m.pre_rank IS NOT DISTINCT FROM m.post_rank
      AND m.pre_x IS NOT DISTINCT FROM m.post_x
      AND m.pre_y IS NOT DISTINCT FROM m.post_y
      AND m.pre_short_id IS NOT DISTINCT FROM m.post_short_id
      AND m.pre_deleted_at IS NOT DISTINCT FROM m.post_deleted_at
      AND m.pre_parking_meta IS DISTINCT FROM m.post_parking_meta
  ) THEN
    RAISE EXCEPTION 'keep-children parking-only member is not revisioned' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_temp._declared_members m WHERE m.pre_deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'keep-children member already deleted' USING ERRCODE = 'P0001';
  END IF;

  SELECT m.pre_parent_id INTO v_pre_parent_id FROM pg_temp._declared_members m WHERE m.task_id = v_deleted_task_id;
  IF v_pre_parent_id IS NOT NULL THEN
    SELECT t.stage INTO v_pre_parent_stage FROM public.tasks t
    WHERE t.id = v_pre_parent_id AND t.project_id = v_project_id AND t.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'keep-children deleted parent parent is not active' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT count(*) INTO v_direct_child_count FROM public.tasks t
  WHERE t.project_id = v_project_id AND t.parent_id = v_deleted_task_id AND t.deleted_at IS NULL;
  IF v_direct_child_count <> (
    SELECT count(*) FROM pg_temp._declared_members m
    WHERE m.pre_parent_id = v_deleted_task_id AND m.task_id <> v_deleted_task_id
  ) THEN
    RAISE EXCEPTION 'keep-children direct child set mismatch' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_temp._declared_members m
    WHERE m.task_id = v_deleted_task_id AND m.post_deleted_at IS NOT NULL
      AND m.post_stage IS NULL AND m.post_parking_meta IS NULL
      AND m.post_parent_id IS NOT DISTINCT FROM m.pre_parent_id
  ) THEN
    RAISE EXCEPTION 'keep-children deleted postimage invalid' USING ERRCODE = 'P0001';
  END IF;

  PERFORM 1
  FROM public.connections c
  WHERE c.project_id = v_project_id
    AND c.id IN (SELECT connection_id FROM pg_temp._declared_connections)
  ORDER BY c.id
  FOR UPDATE;

  SELECT count(*) INTO v_actual_connection_count
  FROM public.connections c
  WHERE c.project_id = v_project_id
    AND c.deleted_at IS NULL
    AND (c.source_id = v_deleted_task_id OR c.target_id = v_deleted_task_id);
  SELECT count(*) INTO v_connection_count FROM pg_temp._declared_connections;
  IF v_actual_connection_count <> v_connection_count THEN
    RAISE EXCEPTION 'keep-children connection set mismatch' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_temp._declared_connections d
    LEFT JOIN public.connections c
      ON c.id = d.connection_id
     AND c.project_id = v_project_id
     AND c.deleted_at IS NULL
     AND (c.source_id = v_deleted_task_id OR c.target_id = v_deleted_task_id)
    WHERE c.id IS NULL
  ) THEN
    RAISE EXCEPTION 'keep-children declared connection preimage mismatch' USING ERRCODE = 'P0001';
  END IF;

  DROP TABLE IF EXISTS pg_temp._connection_preimage;
  CREATE TEMP TABLE _connection_preimage ON COMMIT DROP AS
  SELECT c.id AS connection_id, c.project_id, c.source_id, c.target_id,
    c.title, c.description, c.updated_at, c.deleted_at, c.identity_version
  FROM public.connections c
  JOIN pg_temp._declared_connections d ON d.connection_id = c.id
  WHERE c.project_id = v_project_id;

  IF EXISTS (
    SELECT 1 FROM pg_temp._declared_members m
    WHERE m.task_id <> v_deleted_task_id AND (
      m.post_deleted_at IS NOT NULL
      OR (m.pre_parent_id = v_deleted_task_id AND m.post_parent_id IS DISTINCT FROM v_pre_parent_id)
      OR (m.pre_parent_id IS DISTINCT FROM v_deleted_task_id AND m.post_parent_id IS DISTINCT FROM m.pre_parent_id)
    )
  ) THEN
    RAISE EXCEPTION 'keep-children member role transition invalid' USING ERRCODE = 'P0001';
  END IF;

  DROP TABLE IF EXISTS pg_temp._preimage;
  CREATE TEMP TABLE _preimage ON COMMIT DROP AS
  SELECT t.id AS task_id, t.structure_revision AS pre_structure_revision,
    t.parent_id AS pre_parent_id, t.stage AS pre_stage, t."order" AS pre_order,
    t.rank AS pre_rank, t.x AS pre_x, t.y AS pre_y, t.short_id AS pre_short_id,
    t.deleted_at AS pre_deleted_at, t.parking_meta AS pre_parking_meta
  FROM public.tasks t
  WHERE t.project_id = v_project_id AND t.id IN (SELECT task_id FROM pg_temp._declared_members);

  UPDATE public.tasks t
  SET parent_id = m.post_parent_id, stage = m.post_stage, "order" = m.post_order,
      rank = m.post_rank, x = m.post_x, y = m.post_y, short_id = m.post_short_id,
      deleted_at = m.post_deleted_at, parking_meta = m.post_parking_meta, updated_at = now()
  FROM pg_temp._declared_members m
  WHERE t.id = m.task_id AND t.project_id = v_project_id;
  GET DIAGNOSTICS v_changed_count = ROW_COUNT;
  IF v_changed_count <> v_declared_count THEN
    RAISE EXCEPTION 'keep-children changed member count % != %', v_changed_count, v_declared_count USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_temp._preimage p
    JOIN public.tasks t ON t.id = p.task_id AND t.project_id = v_project_id
    JOIN pg_temp._declared_members m ON m.task_id = p.task_id
    WHERE t.structure_revision <> p.pre_structure_revision + 1
      OR t.parent_id IS DISTINCT FROM m.post_parent_id
      OR t.stage IS DISTINCT FROM m.post_stage
      OR t."order" IS DISTINCT FROM m.post_order
      OR t.rank IS DISTINCT FROM m.post_rank
      OR t.x IS DISTINCT FROM m.post_x
      OR t.y IS DISTINCT FROM m.post_y
      OR t.short_id IS DISTINCT FROM m.post_short_id
      OR t.deleted_at IS DISTINCT FROM m.post_deleted_at
      OR t.parking_meta IS DISTINCT FROM m.post_parking_meta
  ) THEN
    RAISE EXCEPTION 'keep-children postimage mismatch' USING ERRCODE = 'P0001';
  END IF;

  PERFORM public.task_structure_assert_valid_tree(v_project_id);

  UPDATE public.connections c
  SET deleted_at = (SELECT post_deleted_at FROM pg_temp._declared_members WHERE task_id = v_deleted_task_id),
      updated_at = now()
  FROM pg_temp._declared_connections d
  WHERE c.id = d.connection_id AND c.project_id = v_project_id;
  GET DIAGNOSTICS v_changed_count = ROW_COUNT;
  IF v_changed_count <> v_connection_count THEN
    RAISE EXCEPTION 'keep-children connection changed count % != %', v_changed_count, v_connection_count USING ERRCODE = 'P0001';
  END IF;

  DROP TABLE IF EXISTS pg_temp._connection_manifest_body;
  CREATE TEMP TABLE _connection_manifest_body ON COMMIT DROP AS
  SELECT p.connection_id, p.project_id AS pre_project_id, p.source_id AS pre_source_id,
    p.target_id AS pre_target_id, p.title AS pre_title, p.description AS pre_description,
    p.updated_at AS pre_updated_at, p.deleted_at AS pre_deleted_at, p.identity_version AS pre_identity_version,
    c.project_id AS post_project_id, c.source_id AS post_source_id, c.target_id AS post_target_id,
    c.title AS post_title, c.description AS post_description, c.updated_at AS post_updated_at,
    c.deleted_at AS post_deleted_at, c.identity_version AS post_identity_version
  FROM pg_temp._connection_preimage p
  JOIN public.connections c ON c.id = p.connection_id AND c.project_id = v_project_id;
  SELECT count(*) INTO v_connection_count FROM pg_temp._connection_manifest_body;
  IF v_connection_count <> (SELECT count(*) FROM pg_temp._declared_connections)
    OR EXISTS (
      SELECT 1 FROM pg_temp._connection_manifest_body m
      WHERE m.post_deleted_at IS DISTINCT FROM (
        SELECT post_deleted_at FROM pg_temp._declared_members WHERE task_id = v_deleted_task_id
      )
        OR m.post_project_id IS DISTINCT FROM m.pre_project_id
        OR m.post_source_id IS DISTINCT FROM m.pre_source_id
        OR m.post_target_id IS DISTINCT FROM m.pre_target_id
        OR m.post_identity_version IS DISTINCT FROM m.pre_identity_version
    ) THEN
    RAISE EXCEPTION 'keep-children connection postimage mismatch' USING ERRCODE = 'P0001';
  END IF;
  v_connection_manifest := COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'connection_id', m.connection_id,
      'pre_project_id', m.pre_project_id, 'pre_source_id', m.pre_source_id,
      'pre_target_id', m.pre_target_id, 'pre_title', m.pre_title,
      'pre_description', m.pre_description, 'pre_updated_at', m.pre_updated_at,
      'pre_deleted_at', m.pre_deleted_at, 'pre_identity_version', m.pre_identity_version,
      'post_project_id', m.post_project_id, 'post_source_id', m.post_source_id,
      'post_target_id', m.post_target_id, 'post_title', m.post_title,
      'post_description', m.post_description, 'post_updated_at', m.post_updated_at,
      'post_deleted_at', m.post_deleted_at, 'post_identity_version', m.post_identity_version
    ) ORDER BY m.connection_id)
    FROM pg_temp._connection_manifest_body m
  ), '[]'::JSONB);

  DROP TABLE IF EXISTS pg_temp._manifest_body;
  CREATE TEMP TABLE _manifest_body ON COMMIT DROP AS
  SELECT p.task_id, p.pre_structure_revision, t.structure_revision AS post_structure_revision,
    p.pre_parent_id, p.pre_stage, p.pre_order, p.pre_rank, p.pre_x, p.pre_y,
    p.pre_short_id, p.pre_deleted_at, p.pre_parking_meta,
    t.parent_id AS post_parent_id, t.stage AS post_stage, t."order" AS post_order,
    t.rank AS post_rank, t.x AS post_x, t.y AS post_y, t.short_id AS post_short_id,
    t.deleted_at AS post_deleted_at, t.parking_meta AS post_parking_meta
  FROM pg_temp._preimage p JOIN public.tasks t ON t.id = p.task_id AND t.project_id = v_project_id;
  SELECT count(*) INTO v_count FROM pg_temp._manifest_body;
  IF v_count <> v_declared_count THEN
    RAISE EXCEPTION 'keep-children manifest member count mismatch' USING ERRCODE = 'P0001';
  END IF;

  v_manifest_digest := public.task_structure_manifest_digest(
    v_owner, v_project_id, v_operation_id, 'manifest',
    jsonb_build_object('members', (SELECT jsonb_agg(jsonb_build_object(
      'task_id', m.task_id, 'pre_revision', m.pre_structure_revision::text,
      'post_revision', m.post_structure_revision::text,
      'pre_parent_id', m.pre_parent_id, 'pre_stage', m.pre_stage, 'pre_order', m.pre_order,
      'pre_rank', m.pre_rank, 'pre_x', m.pre_x, 'pre_y', m.pre_y, 'pre_short_id', m.pre_short_id,
      'pre_deleted_at', m.pre_deleted_at, 'pre_parking_meta', m.pre_parking_meta,
      'post_parent_id', m.post_parent_id, 'post_stage', m.post_stage, 'post_order', m.post_order,
      'post_rank', m.post_rank, 'post_x', m.post_x, 'post_y', m.post_y,
      'post_short_id', m.post_short_id, 'post_deleted_at', m.post_deleted_at,
      'post_parking_meta', m.post_parking_meta
    ) ORDER BY m.task_id) FROM pg_temp._manifest_body m), 'connections', v_connection_manifest)
  );

  INSERT INTO public.task_structure_operation_manifests (
    operation_id, owner_id, project_id, kind, request_digest, manifest_digest, member_count,
    connection_count, connection_manifest, status
  ) VALUES (v_operation_id, v_owner, v_project_id, 'keep-children', v_request_digest, v_manifest_digest,
    v_count, v_connection_count, v_connection_manifest, 'applied');

  INSERT INTO public.task_structure_operation_members (
    operation_id, task_id, pre_structure_revision, post_structure_revision,
    pre_parent_id, pre_stage, pre_order, pre_rank, pre_x, pre_y, pre_short_id, pre_deleted_at, pre_parking_meta,
    post_parent_id, post_stage, post_order, post_rank, post_x, post_y, post_short_id, post_deleted_at, post_parking_meta
  )
  SELECT v_operation_id, m.task_id, m.pre_structure_revision, m.post_structure_revision,
    m.pre_parent_id, m.pre_stage, m.pre_order, m.pre_rank, m.pre_x, m.pre_y, m.pre_short_id, m.pre_deleted_at, m.pre_parking_meta,
    m.post_parent_id, m.post_stage, m.post_order, m.post_rank, m.post_x, m.post_y, m.post_short_id, m.post_deleted_at, m.post_parking_meta
  FROM pg_temp._manifest_body m;

  -- Durable operation settlement: the manifest row is the inverse source of truth and
  -- sync_operation_log carries the same operation for uniform audit/replay diagnostics.
  -- Soft-deleted tasks/connections intentionally do NOT write irreversible tombstones,
  -- because those triggers would permanently block the exact restore path above.
  INSERT INTO public.sync_operation_log (
    operation_id, user_id, entity_type, entity_id, status,
    protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload
  ) VALUES (
    v_operation_id, v_owner, 'task-structure-keep-children', v_project_id, 'applied',
    v_protocol, v_deployment_epoch, v_deployment_target, v_client_git, v_client_origin,
    jsonb_build_object(
      'status', 'applied', 'operation_id', v_operation_id, 'project_id', v_project_id,
      'member_count', v_count, 'connection_count', v_connection_count,
      'request_digest', v_request_digest, 'manifest_digest', v_manifest_digest
    )
  ) ON CONFLICT (operation_id) DO NOTHING;

  RETURN jsonb_build_object(
    'status', 'applied', 'operation_id', v_operation_id, 'project_id', v_project_id,
    'member_count', v_count, 'connection_count', v_connection_count,
    'request_digest', v_request_digest, 'manifest_digest', v_manifest_digest,
    'connection_manifest', v_connection_manifest,
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'task_id', m.task_id, 'pre_revision', m.pre_structure_revision::text,
        'post_revision', m.post_structure_revision::text
      ) ORDER BY m.task_id) FROM pg_temp._manifest_body m
    ), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_apply_task_structure_keep_children_v1(jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_apply_task_structure_keep_children_v1(jsonb)
  TO authenticated;

-- Restore: only the exact stored postimage set is invertible. Any later
-- structural change or a missing member refuses the whole operation with zero
-- writes. The restore writes structure fields only, preserving later content.
CREATE OR REPLACE FUNCTION public.sync_restore_task_structure_operation_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_restore_operation_id UUID := NULLIF(payload->>'restore_operation_id', '')::UUID;
  v_manifest_digest TEXT := payload->>'manifest_digest';
  v_existing public.task_structure_operation_manifests%ROWTYPE;
  v_count INTEGER;
  v_deleted_task_id UUID;
  v_deleted_parent_count INTEGER;
  v_restore_digest TEXT;
  v_receipt JSONB := '[]'::jsonb;
BEGIN
  IF v_owner IS NULL OR v_operation_id IS NULL OR v_restore_operation_id IS NULL
    OR v_manifest_digest IS NULL OR v_manifest_digest !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  SELECT * INTO v_existing FROM public.task_structure_operation_manifests m
  WHERE m.operation_id = v_operation_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_not_found'); END IF;
  IF v_existing.owner_id <> v_owner OR v_existing.kind <> 'keep-children' THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'manifest_not_owned');
  END IF;

  PERFORM 1 FROM public.projects p
  WHERE p.id = v_existing.project_id AND p.owner_id = v_owner AND p.deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned_or_deleted');
  END IF;

  IF v_existing.manifest_digest <> v_manifest_digest THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_digest_mismatch');
  END IF;

  v_restore_digest := public.task_structure_manifest_digest(
    v_owner, v_existing.project_id, v_restore_operation_id, 'restore',
    jsonb_build_object('source_operation_id', v_operation_id, 'manifest_digest', v_manifest_digest)
  );

  IF v_existing.status = 'restored' THEN
    IF v_existing.restore_operation_id = v_restore_operation_id AND v_existing.restore_request_digest = v_restore_digest THEN
      RETURN jsonb_build_object(
        'status', 'idempotent-replay', 'operation_id', v_operation_id,
        'restore_operation_id', v_restore_operation_id, 'project_id', v_existing.project_id,
        'manifest_digest', v_manifest_digest, 'restored_count', v_existing.member_count,
        'connection_count', v_existing.connection_count,
        'restored_connection_count', v_existing.connection_count,
        'connection_ids', COALESCE((
          SELECT pg_catalog.jsonb_agg(item->>'connection_id' ORDER BY item->>'connection_id')
          FROM pg_catalog.jsonb_array_elements(v_existing.connection_manifest) item
        ), '[]'::jsonb),
        'members', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'task_id', m.task_id, 'restored_revision', (m.post_structure_revision + 1)::text
          ) ORDER BY m.task_id)
          FROM public.task_structure_operation_members m WHERE m.operation_id = v_operation_id
        ), '[]'::jsonb)
      );
    END IF;
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_already_restored');
  END IF;

  SELECT count(*) INTO v_count FROM public.task_structure_operation_members m WHERE m.operation_id = v_operation_id;
  IF v_count <> v_existing.member_count OR v_count < 1 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'member_count_mismatch');
  END IF;
  IF v_existing.connection_count <> jsonb_array_length(v_existing.connection_manifest)
    OR v_existing.connection_count <> (
      SELECT count(DISTINCT item->>'connection_id') FROM jsonb_array_elements(v_existing.connection_manifest) item
    ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'connection_count_mismatch');
  END IF;

  PERFORM 1 FROM public.tasks t WHERE t.project_id = v_existing.project_id ORDER BY t.id FOR UPDATE;

  IF (SELECT count(*) FROM public.tasks t WHERE t.project_id = v_existing.project_id
      AND t.id IN (SELECT m.task_id FROM public.task_structure_operation_members m WHERE m.operation_id = v_operation_id)) <> v_count THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'member_missing');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.task_structure_operation_members m
    JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_existing.project_id
    WHERE m.operation_id = v_operation_id
      AND (t.structure_revision <> m.post_structure_revision
        OR t.parent_id IS DISTINCT FROM m.post_parent_id
        OR t.stage IS DISTINCT FROM m.post_stage
        OR t."order" IS DISTINCT FROM m.post_order
        OR t.rank IS DISTINCT FROM m.post_rank
        OR t.x IS DISTINCT FROM m.post_x
        OR t.y IS DISTINCT FROM m.post_y
        OR t.short_id IS DISTINCT FROM m.post_short_id
        OR t.deleted_at IS DISTINCT FROM m.post_deleted_at
        OR t.parking_meta IS DISTINCT FROM m.post_parking_meta)
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'member_revision_or_postimage_mismatch');
  END IF;

  SELECT count(*) INTO v_deleted_parent_count
  FROM public.task_structure_operation_members m
  WHERE m.operation_id = v_operation_id AND m.pre_deleted_at IS NULL AND m.post_deleted_at IS NOT NULL;
  SELECT m.task_id INTO v_deleted_task_id
  FROM public.task_structure_operation_members m
  WHERE m.operation_id = v_operation_id AND m.pre_deleted_at IS NULL AND m.post_deleted_at IS NOT NULL
  LIMIT 1;
  IF v_deleted_parent_count <> 1 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'deleted_parent_identity_mismatch');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.tasks t
    WHERE t.project_id = v_existing.project_id AND t.parent_id = v_deleted_task_id AND t.deleted_at IS NULL
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'external_child_added_under_deleted_parent');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(v_existing.connection_manifest) AS m(
      connection_id UUID, post_project_id UUID, post_source_id UUID, post_target_id UUID,
      post_title TEXT, post_description TEXT, post_updated_at TIMESTAMPTZ,
      post_deleted_at TIMESTAMPTZ, post_identity_version INTEGER
    )
    LEFT JOIN public.connections c
      ON c.id = m.connection_id AND c.project_id = v_existing.project_id
    WHERE c.id IS NULL
      OR c.project_id IS DISTINCT FROM m.post_project_id
      OR c.source_id IS DISTINCT FROM m.post_source_id
      OR c.target_id IS DISTINCT FROM m.post_target_id
      OR c.title IS DISTINCT FROM m.post_title
      OR c.description IS DISTINCT FROM m.post_description
      OR c.updated_at IS DISTINCT FROM m.post_updated_at
      OR c.deleted_at IS DISTINCT FROM m.post_deleted_at
      OR c.identity_version IS DISTINCT FROM m.post_identity_version
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'connection_postimage_mismatch');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.connections c
    WHERE c.project_id = v_existing.project_id
      AND c.deleted_at IS NULL
      AND (c.source_id = v_deleted_task_id OR c.target_id = v_deleted_task_id)
      AND c.id NOT IN (
        SELECT (item->>'connection_id')::UUID FROM jsonb_array_elements(v_existing.connection_manifest) item
      )
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'external_connection_added_to_deleted_task');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.task_structure_operation_members m
    LEFT JOIN public.tasks p ON p.id = m.pre_parent_id AND p.project_id = v_existing.project_id
    LEFT JOIN public.task_structure_operation_members pm
      ON pm.operation_id = m.operation_id AND pm.task_id = m.pre_parent_id
    WHERE m.operation_id = v_operation_id AND m.pre_parent_id IS NOT NULL
      AND NOT (
        (pm.task_id IS NOT NULL AND pm.pre_deleted_at IS NULL)
        OR (pm.task_id IS NULL AND p.id IS NOT NULL AND p.deleted_at IS NULL)
      )
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'parent_not_restorable');
  END IF;

  UPDATE public.tasks t
  SET parent_id = m.pre_parent_id, stage = m.pre_stage, "order" = m.pre_order,
      rank = m.pre_rank, x = m.pre_x, y = m.pre_y, short_id = m.pre_short_id,
      deleted_at = m.pre_deleted_at, parking_meta = m.pre_parking_meta, updated_at = now()
  FROM public.task_structure_operation_members m
  WHERE m.operation_id = v_operation_id AND t.id = m.task_id AND t.project_id = v_existing.project_id;

  IF EXISTS (
    SELECT 1 FROM public.task_structure_operation_members m
    JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_existing.project_id
    WHERE m.operation_id = v_operation_id
      AND (t.structure_revision <> m.post_structure_revision + 1
        OR t.parent_id IS DISTINCT FROM m.pre_parent_id
        OR t.stage IS DISTINCT FROM m.pre_stage
        OR t."order" IS DISTINCT FROM m.pre_order
        OR t.rank IS DISTINCT FROM m.pre_rank
        OR t.x IS DISTINCT FROM m.pre_x
        OR t.y IS DISTINCT FROM m.pre_y
        OR t.short_id IS DISTINCT FROM m.pre_short_id
        OR t.deleted_at IS DISTINCT FROM m.pre_deleted_at
        OR t.parking_meta IS DISTINCT FROM m.pre_parking_meta)
  ) THEN
    RAISE EXCEPTION 'structure restore postcondition mismatch' USING ERRCODE = 'P0001';
  END IF;

  PERFORM public.task_structure_assert_valid_tree(v_existing.project_id);

  PERFORM pg_catalog.set_config(
    'nanoflow.connection_structure_restore_ids',
    COALESCE((
      SELECT pg_catalog.string_agg(item->>'connection_id', ',' ORDER BY item->>'connection_id')
      FROM pg_catalog.jsonb_array_elements(v_existing.connection_manifest) item
    ), ''),
    true
  );

  UPDATE public.connections c
  SET project_id = m.pre_project_id,
      source_id = m.pre_source_id,
      target_id = m.pre_target_id,
      title = m.pre_title,
      description = m.pre_description,
      updated_at = now(),
      deleted_at = m.pre_deleted_at,
      identity_version = m.pre_identity_version
  FROM jsonb_to_recordset(v_existing.connection_manifest) AS m(
    connection_id UUID, pre_project_id UUID, pre_source_id UUID, pre_target_id UUID,
    pre_title TEXT, pre_description TEXT, pre_updated_at TIMESTAMPTZ,
    pre_deleted_at TIMESTAMPTZ, pre_identity_version INTEGER
  )
  WHERE c.id = m.connection_id AND c.project_id = v_existing.project_id;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(v_existing.connection_manifest) AS m(
      connection_id UUID, pre_project_id UUID, pre_source_id UUID, pre_target_id UUID,
      pre_title TEXT, pre_description TEXT, pre_deleted_at TIMESTAMPTZ, pre_identity_version INTEGER
    )
    LEFT JOIN public.connections c
      ON c.id = m.connection_id AND c.project_id = v_existing.project_id
    WHERE c.id IS NULL
      OR c.project_id IS DISTINCT FROM m.pre_project_id
      OR c.source_id IS DISTINCT FROM m.pre_source_id
      OR c.target_id IS DISTINCT FROM m.pre_target_id
      OR c.title IS DISTINCT FROM m.pre_title
      OR c.description IS DISTINCT FROM m.pre_description
      OR c.deleted_at IS DISTINCT FROM m.pre_deleted_at
      OR c.identity_version IS DISTINCT FROM m.pre_identity_version
  ) THEN
    RAISE EXCEPTION 'connection restore postcondition mismatch' USING ERRCODE = 'P0001';
  END IF;

  PERFORM pg_catalog.set_config('nanoflow.connection_structure_restore_ids', '', true);

  UPDATE public.task_structure_operation_manifests m
  SET status = 'restored', restored_at = now(), restore_operation_id = v_restore_operation_id,
      restore_request_digest = v_restore_digest
  WHERE m.operation_id = v_operation_id;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'task_id', m.task_id, 'restored_revision', t.structure_revision::text
  ) ORDER BY m.task_id), '[]'::jsonb)
  INTO v_receipt
  FROM public.task_structure_operation_members m
  JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_existing.project_id
  WHERE m.operation_id = v_operation_id;

  RETURN jsonb_build_object(
    'status', 'applied', 'operation_id', v_operation_id,
    'restore_operation_id', v_restore_operation_id, 'project_id', v_existing.project_id,
    'manifest_digest', v_manifest_digest, 'restored_count', v_count,
    'connection_count', v_existing.connection_count,
    'restored_connection_count', v_existing.connection_count,
    'connection_ids', COALESCE((
          SELECT pg_catalog.jsonb_agg(item->>'connection_id' ORDER BY item->>'connection_id')
          FROM pg_catalog.jsonb_array_elements(v_existing.connection_manifest) item
        ), '[]'::jsonb), 'members', v_receipt
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_restore_task_structure_operation_v1(jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_restore_task_structure_operation_v1(jsonb)
  TO authenticated;

-- Exact structural readback for client preflight. Revision is always decimal text.
CREATE OR REPLACE FUNCTION public.sync_read_task_structure_members_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_project_id UUID := NULLIF(payload->>'project_id', '')::UUID;
  v_task_ids UUID[];
BEGIN
  IF v_owner IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;
  IF jsonb_typeof(payload->'task_ids') <> 'array' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'task_ids_must_be_array');
  END IF;
  SELECT array_agg(value::UUID)
    INTO v_task_ids
  FROM jsonb_array_elements_text(payload->'task_ids') AS value;
  IF v_task_ids IS NULL OR cardinality(v_task_ids) = 0 OR cardinality(v_task_ids) > 500 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid_task_ids');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.projects p
    WHERE p.id = v_project_id AND p.owner_id = v_owner AND p.deleted_at IS NULL
  ) THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned_or_deleted');
  END IF;
  IF (SELECT count(*) FROM public.tasks t
      WHERE t.project_id = v_project_id AND t.id = ANY(v_task_ids)) <> cardinality(v_task_ids) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'member_missing');
  END IF;
  RETURN jsonb_build_object(
    'status', 'ok',
    'project_id', v_project_id,
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'task_id', t.id,
        'structure_revision', t.structure_revision::text,
        'parent_id', t.parent_id,
        'stage', t.stage,
        'order', t."order",
        'rank', t.rank,
        'x', t.x,
        'y', t.y,
        'short_id', t.short_id,
        'deleted_at', t.deleted_at,
        'parking_meta', t.parking_meta
      ) ORDER BY t.id)
      FROM public.tasks t
      WHERE t.project_id = v_project_id AND t.id = ANY(v_task_ids)
    ), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_read_task_structure_members_v1(jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_read_task_structure_members_v1(jsonb)
  TO authenticated;

-- Owner-bound readback of the exact forward manifest and revision receipt.
CREATE OR REPLACE FUNCTION public.sync_get_task_structure_operation_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_existing public.task_structure_operation_manifests%ROWTYPE;
BEGIN
  IF v_owner IS NULL OR v_operation_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;
  SELECT * INTO v_existing
  FROM public.task_structure_operation_manifests m
  WHERE m.operation_id = v_operation_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_not_found');
  END IF;
  IF v_existing.owner_id <> v_owner OR v_existing.kind <> 'keep-children' THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'manifest_not_owned');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.projects p
    WHERE p.id = v_existing.project_id AND p.owner_id = v_owner AND p.deleted_at IS NULL
  ) THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned_or_deleted');
  END IF;
  RETURN jsonb_build_object(
    'status', 'ok',
    'manifest_status', v_existing.status,
    'operation_id', v_existing.operation_id,
    'project_id', v_existing.project_id,
    'member_count', v_existing.member_count,
    'connection_count', v_existing.connection_count,
    'request_digest', v_existing.request_digest,
    'manifest_digest', v_existing.manifest_digest,
    'connection_manifest', v_existing.connection_manifest,
    'restore_operation_id', v_existing.restore_operation_id,
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'task_id', m.task_id,
        'pre_revision', m.pre_structure_revision::text,
        'post_revision', m.post_structure_revision::text,
        'pre_parent_id', m.pre_parent_id,
        'pre_stage', m.pre_stage,
        'pre_order', m.pre_order,
        'pre_rank', m.pre_rank,
        'pre_x', m.pre_x,
        'pre_y', m.pre_y,
        'pre_short_id', m.pre_short_id,
        'pre_deleted_at', m.pre_deleted_at,
        'pre_parking_meta', m.pre_parking_meta,
        'post_parent_id', m.post_parent_id,
        'post_stage', m.post_stage,
        'post_order', m.post_order,
        'post_rank', m.post_rank,
        'post_x', m.post_x,
        'post_y', m.post_y,
        'post_short_id', m.post_short_id,
        'post_deleted_at', m.post_deleted_at,
        'post_parking_meta', m.post_parking_meta
      ) ORDER BY m.task_id)
      FROM public.task_structure_operation_members m
      WHERE m.operation_id = v_operation_id
    ), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_get_task_structure_operation_v1(jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_get_task_structure_operation_v1(jsonb)
  TO authenticated;

-- Owner/project/task-bound recovery lookup for a device that never saw the
-- original queue receipt. Only an applied keep-children manifest whose member
-- transition is exactly active -> deleted is eligible.
CREATE OR REPLACE FUNCTION public.sync_get_task_structure_operation_for_task_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_project_id UUID := NULLIF(payload->>'project_id', '')::UUID;
  v_deleted_task_id UUID := NULLIF(payload->>'deleted_task_id', '')::UUID;
  v_existing public.task_structure_operation_manifests%ROWTYPE;
BEGIN
  IF v_owner IS NULL OR v_project_id IS NULL OR v_deleted_task_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.projects p
    WHERE p.id = v_project_id AND p.owner_id = v_owner AND p.deleted_at IS NULL
  ) THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned_or_deleted');
  END IF;
  SELECT m.* INTO v_existing
  FROM public.task_structure_operation_manifests m
  JOIN public.task_structure_operation_members dm
    ON dm.operation_id = m.operation_id
  WHERE m.owner_id = v_owner
    AND m.project_id = v_project_id
    AND m.kind = 'keep-children'
    AND m.status = 'applied'
    AND dm.task_id = v_deleted_task_id
    AND dm.pre_deleted_at IS NULL
    AND dm.post_deleted_at IS NOT NULL
  ORDER BY m.created_at DESC, m.operation_id DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_not_found');
  END IF;
  RETURN jsonb_build_object(
    'status', 'ok',
    'manifest_status', v_existing.status,
    'operation_id', v_existing.operation_id,
    'project_id', v_existing.project_id,
    'deleted_task_id', v_deleted_task_id,
    'member_count', v_existing.member_count,
    'connection_count', v_existing.connection_count,
    'request_digest', v_existing.request_digest,
    'manifest_digest', v_existing.manifest_digest,
    'connection_manifest', v_existing.connection_manifest,
    'restore_operation_id', v_existing.restore_operation_id,
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'task_id', m.task_id,
        'pre_revision', m.pre_structure_revision::text,
        'post_revision', m.post_structure_revision::text,
        'pre_parent_id', m.pre_parent_id,
        'pre_stage', m.pre_stage,
        'pre_order', m.pre_order,
        'pre_rank', m.pre_rank,
        'pre_x', m.pre_x,
        'pre_y', m.pre_y,
        'pre_short_id', m.pre_short_id,
        'pre_deleted_at', m.pre_deleted_at,
        'pre_parking_meta', m.pre_parking_meta,
        'post_parent_id', m.post_parent_id,
        'post_stage', m.post_stage,
        'post_order', m.post_order,
        'post_rank', m.post_rank,
        'post_x', m.post_x,
        'post_y', m.post_y,
        'post_short_id', m.post_short_id,
        'post_deleted_at', m.post_deleted_at,
        'post_parking_meta', m.post_parking_meta
      ) ORDER BY m.task_id)
      FROM public.task_structure_operation_members m
      WHERE m.operation_id = v_existing.operation_id
    ), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_get_task_structure_operation_for_task_v1(jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_get_task_structure_operation_for_task_v1(jsonb)
  TO authenticated;

-- Every SECURITY DEFINER function below runs as its owner. FORCE RLS cannot be
-- bypassed by the table owner unless that role has BYPASSRLS or is superuser.
-- Fail the migration before exposing the RPCs if this invariant is false.
DO $force_rls_guard$
DECLARE
  v_owner NAME;
  v_bypass BOOLEAN;
  v_super BOOLEAN;
BEGIN
  SELECT r.rolname, r.rolbypassrls, r.rolsuper
    INTO v_owner, v_bypass, v_super
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.sync_apply_task_structure_keep_children_v1(jsonb)'::regprocedure;
  IF v_owner IS NULL OR NOT (v_bypass OR v_super) THEN
    RAISE EXCEPTION 'FORCE RLS requires a BYPASSRLS/superuser owner for keep-children RPCs';
  END IF;

  EXECUTE format(
    'CREATE POLICY task_structure_manifests_owner_access ON public.task_structure_operation_manifests FOR ALL TO %I USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid())',
    v_owner
  );
  EXECUTE format(
    'CREATE POLICY task_structure_members_owner_access ON public.task_structure_operation_members FOR ALL TO %I USING (EXISTS (SELECT 1 FROM public.task_structure_operation_manifests m WHERE m.operation_id = task_structure_operation_members.operation_id AND m.owner_id = auth.uid())) WITH CHECK (EXISTS (SELECT 1 FROM public.task_structure_operation_manifests m WHERE m.operation_id = task_structure_operation_members.operation_id AND m.owner_id = auth.uid()))',
    v_owner
  );
END;
$force_rls_guard$;
COMMENT ON TABLE public.task_structure_operation_manifests IS
  'Owner/project-bound keep-children structural operation manifest; never a full task backup.';
COMMENT ON TABLE public.task_structure_operation_members IS
  'Structural pre/post projections only; content and attachments are intentionally absent.';
COMMENT ON FUNCTION public.sync_apply_task_structure_keep_children_v1(jsonb) IS
  'Atomic keep-children forward with actual pre/post structure manifest and per-member revision/declaration CAS.';
COMMENT ON FUNCTION public.sync_restore_task_structure_operation_v1(jsonb) IS
  'Exact structural inverse for a stored keep-children manifest; content is preserved.';

NOTIFY pgrst, 'reload schema';

COMMIT;
