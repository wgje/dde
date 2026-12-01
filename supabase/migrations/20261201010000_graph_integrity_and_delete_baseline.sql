-- Forward-only safety repair for S1/S3/R1. No business-row rewrite.
-- Reviewed installed preimages: production helper 320f0a29e1002c76fcefad3080d85cd5;
-- fresh-init final helper 3d38eec517743686f9335426eb5bb7fc. Unknown bodies fail closed.
-- Keep the current public replay wrapper/resolver and all unrelated RPCs intact.
-- Apply after 20261130160000 and 20261130167000 in both installation paths.
-- Before applying, export pg_get_functiondef/proowner/proconfig/proacl for the
-- helper, public wrapper and tombstone trigger; retain their SHA-256 in the receipt.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $graph_delete_preflight$
DECLARE
  v_helper record;
  v_trigger record;
  v_wrapper record;
  v_parent_att smallint;
  v_project_att smallint;
  v_unique oid := to_regclass('public.uq_tasks_id_project_id');
BEGIN
  SELECT p.*, r.rolname AS owner_name INTO v_helper FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = to_regprocedure('public.sync_delete_project__unguarded_20260628(jsonb)');
  IF NOT FOUND OR v_helper.owner_name <> 'postgres' OR NOT v_helper.prosecdef
    OR v_helper.prorettype <> 'jsonb'::regtype
    OR md5(replace(v_helper.prosrc, E'\r\n', E'\n')) NOT IN (
      '320f0a29e1002c76fcefad3080d85cd5', '3d38eec517743686f9335426eb5bb7fc', '68a78511151e785b4777b25554b9b5bc') THEN
    RAISE EXCEPTION 'unreviewed project-delete helper preimage; preserve and review current definition';
  END IF;
  SELECT p.*, r.rolname AS owner_name INTO v_wrapper FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = to_regprocedure('public.sync_delete_project(jsonb)');
  IF NOT FOUND OR v_wrapper.owner_name <> 'postgres' OR NOT v_wrapper.prosecdef
    OR md5(replace(v_wrapper.prosrc, E'\r\n', E'\n')) <> '24868117a3d97a0a99a27c4823714561' THEN
    RAISE EXCEPTION 'unreviewed public project-delete replay-wrapper preimage';
  END IF;
  SELECT p.*, r.rolname AS owner_name, (r.rolsuper OR r.rolbypassrls) AS bypasses_rls INTO v_trigger FROM pg_proc p
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = to_regprocedure('public.prevent_tombstoned_task_writes()');
  IF NOT FOUND OR v_trigger.owner_name <> 'postgres' OR NOT v_trigger.bypasses_rls
    OR md5(replace(v_trigger.prosrc, E'\r\n', E'\n')) NOT IN (
      '742e320eaf3faa91e8af5848745257e1', '635ffecd8c95425c5f9c190babdfbaa7') THEN
    RAISE EXCEPTION 'unreviewed tombstone-trigger preimage';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.tasks'::regclass
    AND tgname = 'trg_prevent_tombstoned_task_writes' AND tgfoid = v_trigger.oid
    AND tgtype = 23 AND tgenabled = 'O' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'tombstone trigger is not the reviewed BEFORE INSERT/UPDATE row trigger';
  END IF;
  -- update_tasks_updated_at sorts after trg_prevent_tombstoned_task_writes.
  -- Do not replace timestamp/audit implementations or silently accept a new layout.
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = 'public.tasks'::regclass AND t.tgname = 'update_tasks_updated_at'
      AND t.tgtype = 19 AND t.tgenabled = 'O' AND NOT t.tgisinternal
      AND p.oid = 'public.update_updated_at_column()'::regprocedure
      AND btrim(regexp_replace(lower(p.prosrc), E'\\s+', ' ', 'g')) = 'begin new.updated_at = now(); return new; end;'
  ) OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.tasks'::regclass
    AND tgname = 'set_updated_at' AND tgenabled <> 'D') THEN
    RAISE EXCEPTION 'unexpected task timestamp-trigger layout';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.tasks'::regclass
    AND tgname = 'trg_task_change_audit_update' AND tgenabled = 'O'
    AND tgfoid = 'public.capture_task_change_audit()'::regprocedure AND tgtype = 17) THEN
    RAISE EXCEPTION 'task UPDATE audit trigger unavailable';
  END IF;
  SELECT attnum INTO STRICT v_parent_att FROM pg_attribute
    WHERE attrelid = 'public.tasks'::regclass AND attname = 'parent_id' AND NOT attisdropped;
  SELECT attnum INTO STRICT v_project_att FROM pg_attribute
    WHERE attrelid = 'public.tasks'::regclass AND attname = 'project_id' AND NOT attisdropped;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.tasks'::regclass
    AND conname = 'tasks_parent_project_fkey' AND contype = 'f' AND convalidated
    AND confrelid = 'public.tasks'::regclass AND conindid = v_unique
    AND conkey = ARRAY[v_parent_att, v_project_att] AND confdeltype = 'n'
    AND confdelsetcols = ARRAY[v_parent_att]) THEN
    RAISE EXCEPTION 'reviewed same-project parent FK / column-specific SET NULL unavailable';
  END IF;
  RAISE NOTICE 'graph-delete preimages helper=%, trigger=%, wrapper=%',
    md5(v_helper.prosrc), md5(v_trigger.prosrc), md5(v_wrapper.prosrc);
