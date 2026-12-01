-- Forward repair: keep the existing soft-delete UPDATE safety trigger intact,
-- add permanent tombstone protection to INSERT and identity-changing UPDATE only.
-- Repair the exact DELETE recorder privilege seam without granting table UPDATE.
-- The separate id-only trigger prevents relabeling a live row with a purged UUID;
-- ordinary UPDATE semantics remain owned by the unchanged soft-delete trigger.
-- Also restore the reviewed 100-project tombstone RPC cap without changing its
-- SECURITY INVOKER, authentication or strict owner predicates.
-- Race repair is a candidate until real two-session RC/RR/Serializable receipts
-- pass. Reviewed earlier BEFORE-only postimage remains an accepted preimage.
-- No data rewrite; no historical migration replay; retain exported preimages.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $connection_insert_preflight$
DECLARE
  v_soft record;
  v_batch record;
  v_recorder record;
  v_guard record;
  v_id_att smallint;
BEGIN
  SELECT p.*, r.rolname AS owner_name INTO v_soft FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = to_regprocedure('public.prevent_soft_deleted_row_resurrection()');
  IF NOT FOUND OR v_soft.owner_name <> 'postgres'
    OR md5(replace(v_soft.prosrc, E'\r\n', E'\n')) <> '7c2379ec42612b40d67ef36dd6f31951'
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.connections'::regclass
      AND tgname = 'trg_prevent_connection_resurrection' AND tgfoid = v_soft.oid
      AND tgtype = 19 AND tgenabled = 'O' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'unreviewed connection soft-delete UPDATE trigger preimage';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = 'public.connections'::regclass AND t.tgname = 'trg_record_connection_tombstone'
      AND t.tgtype = 9 AND t.tgenabled = 'O' AND NOT t.tgisinternal
      AND p.oid = 'public.record_connection_tombstone()'::regprocedure
      AND md5(replace(p.prosrc, E'\r\n', E'\n')) IN ('b5c5d8a5a71c639301bfe5f7415ee725', 'db47ff893b78dbbfebe47238e293f4df')) THEN
    RAISE EXCEPTION 'unreviewed connection DELETE tombstone-recorder preimage';
  END IF;
  SELECT p.*, r.rolname AS owner_name INTO v_recorder FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.record_connection_tombstone()'::regprocedure;
  IF v_recorder.owner_name <> 'postgres'
    OR (SELECT count(*) FROM pg_trigger WHERE tgfoid = v_recorder.oid AND NOT tgisinternal) <> 1
    OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgfoid = v_recorder.oid
      AND (tgrelid <> 'public.connections'::regclass OR tgtype <> 9
        OR tgname <> 'trg_record_connection_tombstone' OR tgenabled <> 'O' OR tgisinternal)) THEN
    RAISE EXCEPTION 'connection tombstone recorder owner/trigger attachment drift';
  END IF;
  SELECT p.*, r.rolname AS owner_name INTO v_batch FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = to_regprocedure('public.batch_get_tombstones(uuid[])');
  IF NOT FOUND OR v_batch.owner_name <> 'postgres' OR v_batch.prosecdef
    OR v_batch.proconfig IS NULL OR NOT v_batch.proconfig @> ARRAY['search_path=""']
    OR md5(replace(v_batch.prosrc, E'\r\n', E'\n')) NOT IN (
      '2f23c8ed2aefa5e61163039601032d73', 'a3a2696028e9b5824ca36b3850c26ab5') THEN
    RAISE EXCEPTION 'unreviewed owner-scoped batch_get_tombstones preimage';
  END IF;
  SELECT p.*, r.rolname AS owner_name INTO v_guard FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = to_regprocedure('public.prevent_connection_permanent_id_reuse()');
  IF FOUND AND (v_guard.owner_name <> 'postgres' OR NOT v_guard.prosecdef
    OR md5(replace(v_guard.prosrc, E'\r\n', E'\n')) NOT IN ('536b047bc4091590da10aa7dace3bbe8', 'd0c70db0e3cfe140c9546c396ea57911')) THEN
    RAISE EXCEPTION 'new connection permanent-ID guard name already has an unreviewed implementation';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.connections'::regclass
    AND tgname IN ('trg_prevent_connection_permanent_insert','trg_prevent_connection_permanent_id_update')
    AND (tgfoid IS DISTINCT FROM to_regprocedure('public.prevent_connection_permanent_id_reuse()')
      OR tgisinternal OR tgenabled <> 'O')) THEN
    RAISE EXCEPTION 'new connection guard trigger name already bound to an unreviewed target';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'permanent connection ID guard owner must see tombstones hidden by caller RLS';
  END IF;
  RAISE NOTICE 'connection INSERT preimages soft-delete=%, batch=%',
    md5(replace(v_soft.prosrc,E'\r\n',E'\n')),md5(replace(v_batch.prosrc,E'\r\n',E'\n'));
