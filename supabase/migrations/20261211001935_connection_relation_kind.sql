BEGIN;
-- Persist explicit business relation semantics. NULL means legacy unknown;
-- omission by an older writer preserves an already-known value.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.connections
  ADD COLUMN IF NOT EXISTS relation_kind TEXT;
COMMENT ON COLUMN public.connections.relation_kind IS
  'Explicit business relation semantic. NULL means historical/legacy unknown; never inferred from endpoints.';

DO $relation_kind_column$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.connections'::regclass
      AND conname = 'connections_relation_kind_check'
  ) THEN
    ALTER TABLE public.connections
      ADD CONSTRAINT connections_relation_kind_check
      CHECK (relation_kind IS NULL OR relation_kind IN ('dependency', 'reference'));
  END IF;
END
$relation_kind_column$;

-- Older bulk/REST writers can send NULL for an omitted column. Preserve the
-- classification already attached to this record when the update lacks a value.
CREATE OR REPLACE FUNCTION public.preserve_connection_relation_kind()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
  NEW.relation_kind := OLD.relation_kind;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.preserve_connection_relation_kind()
  FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS preserve_connection_relation_kind ON public.connections;
CREATE TRIGGER preserve_connection_relation_kind
  BEFORE UPDATE OF relation_kind ON public.connections
  FOR EACH ROW WHEN (OLD.relation_kind IS NOT NULL AND NEW.relation_kind IS NULL)
  EXECUTE FUNCTION public.preserve_connection_relation_kind();

DO $relation_kind_rpc$
DECLARE
  v_fn oid := pg_catalog.to_regprocedure('public.sync_upsert_connection__unguarded_20260628(jsonb)');
  v_body text;
  v_definition text;
  v_after text;
  v_expected_body_md5 CONSTANT text := 'b6baaad032e7d3a55a5c3ceaa397b804';
BEGIN
  IF v_fn IS NULL THEN RAISE EXCEPTION 'connection upsert helper missing'; END IF;
  SELECT pg_catalog.pg_get_functiondef(v_fn),
         replace(p.prosrc,chr(13)||chr(10),chr(10))
    INTO v_definition,v_body
    FROM pg_catalog.pg_proc p WHERE p.oid=v_fn;
  IF position('v_relation_kind TEXT' IN v_body) > 0
     AND position('relation_kind = CASE WHEN' IN v_body) > 0 THEN
    IF pg_catalog.md5(v_body) <> v_expected_body_md5 THEN
      RAISE EXCEPTION 'relation kind RPC postimage drift: %', pg_catalog.md5(v_body);
    END IF;
    RETURN;
  END IF;
  IF pg_catalog.md5(v_body) <> 'ff79a3724c4e11a28b387837b8c82413' THEN
    RAISE EXCEPTION 'relation kind requires reviewed identity-version RPC postimage';
  END IF;
  IF position('  v_identity_version SMALLINT := COALESCE((v_conn->>''identity_version'')::SMALLINT, 1);' IN v_body) = 0
     OR position('  SELECT ct.deleted_at INTO v_same_id_tombstone_deleted' IN v_body) = 0
     OR position('INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at, identity_version)' IN v_body) = 0
     OR position('    NOW(),'||chr(10)||'    v_identity_version' IN v_body) = 0
     OR position('        identity_version = GREATEST(c.identity_version, EXCLUDED.identity_version)' IN v_body) = 0 THEN
    RAISE EXCEPTION 'relation kind RPC anchors drift';
  END IF;
  v_definition := replace(v_definition,
    '  v_identity_version SMALLINT := COALESCE((v_conn->>''identity_version'')::SMALLINT, 1);',
    '  v_identity_version SMALLINT := COALESCE((v_conn->>''identity_version'')::SMALLINT, 1);'||chr(10)||'  v_relation_kind TEXT := v_conn->>''relation_kind'';');
  v_definition := replace(v_definition,
    '  SELECT ct.deleted_at INTO v_same_id_tombstone_deleted',
    '  IF v_relation_kind IS NOT NULL AND v_relation_kind NOT IN (''dependency'', ''reference'') THEN'||chr(10)||'    RAISE EXCEPTION ''invalid connection relation kind'' USING ERRCODE=''23514'';'||chr(10)||'  END IF;'||chr(10)||'  SELECT ct.deleted_at INTO v_same_id_tombstone_deleted');
  v_definition := replace(v_definition,
    'INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at, identity_version)',
    'INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at, identity_version, relation_kind)');
  v_definition := replace(v_definition,
    '    NOW(),'||chr(10)||'    v_identity_version',
    '    NOW(),'||chr(10)||'    v_identity_version,'||chr(10)||'    v_relation_kind');
  v_definition := replace(v_definition,
    '        identity_version = GREATEST(c.identity_version, EXCLUDED.identity_version)',
    '        identity_version = GREATEST(c.identity_version, EXCLUDED.identity_version),'||chr(10)||'        relation_kind = CASE WHEN v_relation_kind IS NOT NULL AND NOT v_is_stale THEN EXCLUDED.relation_kind ELSE c.relation_kind END');
  EXECUTE v_definition;
  SELECT replace(p.prosrc,chr(13)||chr(10),chr(10)) INTO v_after FROM pg_catalog.pg_proc p WHERE p.oid=v_fn;
  IF pg_catalog.md5(v_after) <> v_expected_body_md5 THEN
    RAISE EXCEPTION 'relation kind RPC postcondition failed: %', pg_catalog.md5(v_after);
  END IF;
END
$relation_kind_rpc$;

COMMENT ON COLUMN public.connections.identity_version IS
  '1 = legacy endpoint-unique relation; 2 = explicit independent relation identity (monotonic, never downgraded).';

NOTIFY pgrst, 'reload schema';

COMMIT;