END;
$graph_delete_preflight$;

-- The exception is a data invariant, not caller-supplied state, trigger depth or
-- role-name heuristics: only clearing a physically missing parent is permitted.
CREATE OR REPLACE FUNCTION public.prevent_tombstoned_task_writes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $tombstone_referential_maintenance$
DECLARE
  v_previous_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_previous_id := OLD.id;
  END IF;

  -- Fence both IDs so an UPDATE cannot evade an existing tombstone by changing ID.
  IF EXISTS (
    SELECT 1 FROM public.task_tombstones tt
    WHERE tt.task_id = NEW.id OR tt.task_id = v_previous_id
  ) THEN
    IF TG_OP = 'UPDATE'
      AND OLD.parent_id IS NOT NULL AND NEW.parent_id IS NULL
      AND (to_jsonb(NEW) - 'parent_id' - 'updated_at')
        IS NOT DISTINCT FROM (to_jsonb(OLD) - 'parent_id' - 'updated_at')
      -- SECURITY DEFINER sees the real table, including rows hidden by client RLS.
      -- A genuine ON DELETE action sees its already-deleted referenced row absent.
      AND NOT EXISTS (SELECT 1 FROM public.tasks parent WHERE parent.id = OLD.parent_id)
    THEN
      -- Ignore client timestamp input. The canonical later BEFORE UPDATE trigger
      -- stamps NOW(), and the unchanged AFTER UPDATE audit records the detach.
      NEW.updated_at := OLD.updated_at;
      RETURN NEW;
    END IF;
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$tombstone_referential_maintenance$;
ALTER FUNCTION public.prevent_tombstoned_task_writes() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prevent_tombstoned_task_writes() FROM PUBLIC, anon, authenticated, service_role;

