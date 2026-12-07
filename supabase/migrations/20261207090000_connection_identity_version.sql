BEGIN;
-- CONNECTION IDENTITY ROLLOUT (compatibility-first candidate, not yet published).
-- Missing rollout row means legacy: v1 writes keep the historical endpoint-unique
-- semantics and a capability header never changes the owner mode.
-- Only an explicit service_role rollout call may enable dual. Ordinary inserts,
-- legacy SQL, RPC replay and HTTP requests must never turn on floor 2.
-- Floor 2 is an audited hard gate, not part of normal connection writes.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.connection_identity_owner_floors (
  owner_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  floor SMALLINT NOT NULL DEFAULT 1 CHECK (floor IN (1, 2)),
  activated_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.connection_identity_owner_floors IS
  'Audited owner-level hard floor. Missing row means 1. Only service_role rollout may set floor 2.';
ALTER TABLE public.connection_identity_owner_floors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_identity_owner_floors FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.connection_identity_owner_floors FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.connection_identity_rollout (
  owner_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'legacy' CHECK (mode IN ('legacy', 'dual', 'hard')),
  reason TEXT,
  updated_by TEXT NOT NULL DEFAULT 'service_role',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.connection_identity_rollout IS
  'Owner rollout gate. Missing row means legacy. dual permits v2 writes while keeping legacy v1 compatible. hard additionally enables the irreversible floor-2 request gate.';
ALTER TABLE public.connection_identity_rollout ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_identity_rollout FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.connection_identity_rollout FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.connections
  ADD COLUMN IF NOT EXISTS identity_version SMALLINT NOT NULL DEFAULT 1;

DO $connection_identity_column$
DECLARE v_column RECORD;
BEGIN
  SELECT a.atttypid, a.attnotnull, a.attidentity, a.attgenerated,
         pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value
    INTO v_column
    FROM pg_catalog.pg_attribute a
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
   WHERE a.attrelid='public.connections'::regclass
     AND a.attname='identity_version' AND NOT a.attisdropped;
  IF NOT FOUND
     OR v_column.atttypid IS DISTINCT FROM 'smallint'::regtype
     OR NOT v_column.attnotnull
     OR v_column.default_value IS DISTINCT FROM '1'
     OR v_column.attidentity <> '' OR v_column.attgenerated <> '' THEN
    RAISE EXCEPTION 'unreviewed connections.identity_version column contract';
  END IF;
END;
$connection_identity_column$;

DO $connection_identity_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid='public.connections'::regclass AND c.contype='c' AND c.convalidated
      AND pg_catalog.pg_get_expr(c.conbin,c.conrelid)='(identity_version = ANY (ARRAY[1, 2]))') THEN
    ALTER TABLE public.connections
      ADD CONSTRAINT connections_identity_version_check CHECK (identity_version IN (1,2));
  END IF;
END;
$connection_identity_check$;

-- Header is a capability declaration only. It never mutates rollout state.
CREATE OR REPLACE FUNCTION public.connection_identity_request_is_v2()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE(
    (current_setting('request.headers', true)::jsonb)->>'x-nanoflow-connection-identity' = '2',
    false
  );
$function$;

CREATE OR REPLACE FUNCTION public.connection_identity_request_is_service_role()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE(
    (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb)->>'role' = 'service_role',
    false
  );
$function$;

CREATE OR REPLACE FUNCTION public.connection_identity_request_can_write_v2()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
  SELECT public.connection_identity_request_is_v2()
      OR public.connection_identity_request_is_service_role();
$function$;

CREATE OR REPLACE FUNCTION public.connection_identity_owner_mode()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE((
    SELECT r.mode
      FROM public.connection_identity_rollout r
     WHERE r.owner_id = auth.uid()
  ), 'legacy');
$function$;

CREATE OR REPLACE FUNCTION public.connection_identity_owner_floor()
RETURNS smallint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE((
    SELECT f.floor
      FROM public.connection_identity_owner_floors f
     WHERE f.owner_id = auth.uid()
  ), 1::smallint);
$function$;

-- Every legacy request takes the shared owner lock before reading mode. A hard
-- rollout takes the exclusive form, so an in-flight legacy request either
-- completes while the owner is still dual or observes hard after it commits.
CREATE OR REPLACE FUNCTION public.connection_identity_owner_floor_lock_shared()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE v_owner uuid := auth.uid();
BEGIN
  IF v_owner IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('nanoflow.connection.identity.floor'),
    hashtext(v_owner::text)
  );