END;
$connection_insert_preflight$;

-- The trigger needs an UPSERT while authenticated deliberately lacks UPDATE
-- on tombstone tables. Keep that table boundary; give only this attached DELETE
-- trigger definer execution, with no caller-owned table/function resolution.
CREATE OR REPLACE FUNCTION public.record_connection_tombstone()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $connection_tombstone_recorder$
BEGIN
  -- A physical project cascade removes the parent before child DELETE triggers.
  -- Tombstones have a project FK and would be removed by the same cascade;
  -- skip only when the actual project row is gone, using definer visibility.
  -- Soft-deleted/hidden projects still exist and continue recording tombstones.
  IF NOT EXISTS (SELECT 1 FROM public.projects p WHERE p.id = OLD.project_id) THEN
    RETURN OLD;
  END IF;

  INSERT INTO public.connection_tombstones (
    connection_id,
    project_id,
    source_id,
    target_id,
    deleted_at,
    deleted_by
  )
  VALUES (
    OLD.id,
    OLD.project_id,
    OLD.source_id,
    OLD.target_id,
    now(),
    auth.uid()
  )
  ON CONFLICT (connection_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    source_id = COALESCE(EXCLUDED.source_id, public.connection_tombstones.source_id),
    target_id = COALESCE(EXCLUDED.target_id, public.connection_tombstones.target_id),
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  RETURN OLD;
END;
$connection_tombstone_recorder$;
ALTER FUNCTION public.record_connection_tombstone() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_connection_tombstone() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.prevent_connection_permanent_id_reuse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $permanent_connection_id$
DECLARE
  v_previous_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_previous_id := OLD.id;
  END IF;
  -- Serialize against an existing row's in-flight DELETE before observing its
  -- tombstone. RC takes a fresh SPI snapshot after this statement; RR/Serializable
  -- must lock the old visible tuple and raise 40001 if it was deleted since the
  -- transaction snapshot. A pure BEFORE/AFTER tombstone SELECT cannot do that.
  -- NOWAIT avoids introducing a row-lock wait cycle with ID rewrites or graph
  -- cascades: a competing lock produces retryable 55P03 without a false ACK.
  PERFORM existing.id FROM public.connections existing
    WHERE existing.id = NEW.id
    FOR KEY SHARE NOWAIT;
  -- Global client UUID identity: do not filter by NEW.project_id or trust RLS.
  IF EXISTS (
    SELECT 1 FROM public.connection_tombstones ct
    WHERE ct.connection_id = NEW.id OR ct.connection_id = v_previous_id
  ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$permanent_connection_id$;
ALTER FUNCTION public.prevent_connection_permanent_id_reuse() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prevent_connection_permanent_id_reuse() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER trg_prevent_connection_permanent_insert
  BEFORE INSERT ON public.connections
  FOR EACH ROW EXECUTE FUNCTION public.prevent_connection_permanent_id_reuse();
-- Keep the existing general UPDATE trigger. This second trigger applies only to
-- an explicit ID change; it cannot bypass or weaken the deleted_at protection.
CREATE OR REPLACE TRIGGER trg_prevent_connection_permanent_id_update
  BEFORE UPDATE OF id ON public.connections
  FOR EACH ROW WHEN (OLD.id IS DISTINCT FROM NEW.id)
  EXECUTE FUNCTION public.prevent_connection_permanent_id_reuse();

CREATE OR REPLACE FUNCTION public.batch_get_tombstones(
  p_project_ids UUID[]
)
RETURNS JSON
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID;
  v_result JSON;
  v_max_project_ids CONSTANT INTEGER := 100;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'P0001';
  END IF;

  IF cardinality(COALESCE(p_project_ids, ARRAY[]::UUID[])) > v_max_project_ids THEN
    RAISE EXCEPTION 'batch_get_tombstones accepts at most % project ids', v_max_project_ids
      USING ERRCODE = '22023';
  END IF;

  SELECT json_build_object(
    'task_tombstones',
    COALESCE(
      (SELECT json_agg(json_build_object(
        'project_id', tt.project_id,
        'task_id', tt.task_id,
        'deleted_at', tt.deleted_at
      ))
       FROM public.task_tombstones AS tt
       INNER JOIN public.projects AS p ON p.id = tt.project_id
       WHERE tt.project_id = ANY(p_project_ids)
         AND p.owner_id = v_user_id),
      '[]'::JSON
    ),
    'connection_tombstones',
    COALESCE(
      (SELECT json_agg(json_build_object(
        'project_id', ct.project_id,
        'connection_id', ct.connection_id
      ))
       FROM public.connection_tombstones AS ct
       INNER JOIN public.projects AS p ON p.id = ct.project_id
       WHERE ct.project_id = ANY(p_project_ids)
         AND p.owner_id = v_user_id),
      '[]'::JSON
    )
  ) INTO v_result;

  RETURN v_result;
END;
$$;
ALTER FUNCTION public.batch_get_tombstones(uuid[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.batch_get_tombstones(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.batch_get_tombstones(uuid[]) TO authenticated, service_role;

DO $connection_insert_postflight$
DECLARE v_guard oid := 'public.prevent_connection_permanent_id_reuse()'::regprocedure;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = v_guard AND p.prosecdef AND r.rolname = 'postgres'
      AND (r.rolsuper OR r.rolbypassrls) AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
      AND p.provolatile = 'v'
      AND md5(replace(p.prosrc,E'\r\n',E'\n')) = 'd0c70db0e3cfe140c9546c396ea57911')
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.connections'::regclass
      AND tgname = 'trg_prevent_connection_permanent_insert' AND tgfoid = v_guard
      AND tgtype = 7 AND tgenabled = 'O' AND NOT tgisinternal)
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.connections'::regclass
      AND tgname = 'trg_prevent_connection_permanent_id_update' AND tgfoid = v_guard
      AND tgtype = 19 AND tgenabled = 'O' AND NOT tgisinternal AND tgqual IS NOT NULL)
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.connections'::regclass
      AND tgname = 'trg_prevent_connection_resurrection'
      AND tgfoid = 'public.prevent_soft_deleted_row_resurrection()'::regprocedure
      AND tgtype = 19 AND tgenabled = 'O')
    OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.batch_get_tombstones(uuid[])'::regprocedure
      AND NOT prosecdef AND provolatile = 's' AND proconfig @> ARRAY['search_path=""']
      AND md5(replace(prosrc,E'\r\n',E'\n')) = 'a3a2696028e9b5824ca36b3850c26ab5')
    OR NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
      WHERE p.oid = 'public.record_connection_tombstone()'::regprocedure
        AND p.prosecdef AND r.rolname = 'postgres' AND (r.rolsuper OR r.rolbypassrls)
        AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
        AND md5(replace(p.prosrc,E'\r\n',E'\n')) = 'db47ff893b78dbbfebe47238e293f4df')
    OR has_function_privilege('authenticated','public.record_connection_tombstone()','EXECUTE')
    OR has_function_privilege('anon','public.record_connection_tombstone()','EXECUTE')
    OR has_function_privilege('service_role','public.record_connection_tombstone()','EXECUTE')
    OR has_table_privilege('authenticated','public.connection_tombstones','UPDATE')
    OR has_function_privilege('authenticated',v_guard,'EXECUTE')
    OR has_function_privilege('anon','public.batch_get_tombstones(uuid[])','EXECUTE')
    OR NOT has_function_privilege('authenticated','public.batch_get_tombstones(uuid[])','EXECUTE') THEN
    RAISE EXCEPTION 'connection INSERT guard / batch cap postimage verification failed';
  END IF;
  RAISE NOTICE 'connection permanent-ID postimage=%, bounded batch=a3a2696028e9b5824ca36b3850c26ab5', 'd0c70db0e3cfe140c9546c396ea57911';
END;
$connection_insert_postflight$;
COMMIT;

-- Rollback suggestion only, never automatic: under an explicit write pause,
-- DROP TRIGGER trg_prevent_connection_permanent_insert ON public.connections;
-- DROP TRIGGER trg_prevent_connection_permanent_id_update ON public.connections;
-- DROP FUNCTION public.prevent_connection_permanent_id_reuse();
-- This reopens ID resurrection: prefer a forward fix. Keep the safe 100-ID batch
-- body. Recorder rollback must use its exact archived definition/ACL; reverting
-- SECURITY DEFINER reopens authenticated DELETE failure. Restore only under an
-- individually reviewed
-- rollback decision, never replay unrelated historical function definitions.