-- Preserve the latest fresh-init helper's complete durable decisions and the
-- current resolver; move baseline parsing after owner/row lock and safe no-ops.
CREATE OR REPLACE FUNCTION public.sync_delete_project__unguarded_20260628(payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $project_delete_finite_baseline$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_base_updated TIMESTAMPTZ;
  v_baseline_reason TEXT;
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_project_id UUID := (payload->>'project_id')::UUID;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_existing_owner UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_deleted TIMESTAMPTZ;
  v_replay_result JSONB;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_op_id IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'client-version-rejected',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT owner_id, updated_at, deleted_at
    INTO v_existing_owner, v_existing_updated, v_existing_deleted
    FROM public.projects
    WHERE id = v_project_id
    FOR UPDATE;

  IF NOT FOUND THEN
    v_result := jsonb_build_object(
      'status', 'applied',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'deleted_count', 0
    );
  ELSE
    IF v_existing_owner IS DISTINCT FROM v_user THEN
      v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'unauthorized',
        'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    -- Parse only after owner and row-lock checks. Deleted/absent rows remain no-ops.
    IF v_existing_deleted IS NULL THEN
      IF payload->'base_updated_at' IS NULL
        OR payload->'base_updated_at' = 'null'::jsonb
        OR (jsonb_typeof(payload->'base_updated_at') = 'string'
          AND btrim(payload->>'base_updated_at') = '') THEN
        v_baseline_reason := 'missing_base_updated_at';
      ELSIF jsonb_typeof(payload->'base_updated_at') <> 'string'
        OR btrim(payload->>'base_updated_at') !~
          '^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?([Zz]|[+-][0-9]{2}(:[0-9]{2})?)$' THEN
        v_baseline_reason := 'invalid_base_updated_at';
      ELSE
        BEGIN
          v_base_updated := (payload->>'base_updated_at')::timestamptz;
          IF NOT isfinite(v_base_updated) THEN
            v_baseline_reason := 'invalid_base_updated_at';
          END IF;
        EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_text_representation OR invalid_time_zone_displacement_value THEN
          v_baseline_reason := 'invalid_base_updated_at';
        END;
      END IF;
    END IF;

    IF v_baseline_reason IS NOT NULL THEN
      v_result := jsonb_build_object(
        'status', 'remote-newer',
        'operation_id', v_op_id,
        'project_id', v_project_id,
        'remote_updated_at', v_existing_updated,
        'reason', v_baseline_reason
      );
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'remote-newer',
        v_baseline_reason, v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    IF v_existing_deleted IS NULL AND v_base_updated IS DISTINCT FROM v_existing_updated THEN
      v_result := jsonb_build_object(
        'status', 'remote-newer',
        'operation_id', v_op_id,
        'project_id', v_project_id,
        'remote_updated_at', v_existing_updated,
        'reason', 'cas_mismatch'
      );
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'remote-newer',
        'cas_mismatch', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    IF v_existing_deleted IS NULL THEN
      PERFORM public.soft_delete_project(v_project_id);
      SELECT updated_at INTO v_written_updated FROM public.projects WHERE id = v_project_id;
    ELSE
      v_written_updated := v_existing_updated;
    END IF;

    v_result := jsonb_build_object(
      'status', 'applied',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'updated_at', v_written_updated
    );
  END IF;

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
    payload_digest, result_payload)
  VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
    v_payload_digest, v_result);

  RETURN v_result;
END;
$project_delete_finite_baseline$;
ALTER FUNCTION public.sync_delete_project__unguarded_20260628(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_delete_project__unguarded_20260628(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
ALTER FUNCTION public.sync_delete_project(jsonb)
  SET search_path = pg_catalog, public, extensions, pg_temp;
REVOKE ALL ON FUNCTION public.sync_delete_project(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_delete_project(jsonb) TO authenticated, service_role;

-- Drop only the reviewed non-unique duplicate. OID/dependency/definition checks
-- protect FK targets, replica identity, clustering, operator classes and ordering.
DO $remove_exact_duplicate_index$
DECLARE
  v_old oid := to_regclass('public.idx_tasks_id_project_id');
  v_unique oid := to_regclass('public.uq_tasks_id_project_id');
  v_id_att smallint;
  v_project_att smallint;
BEGIN
  SELECT attnum INTO STRICT v_id_att FROM pg_attribute
    WHERE attrelid = 'public.tasks'::regclass AND attname = 'id' AND NOT attisdropped;
  SELECT attnum INTO STRICT v_project_att FROM pg_attribute
    WHERE attrelid = 'public.tasks'::regclass AND attname = 'project_id' AND NOT attisdropped;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index u JOIN pg_class c ON c.oid = u.indexrelid JOIN pg_am a ON a.oid = c.relam
    WHERE u.indexrelid = v_unique AND u.indrelid = 'public.tasks'::regclass
      AND u.indisunique AND u.indisvalid AND u.indisready AND u.indislive
      AND NOT u.indisprimary AND NOT u.indisexclusion AND u.indnatts = 2 AND u.indnkeyatts = 2
      AND u.indkey::text = v_id_att::text || ' ' || v_project_att::text
      AND u.indpred IS NULL AND u.indexprs IS NULL AND a.amname = 'btree'
  ) THEN RAISE EXCEPTION 'unique task/project FK target is not the reviewed complete B-tree'; END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE conname IN (
    'tasks_parent_project_fkey', 'connections_source_project_fkey', 'connections_target_project_fkey')
      AND contype = 'f' AND convalidated AND confrelid = 'public.tasks'::regclass AND conindid = v_unique) <> 3 THEN
    RAISE EXCEPTION 'graph FK dependencies are not bound to the retained unique index';
  END IF;
  IF v_old IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_index u ON u.indexrelid = v_unique
      JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am a ON a.oid = c.relam
    WHERE i.indexrelid = v_old AND i.indrelid = u.indrelid AND a.amname = 'btree'
      AND NOT i.indisunique AND NOT i.indisprimary AND NOT i.indisexclusion
      AND NOT i.indisreplident AND NOT i.indisclustered
      AND i.indisvalid AND i.indisready AND i.indislive AND i.indnatts = 2 AND i.indnkeyatts = 2
      AND i.indkey = u.indkey AND i.indclass = u.indclass AND i.indcollation = u.indcollation
      AND i.indoption = u.indoption AND i.indpred IS NULL AND i.indexprs IS NULL
  ) OR EXISTS (SELECT 1 FROM pg_constraint WHERE conindid = v_old)
    OR EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = v_old OR inhparent = v_old)
    OR EXISTS (SELECT 1 FROM pg_depend WHERE refclassid = 'pg_class'::regclass AND refobjid = v_old) THEN
    RAISE EXCEPTION 'idx_tasks_id_project_id is not an independent exact non-unique duplicate';
  END IF;