END;
$function$;

-- Controlled rollout only. No ordinary connection write calls this function.
CREATE OR REPLACE FUNCTION public.set_connection_identity_rollout(
  p_owner_id uuid,
  p_mode text,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_floor smallint;
BEGIN
  IF NOT public.connection_identity_request_is_service_role() THEN
    RAISE EXCEPTION 'connection identity rollout requires service_role'
      USING ERRCODE='42501';
  END IF;
  IF p_owner_id IS NULL OR p_mode NOT IN ('legacy', 'dual', 'hard') THEN
    RAISE EXCEPTION 'invalid connection identity rollout'
      USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_owner_id) THEN
    RAISE EXCEPTION 'connection identity rollout owner missing'
      USING ERRCODE='23503';
  END IF;

  IF p_mode = 'hard' THEN
    PERFORM pg_advisory_xact_lock(
      hashtext('nanoflow.connection.identity.floor'),
      hashtext(p_owner_id::text)
    );
    INSERT INTO public.connection_identity_rollout(owner_id, mode, reason, updated_by, updated_at)
      VALUES (p_owner_id, 'hard', p_reason, 'service_role', now())
      ON CONFLICT (owner_id) DO UPDATE
        SET mode = 'hard', reason = EXCLUDED.reason,
            updated_by = 'service_role', updated_at = now();
    INSERT INTO public.connection_identity_owner_floors(owner_id, floor, activated_at, updated_at)
      VALUES (p_owner_id, 2, now(), now())
      ON CONFLICT (owner_id) DO UPDATE
        SET floor = 2,
            activated_at = COALESCE(public.connection_identity_owner_floors.activated_at, now()),
            updated_at = now();
    RETURN jsonb_build_object('owner_id', p_owner_id, 'mode', 'hard', 'floor', 2);
  END IF;

  SELECT f.floor INTO v_floor
    FROM public.connection_identity_owner_floors f
   WHERE f.owner_id = p_owner_id;
  IF v_floor = 2 THEN
    RAISE EXCEPTION 'connection identity hard floor cannot be lowered'
      USING ERRCODE='23514';
  END IF;

  INSERT INTO public.connection_identity_rollout(owner_id, mode, reason, updated_by, updated_at)
    VALUES (p_owner_id, p_mode, p_reason, 'service_role', now())
    ON CONFLICT (owner_id) DO UPDATE
      SET mode = EXCLUDED.mode, reason = EXCLUDED.reason,
          updated_by = 'service_role', updated_at = now();
  RETURN jsonb_build_object('owner_id', p_owner_id, 'mode', p_mode, 'floor', 1);
END;
$function$;

-- Owner-scoped capability read. Missing state, an unauth caller or a read error
-- fails closed to legacy in the client; it never has a side effect.
CREATE OR REPLACE FUNCTION public.get_connection_identity_capability()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  WITH state AS (
    SELECT public.connection_identity_owner_mode() AS mode,
           public.connection_identity_owner_floor() AS floor
  )
  SELECT jsonb_build_object(
    'mode', s.mode,
    'floor', s.floor,
    'v2_write_allowed', s.mode IN ('dual', 'hard')
  )
  FROM state s;
$function$;

-- Legacy requests are admitted in legacy and dual. Only hard mode rejects a
-- request without the v2 header. The shared lock is taken before mode/floor reads.
CREATE OR REPLACE FUNCTION public.enforce_connection_identity_request()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_owner uuid := auth.uid();
  v_role text := COALESCE(
    (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb)->>'role',
    ''
  );
  v_mode text;
  v_floor smallint;