END;
$remove_exact_duplicate_index$;
DROP INDEX IF EXISTS public.idx_tasks_id_project_id;

DO $graph_delete_postflight$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.sync_delete_project__unguarded_20260628(jsonb)'::regprocedure
      AND md5(replace(p.prosrc, E'\r\n', E'\n')) = '68a78511151e785b4777b25554b9b5bc'
      AND p.prosecdef AND r.rolname = 'postgres' AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'])
    OR NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
      WHERE p.oid = 'public.prevent_tombstoned_task_writes()'::regprocedure
        AND md5(replace(p.prosrc, E'\r\n', E'\n')) = '635ffecd8c95425c5f9c190babdfbaa7'
        AND p.prosecdef AND r.rolname = 'postgres' AND (r.rolsuper OR r.rolbypassrls)
        AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'])
    OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.sync_delete_project(jsonb)'::regprocedure
      AND md5(replace(prosrc, E'\r\n', E'\n')) = '24868117a3d97a0a99a27c4823714561')
    OR has_function_privilege('authenticated', 'public.sync_delete_project__unguarded_20260628(jsonb)', 'EXECUTE')
    OR has_function_privilege('service_role', 'public.sync_delete_project__unguarded_20260628(jsonb)', 'EXECUTE')
    OR has_function_privilege('anon', 'public.sync_delete_project(jsonb)', 'EXECUTE')
    OR NOT has_function_privilege('authenticated', 'public.sync_delete_project(jsonb)', 'EXECUTE')
    OR to_regclass('public.idx_tasks_id_project_id') IS NOT NULL THEN
    RAISE EXCEPTION 'graph/delete safety postimage or privilege verification failed';
  END IF;
  RAISE NOTICE 'graph-delete postimages helper=%, trigger=%, public-wrapper unchanged=%',
    '68a78511151e785b4777b25554b9b5bc', '635ffecd8c95425c5f9c190babdfbaa7', '24868117a3d97a0a99a27c4823714561';
END;
$graph_delete_postflight$;
COMMIT;

-- Rollback guidance (separately reviewed execution, never automatic):
--   CREATE INDEX idx_tasks_id_project_id ON public.tasks USING btree (id, project_id);
-- restores only the removed redundant index, with no data change. Restoring the
-- archived helper/trigger definitions would reopen baseline deletion / dangling-FK
-- bugs: keep writes on HOLD and prefer a forward fix. If an operational rollback
-- is required, restore only the exact exported pg_get_functiondef/proconfig/ACL
-- preimages under a controlled write pause, then rerun the committed SQL tests.