BEGIN
  IF v_owner IS NULL OR v_role = 'service_role' THEN
    RETURN;
  END IF;
  IF public.connection_identity_request_is_v2() THEN
    RETURN;
  END IF;
  PERFORM public.connection_identity_owner_floor_lock_shared();
  v_mode := public.connection_identity_owner_mode();
  IF v_mode <> 'hard' THEN
    RETURN;
  END IF;
  v_floor := public.connection_identity_owner_floor();
  IF v_floor >= 2 THEN
    RAISE EXCEPTION 'UPGRADE_REQUIRED' USING ERRCODE='P0001';
  END IF;
  RAISE EXCEPTION 'connection identity hard rollout is missing floor 2'
    USING ERRCODE='P0001';
END;
$function$;

-- RLS must not expose v2 siblings to legacy requests. A v2-capable client sees
-- both versions; service_role bypasses RLS for maintenance.
CREATE OR REPLACE FUNCTION public.connection_identity_row_visible(p_identity_version smallint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE(p_identity_version, 1) = 1
      OR public.connection_identity_request_is_v2();
$function$;

REVOKE ALL ON FUNCTION public.connection_identity_request_is_v2() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_request_is_service_role() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_request_can_write_v2() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_owner_mode() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_owner_floor() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_owner_floor_lock_shared() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.set_connection_identity_rollout(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_connection_identity_capability() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enforce_connection_identity_request() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_row_visible(smallint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.connection_identity_row_visible(smallint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_connection_identity_capability() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_connection_identity_rollout(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.enforce_connection_identity_request()
  TO anon, authenticated, service_role, authenticator;

-- Install only when authenticator has no other pre-request hook. A conflicting
-- unknown external hook is a HOLD, never overwritten.
DO $connection_identity_hook$
DECLARE v_config text[];
BEGIN
  SELECT rolconfig INTO v_config FROM pg_roles WHERE rolname='authenticator';
  IF EXISTS (SELECT 1 FROM unnest(COALESCE(v_config, ARRAY[]::text[])) item
             WHERE item LIKE 'pgrst.db_pre_request=%') THEN
    IF NOT EXISTS (SELECT 1 FROM unnest(v_config) item
                   WHERE item = 'pgrst.db_pre_request=public.enforce_connection_identity_request') THEN
      RAISE EXCEPTION 'connection identity hook HOLD: authenticator already has an unknown pgrst.db_pre_request';
    END IF;
  ELSE
    ALTER ROLE authenticator SET pgrst.db_pre_request = 'public.enforce_connection_identity_request';
  END IF;
END;
$connection_identity_hook$;
NOTIFY pgrst, 'reload config';

-- Patch only the exact reviewed live helper body. This keeps v2 endpoint
-- tombstones independent while preserving the legacy endpoint uniqueness rule.
DO $connection_identity_rpc$
DECLARE
  v_fn oid := pg_catalog.to_regprocedure('public.sync_upsert_connection__unguarded_20260628(jsonb)');
  v_definition text;
  v_body text;
  v_body_md5 text;
  v_after text;
  v_after_md5 text;
  v_expected text;
  v_owner oid;
  v_secdef boolean;
  v_config text[];
  v_acl aclitem[];
  -- Exact p.prosrc md5 after the six reviewed replacements on the fdcb... preimage.
  v_final_body_md5 text := 'ff79a3724c4e11a28b387837b8c82413';
  v_version_anchor text := '  v_local_deleted TIMESTAMPTZ := NULLIF(payload->''connection''->>''deleted_at'', '''')::TIMESTAMPTZ;';
  v_version_decl text := v_version_anchor || chr(10) || '  v_identity_version SMALLINT := COALESCE((v_conn->>''identity_version'')::SMALLINT, 1);';
  v_tombstone_anchor text := '  IF v_endpoint_tombstone_deleted IS NOT NULL AND v_endpoint_tombstone_deleted >= v_local_freshness THEN';
  v_tombstone_guard text := '  IF v_endpoint_tombstone_deleted IS NOT NULL AND v_endpoint_tombstone_deleted >= v_local_freshness' || chr(10) || '    AND v_identity_version = 1 THEN';
  v_columns_anchor text := 'INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at)';
  v_columns_patched text := 'INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at, identity_version)';
  v_values_anchor text := '    NULLIF(v_conn->>''deleted_at'', '''')::TIMESTAMPTZ,' || chr(10) || '    NOW()';
  v_values_patched text := '    NULLIF(v_conn->>''deleted_at'', '''')::TIMESTAMPTZ,' || chr(10) || '    NOW(),' || chr(10) || '    v_identity_version';
  v_update_anchor text := '        updated_at = NOW()';
  v_update_patched text := v_update_anchor || ',' || chr(10) || '        identity_version = GREATEST(c.identity_version, EXCLUDED.identity_version)';
  v_floor_anchor text := '  SELECT ct.deleted_at INTO v_same_id_tombstone_deleted';
  v_floor_guard text := '  IF public.connection_identity_owner_floor() = 2' || chr(10)
    || '    AND NOT public.connection_identity_request_is_v2() THEN' || chr(10)
    || '    RAISE EXCEPTION ''UPGRADE_REQUIRED'' USING ERRCODE=''P0001'';' || chr(10)
    || '  END IF;' || chr(10);
BEGIN
  IF v_fn IS NULL THEN RAISE EXCEPTION 'connection upsert helper missing'; END IF;
  SELECT replace(pg_catalog.pg_get_functiondef(v_fn),chr(13)||chr(10),chr(10)),
         replace(p.prosrc,chr(13)||chr(10),chr(10)),
         p.proowner,p.prosecdef,p.proconfig,p.proacl
    INTO v_definition,v_body,v_owner,v_secdef,v_config,v_acl
    FROM pg_catalog.pg_proc p WHERE p.oid=v_fn;
  IF v_owner IS DISTINCT FROM 'postgres'::regrole
     OR v_secdef IS DISTINCT FROM true
     OR v_config IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
     OR v_acl IS NULL
     OR pg_catalog.has_function_privilege('anon', v_fn, 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', v_fn, 'EXECUTE')
     OR pg_catalog.has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR EXISTS (
       SELECT 1 FROM pg_catalog.aclexplode(v_acl) acl
       WHERE acl.privilege_type = 'EXECUTE' AND acl.grantee <> v_owner
     ) THEN
    RAISE EXCEPTION 'connection identity RPC reviewed metadata drift';
  END IF;
  v_body_md5 := pg_catalog.md5(v_body);
  IF v_body_md5 = v_final_body_md5 THEN
    RAISE NOTICE 'connection identity RPC already at reviewed postimage';
    RETURN;
  END IF;
  IF v_body_md5 <> 'fdcb737166c84f502f2a1f4c551bd8f2' THEN
    RAISE EXCEPTION 'unreviewed connection upsert preimage: %', v_body_md5;
  END IF;
  IF (length(v_definition)-length(replace(v_definition,v_version_anchor,'')))/length(v_version_anchor)<>1
     OR (length(v_definition)-length(replace(v_definition,v_tombstone_anchor,'')))/length(v_tombstone_anchor)<>2
     OR (length(v_definition)-length(replace(v_definition,v_columns_anchor,'')))/length(v_columns_anchor)<>1
     OR (length(v_definition)-length(replace(v_definition,v_values_anchor,'')))/length(v_values_anchor)<>1
     OR (length(v_definition)-length(replace(v_definition,v_update_anchor,'')))/length(v_update_anchor)<>1
     OR (length(v_definition)-length(replace(v_definition,v_floor_anchor,'')))/length(v_floor_anchor)<>1 THEN
    RAISE EXCEPTION 'connection identity patch anchors do not match the reviewed live body';
  END IF;
  v_expected := replace(replace(replace(replace(replace(
    v_body,
    v_version_anchor,v_version_decl),
    v_tombstone_anchor,v_tombstone_guard),
    v_columns_anchor,v_columns_patched),
    v_values_anchor,v_values_patched),
    v_update_anchor,v_update_patched);
  v_expected := replace(v_expected, v_floor_anchor, v_floor_guard || v_floor_anchor);
  IF pg_catalog.md5(v_expected) <> v_final_body_md5 THEN
    RAISE EXCEPTION 'connection identity RPC expected postimage drift: expected %, got %',
      v_final_body_md5, pg_catalog.md5(v_expected);
  END IF;
  v_definition := replace(v_definition,v_version_anchor,v_version_decl);
  v_definition := replace(v_definition,v_tombstone_anchor,v_tombstone_guard);
  v_definition := replace(v_definition,v_columns_anchor,v_columns_patched);
  v_definition := replace(v_definition,v_values_anchor,v_values_patched);
  v_definition := replace(v_definition,v_update_anchor,v_update_patched);
  v_definition := replace(v_definition, v_floor_anchor, v_floor_guard || v_floor_anchor);
  EXECUTE v_definition;
  SELECT replace(p.prosrc,chr(13)||chr(10),chr(10)) INTO v_after FROM pg_catalog.pg_proc p WHERE p.oid=v_fn;
  v_after_md5 := pg_catalog.md5(v_after);
  IF v_after IS DISTINCT FROM v_expected OR v_after_md5 IS DISTINCT FROM v_final_body_md5 THEN
    RAISE EXCEPTION 'connection identity RPC postimage mismatch: expected %, got %',
      v_final_body_md5, v_after_md5;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid=v_fn AND (
      p.proowner IS DISTINCT FROM v_owner
      OR p.prosecdef IS DISTINCT FROM v_secdef
      OR p.proconfig IS DISTINCT FROM v_config
      OR p.proacl IS DISTINCT FROM v_acl
    )
  ) THEN
    RAISE EXCEPTION 'connection identity RPC postimage changed reviewed function metadata';
  END IF;
END;
$connection_identity_rpc$;

-- v1 keeps the historical endpoint uniqueness. v2 rows are excluded, so two
-- independent ids may share endpoints without collapsing either relation.
DROP INDEX IF EXISTS public.uq_connections_project_source_target_active;
CREATE UNIQUE INDEX IF NOT EXISTS uq_connections_project_source_target_active_v1
  ON public.connections (project_id, source_id, target_id)
  WHERE deleted_at IS NULL AND identity_version = 1;

CREATE INDEX IF NOT EXISTS idx_connections_project_source_target
  ON public.connections (project_id, source_id, target_id);

-- A v2 write requires an explicit dual/hard owner rollout. A legacy writer may
-- not promote, downgrade, delete, or relink onto an active v2 relation.
CREATE OR REPLACE FUNCTION public.guard_connection_identity_version()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_mode text := public.connection_identity_owner_mode();
  v_service boolean := public.connection_identity_request_is_service_role();
  v_can_write_v2 boolean := public.connection_identity_request_can_write_v2();
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.identity_version = 2 AND NOT v_can_write_v2 THEN
      RAISE EXCEPTION 'UPGRADE_REQUIRED' USING ERRCODE='P0001';
    END IF;
    IF OLD.identity_version = 2 AND NOT v_service AND v_mode NOT IN ('dual', 'hard') THEN
      RAISE EXCEPTION 'CONNECTION_IDENTITY_NOT_ENABLED' USING ERRCODE='P0001';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.identity_version NOT IN (1, 2) THEN
    RAISE EXCEPTION 'invalid connection identity version' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.identity_version = 2 AND NEW.identity_version <> 2 THEN
      RAISE EXCEPTION 'connection identity version cannot be downgraded' USING ERRCODE='23514';
    END IF;
    IF NEW.identity_version = 2 AND OLD.identity_version <> 2 THEN
      RAISE EXCEPTION 'connection identity version cannot be promoted' USING ERRCODE='23514';
    END IF;
    IF OLD.identity_version = 2 AND NOT v_can_write_v2 THEN
      RAISE EXCEPTION 'UPGRADE_REQUIRED' USING ERRCODE='P0001';
    END IF;
  END IF;

  IF NEW.identity_version = 2 THEN
    IF NOT v_can_write_v2 THEN
      RAISE EXCEPTION 'UPGRADE_REQUIRED' USING ERRCODE='P0001';
    END IF;
    IF NOT v_service AND v_mode NOT IN ('dual', 'hard') THEN
      RAISE EXCEPTION 'CONNECTION_IDENTITY_NOT_ENABLED' USING ERRCODE='P0001';
    END IF;
  ELSIF NOT v_can_write_v2 AND (
    (TG_OP = 'INSERT'
      AND NOT EXISTS (
        SELECT 1 FROM public.connections same
         WHERE same.id = NEW.id
      )
      AND EXISTS (
       SELECT 1 FROM public.connections c
        WHERE c.project_id = NEW.project_id
          AND c.source_id = NEW.source_id
          AND c.target_id = NEW.target_id
          AND c.deleted_at IS NULL
          AND c.identity_version = 2
          AND c.id <> NEW.id
      ))
    OR (TG_OP = 'UPDATE'
      AND (OLD.source_id IS DISTINCT FROM NEW.source_id OR OLD.target_id IS DISTINCT FROM NEW.target_id)
      AND EXISTS (
        SELECT 1 FROM public.connections c
         WHERE c.project_id = NEW.project_id
           AND c.source_id = NEW.source_id
           AND c.target_id = NEW.target_id
           AND c.deleted_at IS NULL
           AND c.identity_version = 2
           AND c.id <> NEW.id
      ))
  ) THEN
    RAISE EXCEPTION 'connection endpoint identity conflict' USING ERRCODE='23505';
  END IF;

  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS zz_connection_identity_version_guard ON public.connections;
CREATE TRIGGER zz_connection_identity_version_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.connections
  FOR EACH ROW EXECUTE FUNCTION public.guard_connection_identity_version();
REVOKE ALL ON FUNCTION public.guard_connection_identity_version() FROM PUBLIC,anon,authenticated,service_role;

-- Legacy requests see only v1 rows. A v2-capable client sees v1 and v2.
-- UPDATE/DELETE policies prevent a legacy caller from targeting v2 by id even
-- if a stale local projection contains that id.
DROP POLICY IF EXISTS "connections owner select" ON public.connections;
DROP POLICY IF EXISTS "connections owner insert" ON public.connections;
DROP POLICY IF EXISTS "connections owner update" ON public.connections;
DROP POLICY IF EXISTS "connections owner delete" ON public.connections;
DROP POLICY IF EXISTS connections_select_optimized ON public.connections;
DROP POLICY IF EXISTS connections_insert_optimized ON public.connections;
DROP POLICY IF EXISTS connections_update_optimized ON public.connections;
DROP POLICY IF EXISTS connections_delete_optimized ON public.connections;
DROP POLICY IF EXISTS connections_owner_select ON public.connections;
DROP POLICY IF EXISTS connections_owner_insert ON public.connections;
DROP POLICY IF EXISTS connections_owner_update ON public.connections;
DROP POLICY IF EXISTS connections_owner_delete ON public.connections;
DROP POLICY IF EXISTS connections_identity_select ON public.connections;
DROP POLICY IF EXISTS connections_identity_insert ON public.connections;
DROP POLICY IF EXISTS connections_identity_update ON public.connections;
DROP POLICY IF EXISTS connections_identity_delete ON public.connections;

CREATE POLICY connections_identity_select ON public.connections
  FOR SELECT TO authenticated
  USING (
    public.user_is_project_owner(project_id)
    AND public.connection_identity_row_visible(identity_version)
  );
CREATE POLICY connections_identity_insert ON public.connections
  FOR INSERT TO authenticated
  WITH CHECK (
    public.user_is_project_owner(project_id)
    AND public.connection_identity_row_visible(identity_version)
  );
CREATE POLICY connections_identity_update ON public.connections
  FOR UPDATE TO authenticated
  USING (
    public.user_is_project_owner(project_id)
    AND public.connection_identity_row_visible(identity_version)
  )
  WITH CHECK (
    public.user_is_project_owner(project_id)
    AND public.connection_identity_row_visible(identity_version)
  );
CREATE POLICY connections_identity_delete ON public.connections
  FOR DELETE TO authenticated
  USING (
    public.user_is_project_owner(project_id)
    AND public.connection_identity_row_visible(identity_version)
  );

COMMENT ON COLUMN public.connections.identity_version IS
  '1 = legacy endpoint-unique relation; 2 = explicit independent relation identity (monotonic, never downgraded).';

NOTIFY pgrst, 'reload schema';
COMMIT;
