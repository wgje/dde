BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Dedicated task-structure lifecycle claims and generic-write fences.
-- Candidate only. No deployment or production execution is implied.

CREATE OR REPLACE FUNCTION public.sync_entity_xact_lock(
  p_user_id UUID,
  p_entity_type TEXT,
  p_entity_id UUID
) RETURNS VOID
LANGUAGE sql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    p_user_id::TEXT || ':' || p_entity_type || ':' || p_entity_id::TEXT,
    401201
  ));
$function$;
REVOKE ALL ON FUNCTION public.sync_entity_xact_lock(UUID, TEXT, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

-- Project-scoped structure serialization uses a namespace distinct from the
-- per-entity lock above. Dedicated operations hold the exclusive lock before
-- member locks; ordinary structure writes try the shared lock without waiting so
-- a row trigger can fail closed instead of creating a lock-order cycle.
CREATE OR REPLACE FUNCTION nanoflow_internal.lock_task_structure_project_exclusive(
  p_project_id UUID
) RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'task structure project lock requires a project id' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    401203,
    pg_catalog.hashtext(p_project_id::TEXT)
  );
END;
$function$;
REVOKE ALL ON FUNCTION nanoflow_internal.lock_task_structure_project_exclusive(UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION nanoflow_internal.try_task_structure_project_shared_lock(
  p_project_id UUID
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'task structure project lock requires a project id' USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.pg_try_advisory_xact_lock_shared(
    401203,
    pg_catalog.hashtext(p_project_id::TEXT)
  );
END;
$function$;
REVOKE ALL ON FUNCTION nanoflow_internal.try_task_structure_project_shared_lock(UUID)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION nanoflow_internal.try_task_structure_project_shared_lock(UUID)
  TO authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.task_structure_lifecycle_claims (
  entity_type TEXT NOT NULL CHECK (entity_type IN ('task', 'connection')),
  entity_id UUID NOT NULL,
  operation_id UUID NOT NULL
    REFERENCES public.task_structure_operation_manifests(operation_id) ON DELETE CASCADE,
  owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_task_structure_lifecycle_claims_operation
  ON public.task_structure_lifecycle_claims (operation_id);
CREATE INDEX IF NOT EXISTS idx_task_structure_lifecycle_claims_project_owner
  ON public.task_structure_lifecycle_claims (project_id, owner_id);
CREATE INDEX IF NOT EXISTS idx_task_structure_lifecycle_claims_owner
  ON public.task_structure_lifecycle_claims (owner_id);
ALTER TABLE public.task_structure_lifecycle_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_structure_lifecycle_claims FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.task_structure_lifecycle_claims
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_claim_task_structure_lifecycle(
  p_operation_id UUID,
  p_owner_id UUID,
  p_project_id UUID,
  p_entities JSONB
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_expected INTEGER;
  v_inserted INTEGER;
BEGIN
  IF p_operation_id IS NULL OR p_owner_id IS NULL OR p_project_id IS NULL
     OR jsonb_typeof(p_entities) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid task structure lifecycle claim input' USING ERRCODE = '22023';
  END IF;

  PERFORM nanoflow_internal.lock_task_structure_project_exclusive(p_project_id);
  IF NOT EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND p.owner_id = p_owner_id
      AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'task_structure_lifecycle_claim_project_invalid' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_expected
  FROM (
    SELECT DISTINCT e.entity_type, e.entity_id
    FROM jsonb_to_recordset(p_entities) AS e(entity_type TEXT, entity_id UUID)
  ) distinct_entities;

  INSERT INTO public.task_structure_lifecycle_claims (
    entity_type, entity_id, operation_id, owner_id, project_id
  )
  SELECT DISTINCT e.entity_type, e.entity_id, p_operation_id, p_owner_id, p_project_id
  FROM jsonb_to_recordset(p_entities) AS e(entity_type TEXT, entity_id UUID)
  ON CONFLICT (entity_type, entity_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  IF v_inserted <> v_expected THEN
    IF EXISTS (
      SELECT 1
      FROM public.task_structure_lifecycle_claims c
      JOIN (
        SELECT DISTINCT e.entity_type, e.entity_id
        FROM jsonb_to_recordset(p_entities) AS e(entity_type TEXT, entity_id UUID)
      ) requested
        ON requested.entity_type = c.entity_type AND requested.entity_id = c.entity_id
      WHERE c.operation_id <> p_operation_id
    ) THEN
      RAISE EXCEPTION 'task_structure_lifecycle_claim_conflict' USING ERRCODE = 'P0001';
    END IF;
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_claim_task_structure_lifecycle(UUID, UUID, UUID, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.guard_task_structure_lifecycle_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_claim public.task_structure_lifecycle_claims%ROWTYPE;
  v_manifest public.task_structure_operation_manifests%ROWTYPE;
  v_is_root BOOLEAN := false;
  v_bypass TEXT := pg_catalog.current_setting('nanoflow.task_structure_lifecycle_bypass', true);
BEGIN
  SELECT c.* INTO v_claim
  FROM public.task_structure_lifecycle_claims c
  WHERE c.entity_type = 'task'
    AND c.entity_id = OLD.id
    AND c.project_id = OLD.project_id
    AND c.owner_id = (SELECT p.owner_id FROM public.projects p WHERE p.id = OLD.project_id)
  LIMIT 1;
  IF NOT FOUND THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  SELECT m.* INTO v_manifest
  FROM public.task_structure_operation_manifests m
  WHERE m.operation_id = v_claim.operation_id;
  IF NOT FOUND OR v_manifest.status <> 'applied' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'task_structure_restore_pending' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.format('operation_id=%s task_id=%s', v_claim.operation_id, OLD.id);
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.task_structure_operation_members mem
    WHERE mem.operation_id = v_claim.operation_id
      AND mem.task_id = OLD.id
      AND mem.pre_deleted_at IS NULL
      AND mem.post_deleted_at IS NOT NULL
  ) INTO v_is_root;

  IF v_is_root AND OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    IF v_bypass = v_claim.operation_id::TEXT THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'dedicated_task_structure_restore_required' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.format('operation_id=%s task_id=%s', v_claim.operation_id, OLD.id);
  END IF;

  IF v_is_root AND (
    NEW.parent_id IS DISTINCT FROM OLD.parent_id
    OR NEW.stage IS DISTINCT FROM OLD.stage
    OR NEW."order" IS DISTINCT FROM OLD."order"
    OR NEW.rank IS DISTINCT FROM OLD.rank
    OR NEW.x IS DISTINCT FROM OLD.x
    OR NEW.y IS DISTINCT FROM OLD.y
    OR NEW.short_id IS DISTINCT FROM OLD.short_id
    OR NEW.parking_meta IS DISTINCT FROM OLD.parking_meta
    OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
  ) THEN
    IF v_bypass = v_claim.operation_id::TEXT THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'dedicated_task_structure_restore_required' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.format('operation_id=%s task_id=%s', v_claim.operation_id, OLD.id);
  END IF;

  IF NEW.parent_id IS DISTINCT FROM OLD.parent_id
     AND NEW.parent_id IS NOT NULL
     AND v_bypass IS DISTINCT FROM v_claim.operation_id::TEXT
     AND EXISTS (
       SELECT 1
       FROM public.task_structure_lifecycle_claims c
       JOIN public.task_structure_operation_manifests m ON m.operation_id = c.operation_id
       WHERE c.entity_type = 'task'
         AND c.entity_id = NEW.parent_id
         AND c.operation_id = v_claim.operation_id
         AND m.status = 'applied'
     ) THEN
    RAISE EXCEPTION 'task_structure_restore_pending' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.format('parent_id=%s', NEW.parent_id);
  END IF;

  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_task_structure_lifecycle_write()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS zy_task_structure_lifecycle_write ON public.tasks;
CREATE TRIGGER zy_task_structure_lifecycle_write
BEFORE UPDATE OR DELETE ON public.tasks
FOR EACH ROW EXECUTE FUNCTION public.guard_task_structure_lifecycle_write();

CREATE OR REPLACE FUNCTION public.sync_reconcile_task_structure_projection(
  p_owner_id UUID,
  p_project_id UUID,
  p_entity_type TEXT,
  p_entity_id UUID,
  p_operation_id UUID,
  p_restore_operation_id UUID,
  p_manifest_digest TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_projection public.sync_command_projection%ROWTYPE;
  v_projection_operation UUID;
  v_live BOOLEAN := false;
  v_version JSONB;
  v_next_physical BIGINT;
  v_evidence_digest TEXT;
BEGIN
  IF p_owner_id IS NULL OR p_project_id IS NULL OR p_entity_id IS NULL
     OR p_operation_id IS NULL OR p_restore_operation_id IS NULL
     OR p_manifest_digest IS NULL OR p_manifest_digest !~ '^[0-9a-f]{64}$'
     OR p_entity_type NOT IN ('task', 'connection') THEN
    RETURN jsonb_build_object('required', true, 'cleared', false, 'reason', 'invalid_reconciliation_input');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.task_structure_operation_manifests m
    WHERE m.operation_id = p_operation_id
      AND m.owner_id = p_owner_id
      AND m.project_id = p_project_id
      AND m.kind = 'keep-children'
      AND m.manifest_digest = p_manifest_digest
  ) OR NOT EXISTS (
    SELECT 1
    FROM public.sync_operation_log l
    WHERE l.operation_id = p_operation_id
      AND l.user_id = p_owner_id
      AND l.entity_type = 'task-structure-keep-children'
      AND l.entity_id = p_project_id
      AND l.status IN ('applied', 'idempotent-replay')
      AND l.result_payload->>'manifest_digest' = p_manifest_digest
  ) THEN
    RETURN jsonb_build_object(
      'required', true, 'cleared', false, 'reason', 'manifest_evidence_mismatch',
      'entity_type', p_entity_type, 'entity_id', p_entity_id,
      'source_operation_id', p_operation_id, 'restore_operation_id', p_restore_operation_id,
      'manifest_digest', p_manifest_digest
    );
  END IF;

  IF p_entity_type = 'task' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.tasks t
      WHERE t.id = p_entity_id AND t.project_id = p_project_id AND t.deleted_at IS NULL
    ) INTO v_live;
  ELSE
    SELECT EXISTS (
      SELECT 1 FROM public.connections c
      WHERE c.id = p_entity_id AND c.project_id = p_project_id AND c.deleted_at IS NULL
    ) INTO v_live;
  END IF;

  IF NOT v_live THEN
    RETURN jsonb_build_object(
      'required', true, 'cleared', false, 'reason', 'domain_restore_not_visible',
      'entity_type', p_entity_type, 'entity_id', p_entity_id,
      'source_operation_id', p_operation_id, 'restore_operation_id', p_restore_operation_id,
      'manifest_digest', p_manifest_digest
    );
  END IF;

  SELECT * INTO v_projection
  FROM public.sync_command_projection p
  WHERE p.user_id = p_owner_id
    AND p.entity_type = p_entity_type
    AND p.entity_id = p_entity_id
  FOR UPDATE;

  IF NOT FOUND OR v_projection.tombstone IS NULL THEN
    RETURN jsonb_build_object(
      'required', false, 'cleared', false, 'reason', 'no_projection_tombstone',
      'entity_type', p_entity_type, 'entity_id', p_entity_id,
      'source_operation_id', p_operation_id, 'restore_operation_id', p_restore_operation_id,
      'manifest_digest', p_manifest_digest
    );
  END IF;

  BEGIN
    v_projection_operation := NULLIF(v_projection.tombstone->>'operationId', '')::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    v_projection_operation := NULL;
  END;

  IF v_projection_operation IS DISTINCT FROM p_operation_id THEN
    RETURN jsonb_build_object(
      'required', true, 'cleared', false, 'reason', 'projection_tombstone_operation_mismatch',
      'entity_type', p_entity_type, 'entity_id', p_entity_id,
      'source_operation_id', p_operation_id, 'restore_operation_id', p_restore_operation_id,
      'manifest_digest', p_manifest_digest,
      'projection_operation_id', v_projection_operation
    );
  END IF;

  -- A server-generated restore must strictly dominate both lifecycle clocks,
  -- including a tombstone with a nonzero logical counter in this same millisecond.
  IF COALESCE(v_projection.tombstone->>'physicalMs', '') !~ '^[0-9]{1,16}$'
     OR (v_projection.restore_version IS NOT NULL
       AND COALESCE(v_projection.restore_version->>'physicalMs', '') !~ '^[0-9]{1,16}$') THEN
    RETURN jsonb_build_object('required', true, 'cleared', false,
      'reason', 'projection_lifecycle_clock_invalid', 'entity_type', p_entity_type,
      'entity_id', p_entity_id);
  END IF;
  v_next_physical := GREATEST(
    (v_projection.tombstone->>'physicalMs')::BIGINT + 1,
    COALESCE((v_projection.restore_version->>'physicalMs')::BIGINT + 1, 0),
    floor(extract(epoch FROM clock_timestamp()) * 1000)::BIGINT
  );
  IF v_next_physical > 9007199254740991 THEN
    RETURN jsonb_build_object('required', true, 'cleared', false,
      'reason', 'projection_lifecycle_clock_exhausted', 'entity_type', p_entity_type,
      'entity_id', p_entity_id);
  END IF;
  v_version := jsonb_build_object('physicalMs', v_next_physical, 'logical', 0,
    'deviceId', 'task-structure-restore', 'operationId', p_restore_operation_id);

  v_evidence_digest := public.task_structure_manifest_digest(
    p_owner_id, p_project_id, p_restore_operation_id, 'projection-reconciliation',
    jsonb_build_object(
      'entity_type', p_entity_type,
      'entity_id', p_entity_id,
      'source_operation_id', p_operation_id,
      'manifest_digest', p_manifest_digest,
      'projection_operation_id', v_projection_operation
    )
  );

  UPDATE public.sync_command_projection p
  SET tombstone = NULL,
      restore_version = v_version,
      updated_at = now()
  WHERE p.user_id = p_owner_id
    AND p.entity_type = p_entity_type
    AND p.entity_id = p_entity_id;

  RETURN jsonb_build_object(
    'required', true, 'cleared', true, 'reason', 'exact_operation_evidence',
    'entity_type', p_entity_type, 'entity_id', p_entity_id,
    'source_operation_id', p_operation_id, 'restore_operation_id', p_restore_operation_id,
    'manifest_digest', p_manifest_digest,
    'projection_operation_id', v_projection_operation,
    'restore_version', v_version,
    'evidence_digest', v_evidence_digest
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_reconcile_task_structure_projection(UUID, UUID, TEXT, UUID, UUID, UUID, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;

-- Keep-children forward route: canonical entity locks, lifecycle claims, then the
-- reviewed manifest implementation. Claims are inserted only after the reviewed
-- path accepts the operation, and a claim conflict rolls the whole transaction back.
DO $rename_keep_children$
BEGIN
  IF to_regprocedure('public.sync_apply_task_structure_keep_children_v1(jsonb)') IS NOT NULL
     AND to_regprocedure('public.sync_apply_task_structure_keep_children_v1__legacy(jsonb)') IS NULL THEN
    ALTER FUNCTION public.sync_apply_task_structure_keep_children_v1(JSONB)
      RENAME TO sync_apply_task_structure_keep_children_v1__legacy;
  END IF;
END;
$rename_keep_children$;
REVOKE ALL ON FUNCTION public.sync_apply_task_structure_keep_children_v1__legacy(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_apply_task_structure_keep_children_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_project_id UUID := NULLIF(payload->>'project_id', '')::UUID;
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_entities JSONB := '[]'::JSONB;
  v_entity RECORD;
  v_conflicts JSONB;
  v_result JSONB;
BEGIN
  IF v_owner IS NULL OR v_project_id IS NULL OR v_operation_id IS NULL THEN
    RETURN public.sync_apply_task_structure_keep_children_v1__legacy(payload);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.projects p
    WHERE p.id = v_project_id AND p.owner_id = v_owner AND p.deleted_at IS NULL
  ) THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned_or_deleted');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_operation_id::TEXT, 0));
  PERFORM nanoflow_internal.lock_task_structure_project_exclusive(v_project_id);

  SELECT COALESCE(jsonb_agg(entity ORDER BY entity->>'entity_type', entity->>'entity_id'), '[]'::JSONB)
  INTO v_entities
  FROM (
    SELECT DISTINCT jsonb_build_object(
      'entity_type', 'task',
      'entity_id', NULLIF(m->>'task_id', '')::UUID
    ) AS entity
    FROM jsonb_array_elements(COALESCE(payload->'members', '[]'::JSONB)) m
    WHERE NULLIF(m->>'task_id', '') IS NOT NULL
    UNION
    SELECT DISTINCT jsonb_build_object(
      'entity_type', 'connection',
      'entity_id', NULLIF(c->>'connection_id', '')::UUID
    ) AS entity
    FROM jsonb_array_elements(COALESCE(payload->'connections', '[]'::JSONB)) c
    WHERE NULLIF(c->>'connection_id', '') IS NOT NULL
  ) entities;

  FOR v_entity IN
    SELECT e->>'entity_type' AS entity_type,
           (e->>'entity_id')::UUID AS entity_id
    FROM jsonb_array_elements(v_entities) e
    ORDER BY e->>'entity_type', (e->>'entity_id')::UUID
  LOOP
    PERFORM public.sync_entity_xact_lock(v_owner, v_entity.entity_type, v_entity.entity_id);
  END LOOP;

  SELECT jsonb_agg(jsonb_build_object(
    'entity_type', c.entity_type,
    'entity_id', c.entity_id,
    'operation_id', c.operation_id
  ) ORDER BY c.entity_type, c.entity_id)
  INTO v_conflicts
  FROM public.task_structure_lifecycle_claims c
  JOIN jsonb_array_elements(v_entities) e
    ON c.entity_type = e->>'entity_type'
   AND c.entity_id = (e->>'entity_id')::UUID
  WHERE c.operation_id <> v_operation_id
     OR c.owner_id <> v_owner;

  IF v_conflicts IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'reason', 'task_structure_lifecycle_claim_conflict',
      'operation_id', v_operation_id,
      'conflicts', v_conflicts
    );
  END IF;

  v_result := public.sync_apply_task_structure_keep_children_v1__legacy(payload);
  IF v_result->>'status' IN ('applied', 'idempotent-replay') AND EXISTS (
    SELECT 1 FROM public.task_structure_operation_manifests AS m
    WHERE m.operation_id = v_operation_id AND m.status = 'applied'
      AND NOT EXISTS (SELECT 1 FROM public.task_structure_task_only_restore_receipts r
        WHERE r.operation_id = m.operation_id)
  ) THEN
    PERFORM public.sync_claim_task_structure_lifecycle(
      v_operation_id, v_owner, v_project_id, v_entities
    );
  END IF;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_apply_task_structure_keep_children_v1(JSONB)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_apply_task_structure_keep_children_v1(JSONB)
  TO authenticated;

-- Full structure restore: canonical entity locks, exact claim ownership, reviewed
-- inverse restoration, then projection reconciliation only for the exact source
-- operation. A failed inverse leaves both claims and projection untouched.
DO $rename_full_restore$
BEGIN
  IF to_regprocedure('public.sync_restore_task_structure_operation_v1(jsonb)') IS NOT NULL
     AND to_regprocedure('public.sync_restore_task_structure_operation_v1__legacy(jsonb)') IS NULL THEN
    ALTER FUNCTION public.sync_restore_task_structure_operation_v1(JSONB)
      RENAME TO sync_restore_task_structure_operation_v1__legacy;
  END IF;
END;
$rename_full_restore$;
REVOKE ALL ON FUNCTION public.sync_restore_task_structure_operation_v1__legacy(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_restore_task_structure_operation_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_restore_operation_id UUID := NULLIF(payload->>'restore_operation_id', '')::UUID;
  v_manifest_digest TEXT := NULLIF(payload->>'manifest_digest', '');
  v_manifest public.task_structure_operation_manifests%ROWTYPE;
  v_log public.sync_operation_log%ROWTYPE;
  v_entities JSONB := '[]'::JSONB;
  v_entity RECORD;
  v_conflicts JSONB;
  v_result JSONB;
  v_reconciliation JSONB;
BEGIN
  IF v_owner IS NULL OR v_operation_id IS NULL OR v_restore_operation_id IS NULL
     OR v_manifest_digest IS NULL OR v_manifest_digest !~ '^[0-9a-f]{64}$' THEN
    RETURN public.sync_restore_task_structure_operation_v1__legacy(payload);
  END IF;

  IF v_restore_operation_id = v_operation_id THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'restore_operation_identity_mismatch');
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_restore_operation_id::TEXT, 401202));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_operation_id::TEXT, 0));

  SELECT * INTO v_manifest
  FROM public.task_structure_operation_manifests m
  WHERE m.operation_id = v_operation_id;
  IF NOT FOUND THEN
    RETURN public.sync_restore_task_structure_operation_v1__legacy(payload);
  END IF;
  IF v_manifest.owner_id <> v_owner OR v_manifest.kind <> 'keep-children' THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'manifest_not_owned');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.projects p
    WHERE p.id = v_manifest.project_id AND p.owner_id = v_owner AND p.deleted_at IS NULL
  ) THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned_or_deleted');
  END IF;
  IF v_manifest.manifest_digest <> v_manifest_digest THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_digest_mismatch');
  END IF;

  SELECT * INTO v_log
  FROM public.sync_operation_log l
  WHERE l.operation_id = v_restore_operation_id;
  IF FOUND THEN
    IF v_log.user_id <> v_owner
       OR v_log.entity_type <> 'task-structure-restore'
       OR v_log.entity_id <> v_manifest.project_id THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'restore_operation_identity_mismatch');
    END IF;
    v_result := COALESCE(
      v_log.result_payload,
      jsonb_build_object('status', 'idempotent-replay', 'operation_id', v_operation_id,
        'restore_operation_id', v_restore_operation_id, 'project_id', v_manifest.project_id,
        'manifest_digest', v_manifest.manifest_digest)
    );
    IF v_result->>'operation_id' IS DISTINCT FROM v_operation_id::TEXT
       OR v_result->>'manifest_digest' IS DISTINCT FROM v_manifest.manifest_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'restore_request_mismatch');
    END IF;
    IF v_result->>'status' = 'applied' THEN
      v_result := jsonb_set(v_result, '{status}', '"idempotent-replay"', true);
    END IF;
    RETURN v_result;
  END IF;

  PERFORM nanoflow_internal.lock_task_structure_project_exclusive(v_manifest.project_id);
  SELECT COALESCE(jsonb_agg(entity ORDER BY entity->>'entity_type', entity->>'entity_id'), '[]'::JSONB)
  INTO v_entities
  FROM (
    SELECT DISTINCT jsonb_build_object('entity_type', 'task', 'entity_id', m.task_id) AS entity
    FROM public.task_structure_operation_members m
    WHERE m.operation_id = v_operation_id
    UNION
    SELECT DISTINCT jsonb_build_object(
      'entity_type', 'connection',
      'entity_id', (item->>'connection_id')::UUID
    ) AS entity
    FROM jsonb_array_elements(v_manifest.connection_manifest) item
    WHERE NULLIF(item->>'connection_id', '') IS NOT NULL
  ) entities;

  FOR v_entity IN
    SELECT e->>'entity_type' AS entity_type,
           (e->>'entity_id')::UUID AS entity_id
    FROM jsonb_array_elements(v_entities) e
    ORDER BY e->>'entity_type', (e->>'entity_id')::UUID
  LOOP
    PERFORM public.sync_entity_xact_lock(v_owner, v_entity.entity_type, v_entity.entity_id);
  END LOOP;

  PERFORM 1
  FROM public.connections c
  WHERE c.project_id = v_manifest.project_id
    AND c.id IN (
      SELECT (item->>'connection_id')::UUID
      FROM jsonb_array_elements(v_manifest.connection_manifest) item
      WHERE NULLIF(item->>'connection_id', '') IS NOT NULL
    )
  ORDER BY c.id
  FOR UPDATE;

  SELECT jsonb_agg(jsonb_build_object(
    'entity_type', c.entity_type,
    'entity_id', c.entity_id,
    'operation_id', c.operation_id
  ) ORDER BY c.entity_type, c.entity_id)
  INTO v_conflicts
  FROM public.task_structure_lifecycle_claims c
  JOIN jsonb_array_elements(v_entities) e
    ON c.entity_type = e->>'entity_type'
   AND c.entity_id = (e->>'entity_id')::UUID
  WHERE c.operation_id <> v_operation_id
     OR c.owner_id <> v_owner;

  IF v_conflicts IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'reason', 'task_structure_lifecycle_claim_conflict',
      'operation_id', v_operation_id,
      'conflicts', v_conflicts
    );
  END IF;

  BEGIN
    PERFORM pg_catalog.set_config(
      'nanoflow.task_structure_lifecycle_bypass', v_operation_id::TEXT, true
    );
    v_result := public.sync_restore_task_structure_operation_v1__legacy(payload);
    PERFORM pg_catalog.set_config('nanoflow.task_structure_lifecycle_bypass', '', true);

    IF v_result->>'status' NOT IN ('applied', 'idempotent-replay') THEN
      RETURN v_result;
    END IF;

    SELECT jsonb_build_object(
      'tasks', COALESCE((
        SELECT jsonb_agg(public.sync_reconcile_task_structure_projection(
          v_owner, v_manifest.project_id, 'task', m.task_id,
          v_operation_id, v_restore_operation_id, v_manifest.manifest_digest
        ) ORDER BY m.task_id)
        FROM public.task_structure_operation_members m
        WHERE m.operation_id = v_operation_id
      ), '[]'::JSONB),
      'connections', COALESCE((
        SELECT jsonb_agg(public.sync_reconcile_task_structure_projection(
          v_owner, v_manifest.project_id, 'connection', (item->>'connection_id')::UUID,
          v_operation_id, v_restore_operation_id, v_manifest.manifest_digest
        ) ORDER BY (item->>'connection_id')::UUID)
        FROM jsonb_array_elements(v_manifest.connection_manifest) item
        WHERE item->>'connection_id' IS NOT NULL
      ), '[]'::JSONB)
    ) INTO v_reconciliation;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements((v_reconciliation->'tasks') || (v_reconciliation->'connections')) i
      WHERE i->>'required' = 'true' AND i->>'cleared' IS DISTINCT FROM 'true'
    ) THEN
      RAISE SQLSTATE 'NF001';
    END IF;

    DELETE FROM public.task_structure_lifecycle_claims c
    WHERE c.operation_id = v_operation_id;

    v_result := jsonb_set(v_result, '{reconciliation}', v_reconciliation, true);
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status, result_payload
    ) VALUES (
      v_restore_operation_id, v_owner, 'task-structure-restore', v_manifest.project_id,
      'applied', v_result
    );
  EXCEPTION WHEN SQLSTATE 'NF001' THEN
    -- Every projection write in this block rolled back. Report only blockers.
    SELECT jsonb_object_agg(entity.key, (
      SELECT COALESCE(jsonb_agg(item ORDER BY ordinality), '[]'::JSONB)
      FROM jsonb_array_elements(entity.value) WITH ORDINALITY AS x(item, ordinality)
      WHERE item->>'required' = 'true' AND item->>'cleared' IS DISTINCT FROM 'true'
    )) INTO v_reconciliation
    FROM jsonb_each(v_reconciliation) entity;
    RETURN jsonb_build_object('status', 'reconciliation-pending',
      'reason', 'dedicated_projection_reconciliation_pending',
      'operation_id', v_operation_id, 'restore_operation_id', v_restore_operation_id,
      'project_id', v_manifest.project_id, 'reconciliation', v_reconciliation);
  END;

  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_restore_task_structure_operation_v1(JSONB)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_restore_task_structure_operation_v1(JSONB)
  TO authenticated;

-- Task-only terminal recovery: the root is the only domain row restored, but the
-- whole manifest claim set is locked and released atomically. Projection clearing
-- is limited to the exact source operation.
DO $rename_task_only$
BEGIN
  IF to_regprocedure('public.sync_restore_task_only_v1(jsonb)') IS NOT NULL
     AND to_regprocedure('public.sync_restore_task_only_v1__legacy(jsonb)') IS NULL THEN
    ALTER FUNCTION public.sync_restore_task_only_v1(JSONB)
      RENAME TO sync_restore_task_only_v1__legacy;
  END IF;
END;
$rename_task_only$;
REVOKE ALL ON FUNCTION public.sync_restore_task_only_v1__legacy(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_restore_task_only_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_restore_operation_id UUID := NULLIF(payload->>'restore_operation_id', '')::UUID;
  v_deleted_task_id UUID := NULLIF(payload->>'deleted_task_id', '')::UUID;
  v_expected_deleted_at TIMESTAMPTZ;
  v_expected_deleted_ms BIGINT;
  v_manifest public.task_structure_operation_manifests%ROWTYPE;
  v_log public.sync_operation_log%ROWTYPE;
  v_entities JSONB := '[]'::JSONB;
  v_conflicts JSONB;
  v_result JSONB;
  v_reconciliation JSONB;
  v_item JSONB;
BEGIN
  IF v_owner IS NULL OR v_operation_id IS NULL OR v_restore_operation_id IS NULL
     OR v_deleted_task_id IS NULL THEN
    RETURN public.sync_restore_task_only_v1__legacy(payload);
  END IF;

  IF v_restore_operation_id = v_operation_id THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'restore_operation_identity_mismatch');
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_restore_operation_id::TEXT, 401202));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_operation_id::TEXT, 0));

  SELECT * INTO v_manifest
  FROM public.task_structure_operation_manifests m
  WHERE m.operation_id = v_operation_id;
  IF NOT FOUND THEN
    RETURN public.sync_restore_task_only_v1__legacy(payload);
  END IF;
  IF v_manifest.owner_id <> v_owner OR v_manifest.kind <> 'keep-children' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_not_owned');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.projects p
    WHERE p.id = v_manifest.project_id AND p.owner_id = v_owner AND p.deleted_at IS NULL
  ) THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned_or_deleted');
  END IF;
  IF NULLIF(payload->>'project_id', '') IS DISTINCT FROM v_manifest.project_id::TEXT THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'restore_request_mismatch');
  END IF;

  SELECT * INTO v_log
  FROM public.sync_operation_log l
  WHERE l.operation_id = v_restore_operation_id;
  IF FOUND THEN
    IF v_log.user_id <> v_owner
       OR v_log.entity_type <> 'task-structure-task-only-restore'
       OR v_log.entity_id <> v_manifest.project_id THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'restore_operation_identity_mismatch');
    END IF;
    v_result := COALESCE(
      v_log.result_payload,
      jsonb_build_object('status', 'idempotent-replay', 'operation_id', v_operation_id,
        'restore_operation_id', v_restore_operation_id, 'project_id', v_manifest.project_id,
        'deleted_task_id', v_deleted_task_id, 'manifest_digest', v_manifest.manifest_digest)
    );
    IF v_result->>'operation_id' IS DISTINCT FROM v_operation_id::TEXT
       OR v_result->>'deleted_task_id' IS DISTINCT FROM v_deleted_task_id::TEXT
       OR v_result->>'manifest_digest' IS DISTINCT FROM v_manifest.manifest_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'restore_request_mismatch');
    END IF;
    BEGIN
      v_expected_deleted_at := NULLIF(payload->>'expected_deleted_at', '')::TIMESTAMPTZ;
      v_expected_deleted_ms := floor(extract(epoch FROM v_expected_deleted_at) * 1000)::BIGINT;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid_expected_deleted_at');
    END;
    IF v_expected_deleted_at IS NULL
       OR v_result->>'request_digest' IS DISTINCT FROM public.task_structure_manifest_digest(
         v_owner, v_manifest.project_id, v_restore_operation_id, 'task-only-restore',
         jsonb_build_object(
           'source_operation_id', v_operation_id,
           'deleted_task_id', v_deleted_task_id,
           'expected_deleted_at_ms', v_expected_deleted_ms,
           'manifest_digest', v_manifest.manifest_digest
         )
       ) THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'restore_request_mismatch');
    END IF;
    IF v_result->>'status' = 'applied' THEN
      v_result := jsonb_set(v_result, '{status}', '"idempotent-replay"', true);
    END IF;
    RETURN v_result;
  END IF;

  PERFORM nanoflow_internal.lock_task_structure_project_exclusive(v_manifest.project_id);
  v_entities := jsonb_build_array(jsonb_build_object('entity_type', 'task', 'entity_id', v_deleted_task_id));
  PERFORM public.sync_entity_xact_lock(v_owner, 'task', v_deleted_task_id);

  SELECT jsonb_agg(jsonb_build_object(
    'entity_type', c.entity_type,
    'entity_id', c.entity_id,
    'operation_id', c.operation_id
  ) ORDER BY c.entity_type, c.entity_id)
  INTO v_conflicts
  FROM public.task_structure_lifecycle_claims c
  JOIN jsonb_array_elements(v_entities) e
    ON c.entity_type = e->>'entity_type'
   AND c.entity_id = (e->>'entity_id')::UUID
  WHERE c.operation_id <> v_operation_id
     OR c.owner_id <> v_owner;

  IF v_conflicts IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'reason', 'task_structure_lifecycle_claim_conflict',
      'operation_id', v_operation_id,
      'conflicts', v_conflicts
    );
  END IF;

  BEGIN
    PERFORM pg_catalog.set_config(
      'nanoflow.task_structure_lifecycle_bypass', v_operation_id::TEXT, true
    );
    v_result := public.sync_restore_task_only_v1__legacy(payload);
    PERFORM pg_catalog.set_config('nanoflow.task_structure_lifecycle_bypass', '', true);

    IF v_result->>'status' NOT IN ('applied', 'idempotent-replay') THEN
      RETURN v_result;
    END IF;

    v_item := public.sync_reconcile_task_structure_projection(
      v_owner, v_manifest.project_id, 'task', v_deleted_task_id,
      v_operation_id, v_restore_operation_id, v_manifest.manifest_digest
    );
    v_reconciliation := jsonb_build_object('tasks', jsonb_build_array(v_item), 'connections', '[]'::JSONB);

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements((v_reconciliation->'tasks') || (v_reconciliation->'connections')) i
      WHERE i->>'required' = 'true' AND i->>'cleared' IS DISTINCT FROM 'true'
    ) THEN
      RAISE SQLSTATE 'NF001';
    END IF;

    DELETE FROM public.task_structure_lifecycle_claims c
    WHERE c.operation_id = v_operation_id;

    v_result := jsonb_set(v_result, '{reconciliation}', v_reconciliation, true);
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status, result_payload
    ) VALUES (
      v_restore_operation_id, v_owner, 'task-structure-task-only-restore', v_manifest.project_id,
      'applied', v_result
    );
  EXCEPTION WHEN SQLSTATE 'NF001' THEN
    -- Every projection write in this block rolled back. Report only blockers.
    SELECT jsonb_object_agg(entity.key, (
      SELECT COALESCE(jsonb_agg(item ORDER BY ordinality), '[]'::JSONB)
      FROM jsonb_array_elements(entity.value) WITH ORDINALITY AS x(item, ordinality)
      WHERE item->>'required' = 'true' AND item->>'cleared' IS DISTINCT FROM 'true'
    )) INTO v_reconciliation
    FROM jsonb_each(v_reconciliation) entity;
    RETURN jsonb_build_object('status', 'reconciliation-pending',
      'reason', 'dedicated_projection_reconciliation_pending',
      'operation_id', v_operation_id, 'restore_operation_id', v_restore_operation_id,
      'project_id', v_manifest.project_id, 'reconciliation', v_reconciliation);
  END;

  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_restore_task_only_v1(JSONB)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_restore_task_only_v1(JSONB)
  TO authenticated;

-- Generic direct RPCs share the ingress entity-lock namespace and fail closed
-- before a generic purge can consume a dedicated manifest member or a generic
-- task upsert can clear a dedicated root.
DO $rename_generic_task$
BEGIN
  IF to_regprocedure('public.sync_upsert_task(jsonb)') IS NOT NULL
     AND to_regprocedure('public.sync_upsert_task__pre_claim_20261211(jsonb)') IS NULL THEN
    ALTER FUNCTION public.sync_upsert_task(JSONB)
      RENAME TO sync_upsert_task__pre_claim_20261211;
  END IF;
  IF to_regprocedure('public.sync_delete_tasks(jsonb)') IS NOT NULL
     AND to_regprocedure('public.sync_delete_tasks__pre_claim_20261211(jsonb)') IS NULL THEN
    ALTER FUNCTION public.sync_delete_tasks(JSONB)
      RENAME TO sync_delete_tasks__pre_claim_20261211;
  END IF;
  IF to_regprocedure('public.sync_upsert_connection(jsonb)') IS NOT NULL
     AND to_regprocedure('public.sync_upsert_connection__pre_claim_20261211(jsonb)') IS NULL THEN
    ALTER FUNCTION public.sync_upsert_connection(JSONB)
      RENAME TO sync_upsert_connection__pre_claim_20261211;
  END IF;
END;
$rename_generic_task$;
REVOKE ALL ON FUNCTION public.sync_upsert_task__pre_claim_20261211(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_delete_tasks__pre_claim_20261211(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_upsert_connection__pre_claim_20261211(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_upsert_task(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_task JSONB := COALESCE(payload->'task', '{}'::JSONB);
  v_task_id UUID := NULLIF(v_task->>'id', '')::UUID;
  v_project_id UUID := NULLIF(v_task->>'project_id', '')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;

  IF v_task_id IS NOT NULL AND v_user IS NOT NULL THEN
    PERFORM public.sync_entity_xact_lock(v_user, 'task', v_task_id);
  END IF;

  IF v_user IS NOT NULL AND v_task_id IS NOT NULL AND v_project_id IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.task_structure_lifecycle_claims c
       JOIN public.task_structure_operation_manifests m ON m.operation_id = c.operation_id
       JOIN public.task_structure_operation_members mem
         ON mem.operation_id = c.operation_id AND mem.task_id = c.entity_id
       LEFT JOIN public.tasks t ON t.id = c.entity_id AND t.project_id = c.project_id
       WHERE c.entity_type = 'task'
         AND c.entity_id = v_task_id
         AND c.owner_id = v_user AND c.project_id = v_project_id
         AND m.status = 'applied'
         AND mem.pre_deleted_at IS NULL
         AND mem.post_deleted_at IS NOT NULL
         AND (t.id IS NULL OR (t.deleted_at IS NOT NULL
           AND v_task ? 'deleted_at' AND v_task->'deleted_at' = 'null'::JSONB))
     ) THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'reason', 'dedicated_task_structure_restore_required',
      'operation_id', v_op_id,
      'task_id', v_task_id
    );
  END IF;

  RETURN public.sync_upsert_task__pre_claim_20261211(payload);
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_upsert_task(JSONB)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_task(JSONB)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.sync_delete_tasks(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_task_ids UUID[] := ARRAY[]::UUID[];
  v_max_task_ids CONSTANT INTEGER := 100;
  v_delete_mode TEXT := COALESCE(NULLIF(payload->>'delete_mode', ''), 'purge');
  v_task_id UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;

  IF payload ? 'task_ids' AND jsonb_typeof(payload->'task_ids') <> 'array' THEN
    RAISE EXCEPTION 'sync_delete_tasks task_ids must be a JSON array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(COALESCE(payload->'task_ids', '[]'::JSONB)) > v_max_task_ids THEN
    RAISE EXCEPTION 'sync_delete_tasks accepts at most % task ids', v_max_task_ids USING ERRCODE = '22023';
  END IF;
  SELECT COALESCE(array_agg(DISTINCT value::UUID ORDER BY value::UUID), ARRAY[]::UUID[])
  INTO v_task_ids
  FROM jsonb_array_elements_text(payload->'task_ids') value
  WHERE value IS NOT NULL;

  IF v_user IS NOT NULL THEN
    FOREACH v_task_id IN ARRAY v_task_ids
    LOOP
      PERFORM public.sync_entity_xact_lock(v_user, 'task', v_task_id);
    END LOOP;
  END IF;

  IF v_user IS NOT NULL AND v_delete_mode = 'purge' AND array_length(v_task_ids, 1) IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.task_structure_lifecycle_claims c
       JOIN public.task_structure_operation_manifests m ON m.operation_id = c.operation_id
       WHERE c.entity_type = 'task'
         AND c.entity_id = ANY(v_task_ids)
         AND c.owner_id = v_user
         AND m.status = 'applied'
     ) THEN
    RETURN jsonb_build_object(
      'status', 'rejected',
      'reason', 'task_structure_restore_pending',
      'operation_id', v_op_id,
      'task_ids', to_jsonb(v_task_ids)
    );
  END IF;

  RETURN public.sync_delete_tasks__pre_claim_20261211(payload);
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_delete_tasks(JSONB)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_delete_tasks(JSONB)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_upsert_connection(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_connection JSONB := COALESCE(payload->'connection', '{}'::JSONB);
  v_connection_id UUID := NULLIF(v_connection->>'id', '')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;

  IF v_connection_id IS NOT NULL AND v_user IS NOT NULL THEN
    PERFORM public.sync_entity_xact_lock(v_user, 'connection', v_connection_id);
  END IF;
  RETURN public.sync_upsert_connection__pre_claim_20261211(payload);
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_upsert_connection(JSONB)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_connection(JSONB)
  TO authenticated, service_role;

COMMENT ON TABLE public.task_structure_lifecycle_claims IS
  'Active dedicated task-structure operation claims. Claims fence generic purge/root restore and overlapping dedicated operations; they do not freeze ordinary member edits.';
COMMENT ON FUNCTION public.sync_entity_xact_lock(UUID, TEXT, UUID) IS
  'Shared owner/entity transaction lock. Uses the ingress 401201 namespace.';
COMMENT ON FUNCTION public.sync_reconcile_task_structure_projection(UUID, UUID, TEXT, UUID, UUID, UUID, TEXT) IS
  'Clears a task/connection projection tombstone only when the exact dedicated source operation and live domain restore are both proven.';

-- Close task-structure claim gaps with explicit evidence only. Existing applied
-- manifests are accepted only when their exact task/connection claim set already
-- exists. Missing claims are never inferred or backfilled.
DO $preflight$
BEGIN
  IF to_regclass('public.task_structure_lifecycle_claims') IS NULL
     OR to_regclass('public.task_structure_operation_manifests') IS NULL
     OR to_regclass('public.task_structure_operation_members') IS NULL
     OR to_regclass('public.task_structure_task_only_restore_receipts') IS NULL THEN
    RAISE EXCEPTION '20261211161000 requires task-structure manifests, claims and task-only receipts';
  END IF;
  IF to_regprocedure('public.sync_claim_task_structure_lifecycle(uuid,uuid,uuid,jsonb)') IS NULL
     OR to_regprocedure('public.guard_task_structure_lifecycle_write()') IS NULL
     OR to_regnamespace('nanoflow_internal') IS NULL THEN
    RAISE EXCEPTION '20261211161000 requires the reviewed lifecycle claims migration and internal schema';
  END IF;
  IF NOT has_schema_privilege('authenticated', 'nanoflow_internal', 'USAGE')
     OR NOT has_schema_privilege('service_role', 'nanoflow_internal', 'USAGE') THEN
    RAISE EXCEPTION '20261211161000 requires internal schema USAGE for write roles';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.tasks'::regclass
      AND t.tgname = 'zy_task_structure_lifecycle_write'
      AND t.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION '20261211161000 requires the active task lifecycle trigger';
  END IF;
END;
$preflight$;

-- Hold row writers only for this one-time verification and trigger installation.
LOCK TABLE public.projects, public.tasks, public.connections,
  public.task_structure_operation_manifests,
  public.task_structure_operation_members,
  public.task_structure_task_only_restore_receipts,
  public.task_structure_lifecycle_claims
  IN SHARE MODE;

CREATE OR REPLACE FUNCTION public.sync_validate_task_structure_lifecycle_claims()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_operation_id UUID;
  v_manifest_count INTEGER := 0;
  v_claim_count BIGINT := 0;
BEGIN
  -- Claims may exist only for an applied operation that still owns an inverse.
  SELECT c.operation_id INTO v_operation_id
  FROM public.task_structure_lifecycle_claims c
  LEFT JOIN public.task_structure_operation_manifests m
    ON m.operation_id = c.operation_id
  LEFT JOIN public.task_structure_task_only_restore_receipts r
    ON r.operation_id = c.operation_id
  WHERE m.operation_id IS NULL
     OR m.status <> 'applied'
     OR r.operation_id IS NOT NULL
     OR c.owner_id IS DISTINCT FROM m.owner_id
     OR c.project_id IS DISTINCT FROM m.project_id
  LIMIT 1;
  IF v_operation_id IS NOT NULL THEN
    RAISE EXCEPTION 'task_structure_lifecycle_claim_terminal_or_orphan'
      USING DETAIL = pg_catalog.format('operation_id=%s', v_operation_id);
  END IF;

  -- The connection identity array must already be structurally admissible.
  SELECT m.operation_id INTO v_operation_id
  FROM public.task_structure_operation_manifests m
  WHERE m.status = 'applied'
    AND NOT EXISTS (
      SELECT 1 FROM public.task_structure_task_only_restore_receipts r
      WHERE r.operation_id = m.operation_id
    )
    AND (
      jsonb_typeof(m.connection_manifest) IS DISTINCT FROM 'array'
      OR m.connection_count <> jsonb_array_length(m.connection_manifest)
      OR EXISTS (
        SELECT 1 FROM pg_catalog.jsonb_array_elements(m.connection_manifest) item
        WHERE jsonb_typeof(item) IS DISTINCT FROM 'object'
           OR jsonb_typeof(item->'connection_id') IS DISTINCT FROM 'string'
           OR (item->>'connection_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      )
      OR m.connection_count <> (
        SELECT count(DISTINCT item->>'connection_id')
        FROM pg_catalog.jsonb_array_elements(m.connection_manifest) item
      )
    )
  LIMIT 1;
  IF v_operation_id IS NOT NULL THEN
    RAISE EXCEPTION 'task_structure_lifecycle_claim_connection_manifest_invalid'
      USING DETAIL = pg_catalog.format('operation_id=%s', v_operation_id);
  END IF;

  -- Counts and exact claim membership must already be settled. This preflight
  -- deliberately does not inspect current task structure, because ordinary
  -- later child edits are allowed to make the inverse refuse on demand.
  WITH candidates AS (
    SELECT m.*
    FROM public.task_structure_operation_manifests m
    WHERE m.status = 'applied'
      AND NOT EXISTS (
        SELECT 1 FROM public.task_structure_task_only_restore_receipts r
        WHERE r.operation_id = m.operation_id
      )
  ), expected AS (
    SELECT 'task'::TEXT AS entity_type, mem.task_id AS entity_id,
      m.operation_id, m.owner_id, m.project_id
    FROM candidates m
    JOIN public.task_structure_operation_members mem ON mem.operation_id = m.operation_id
    UNION ALL
    SELECT 'connection'::TEXT, (item->>'connection_id')::UUID,
      m.operation_id, m.owner_id, m.project_id
    FROM candidates m
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(m.connection_manifest) item
  )
  SELECT m.operation_id INTO v_operation_id
  FROM candidates m
  WHERE m.member_count <> (
      SELECT count(*)::INTEGER FROM public.task_structure_operation_members mem
      WHERE mem.operation_id = m.operation_id
    )
    OR (
      SELECT count(*) FROM public.task_structure_lifecycle_claims c
      WHERE c.operation_id = m.operation_id
    ) <> m.member_count + m.connection_count
    OR EXISTS (
      SELECT 1
      FROM expected e
      LEFT JOIN public.task_structure_lifecycle_claims c
        ON c.entity_type = e.entity_type AND c.entity_id = e.entity_id
      WHERE e.operation_id = m.operation_id
        AND (
          c.entity_id IS NULL
          OR c.operation_id IS DISTINCT FROM e.operation_id
          OR c.owner_id IS DISTINCT FROM e.owner_id
          OR c.project_id IS DISTINCT FROM e.project_id
        )
    )
  ORDER BY m.operation_id
  LIMIT 1;
  IF v_operation_id IS NOT NULL THEN
    RAISE EXCEPTION 'task_structure_lifecycle_unsettled_applied_manifest'
      USING DETAIL = pg_catalog.format(
        'operation_id=%s; explicit claims are required, no inference or backfill is performed',
        v_operation_id
      );
  END IF;

  SELECT count(*)::INTEGER INTO v_manifest_count
  FROM public.task_structure_operation_manifests m
  WHERE m.status = 'applied'
    AND NOT EXISTS (
      SELECT 1 FROM public.task_structure_task_only_restore_receipts r
      WHERE r.operation_id = m.operation_id
    );
  SELECT count(*)::BIGINT INTO v_claim_count
  FROM public.task_structure_lifecycle_claims;

  RETURN jsonb_build_object(
    'status', 'ok',
    'pending_manifests', v_manifest_count,
    'claims', v_claim_count
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_validate_task_structure_lifecycle_claims()
  FROM PUBLIC, anon, authenticated, service_role;

-- Private readers execute as the bypass-capable owner because the evidence
-- tables are FORCE RLS with no public policy.
DROP FUNCTION IF EXISTS nanoflow_internal.read_task_structure_lifecycle_claim(TEXT, UUID);
CREATE FUNCTION nanoflow_internal.read_task_structure_lifecycle_claim(
  p_entity_type TEXT,
  p_entity_id UUID
) RETURNS TABLE(
  operation_id UUID,
  owner_id UUID,
  project_id UUID,
  manifest_status TEXT,
  is_root BOOLEAN
)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT c.operation_id, c.owner_id, c.project_id, m.status,
    p_entity_type = 'task' AND EXISTS (
      SELECT 1
      FROM public.task_structure_operation_members mem
      WHERE mem.operation_id = c.operation_id
        AND mem.task_id = c.entity_id
        AND mem.pre_deleted_at IS NULL
        AND mem.post_deleted_at IS NOT NULL
    )
  FROM public.task_structure_lifecycle_claims c
  JOIN public.task_structure_operation_manifests m ON m.operation_id = c.operation_id
  WHERE pg_catalog.pg_trigger_depth() > 0
    AND c.entity_type = p_entity_type
    AND c.entity_id = p_entity_id
  LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION nanoflow_internal.read_task_structure_lifecycle_claim(TEXT, UUID)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION nanoflow_internal.read_task_structure_lifecycle_claim(TEXT, UUID)
  TO authenticated, service_role;

-- The generic parent-boundary check uses the reader above; remove the earlier draft helper.
DROP FUNCTION IF EXISTS nanoflow_internal.is_task_structure_claimed_task(UUID, UUID);


CREATE OR REPLACE FUNCTION nanoflow_internal.has_incident_claimed_connection(
  p_task_id UUID,
  p_project_id UUID
) RETURNS BOOLEAN
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT pg_catalog.pg_trigger_depth() > 0 AND EXISTS (
    SELECT 1
    FROM public.connections c
    JOIN public.task_structure_lifecycle_claims claim
      ON claim.entity_type = 'connection'
     AND claim.entity_id = c.id
     AND claim.project_id = c.project_id
    JOIN public.task_structure_operation_manifests m
      ON m.operation_id = claim.operation_id AND m.status = 'applied'
    WHERE c.project_id = p_project_id
      AND (c.source_id = p_task_id OR c.target_id = p_task_id)
  );
$function$;
REVOKE ALL ON FUNCTION nanoflow_internal.has_incident_claimed_connection(UUID, UUID)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION nanoflow_internal.has_incident_claimed_connection(UUID, UUID)
  TO authenticated, service_role;

-- Invoker-only task fence replaces the earlier root guard so every bypass check
-- sees the real writer role. It preserves root protection and narrows claimed
-- child restrictions to identity/project moves, deletion, parent-boundary crossings or
-- soft-delete that would consume an incident claimed connection.
CREATE OR REPLACE FUNCTION public.guard_task_structure_lifecycle_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_entity_id UUID;
  v_claim RECORD;
  v_bypass TEXT := pg_catalog.current_setting('nanoflow.task_structure_lifecycle_bypass', true);
  v_trusted_actor BOOLEAN := current_user = (
    SELECT pg_catalog.pg_get_userbyid(c.relowner)
    FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.task_structure_operation_manifests'::REGCLASS
  );
  v_incident_candidate BOOLEAN := false;
  v_old_parent_id UUID;
  v_new_parent_id UUID;
  v_structural_write BOOLEAN := false;
  v_lock_project_id UUID;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_structural_write := true;
  ELSIF TG_OP = 'DELETE' THEN
    v_structural_write := true;
  ELSE
    v_structural_write :=
      NEW.id IS DISTINCT FROM OLD.id
      OR NEW.project_id IS DISTINCT FROM OLD.project_id
      OR NEW.parent_id IS DISTINCT FROM OLD.parent_id
      OR NEW.stage IS DISTINCT FROM OLD.stage
      OR NEW."order" IS DISTINCT FROM OLD."order"
      OR NEW.rank IS DISTINCT FROM OLD.rank
      OR NEW.x IS DISTINCT FROM OLD.x
      OR NEW.y IS DISTINCT FROM OLD.y
      OR NEW.short_id IS DISTINCT FROM OLD.short_id
      OR NEW.parking_meta IS DISTINCT FROM OLD.parking_meta
      OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at;
  END IF;

  -- The attempt is nonblocking because PostgreSQL has already locked the target
  -- row before this BEFORE trigger. Waiting for an exclusive holder here could
  -- invert the dedicated path's project-lock -> entity/member-lock order.
  IF v_structural_write AND TG_OP IN ('UPDATE', 'DELETE') THEN
    v_lock_project_id := OLD.project_id;
    IF NOT nanoflow_internal.try_task_structure_project_shared_lock(v_lock_project_id) THEN
      RAISE EXCEPTION 'task_structure_project_lock_busy'
        USING ERRCODE = '40001',
          DETAIL = pg_catalog.format(
            'project_id=%s; retry_same_operation_id=true', v_lock_project_id
          );
    END IF;
  END IF;
  IF v_structural_write AND TG_OP IN ('INSERT', 'UPDATE')
     AND (TG_OP = 'INSERT' OR NEW.project_id IS DISTINCT FROM OLD.project_id) THEN
    v_lock_project_id := NEW.project_id;
    IF NOT nanoflow_internal.try_task_structure_project_shared_lock(v_lock_project_id) THEN
      RAISE EXCEPTION 'task_structure_project_lock_busy'
        USING ERRCODE = '40001',
          DETAIL = pg_catalog.format(
            'project_id=%s; retry_same_operation_id=true', v_lock_project_id
          );
    END IF;
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    v_entity_id := OLD.id;
    v_old_parent_id := OLD.parent_id;
  ELSE
    v_entity_id := NEW.id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_new_parent_id := NEW.parent_id;
  END IF;

  SELECT * INTO v_claim
  FROM nanoflow_internal.read_task_structure_lifecycle_claim('task', v_entity_id);

  IF FOUND THEN
    IF v_claim.manifest_status IS DISTINCT FROM 'applied' THEN
      RAISE EXCEPTION 'task_structure_lifecycle_claim_manifest_invalid'
        USING ERRCODE = 'P0001',
          DETAIL = pg_catalog.format('operation_id=%s task_id=%s', v_claim.operation_id, v_entity_id);
    END IF;

    IF v_trusted_actor AND v_bypass = v_claim.operation_id::TEXT THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
    END IF;

    IF TG_OP IN ('INSERT', 'DELETE') THEN
      RAISE EXCEPTION 'task_structure_restore_pending'
        USING ERRCODE = 'P0001',
          DETAIL = pg_catalog.format('operation_id=%s task_id=%s', v_claim.operation_id, v_entity_id);
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.project_id IS DISTINCT FROM OLD.project_id THEN
      RAISE EXCEPTION 'task_structure_restore_pending'
        USING ERRCODE = 'P0001',
          DETAIL = pg_catalog.format('operation_id=%s task_id=%s', v_claim.operation_id, v_entity_id);
    END IF;

    IF v_claim.is_root AND (
      NEW.parent_id IS DISTINCT FROM OLD.parent_id
      OR NEW.stage IS DISTINCT FROM OLD.stage
      OR NEW."order" IS DISTINCT FROM OLD."order"
      OR NEW.rank IS DISTINCT FROM OLD.rank
      OR NEW.x IS DISTINCT FROM OLD.x
      OR NEW.y IS DISTINCT FROM OLD.y
      OR NEW.short_id IS DISTINCT FROM OLD.short_id
      OR NEW.parking_meta IS DISTINCT FROM OLD.parking_meta
      OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
    ) THEN
      RAISE EXCEPTION 'task_structure_restore_pending'
        USING ERRCODE = 'P0001',
          DETAIL = pg_catalog.format('operation_id=%s task_id=%s', v_claim.operation_id, OLD.id);
    END IF;

    IF NEW.parent_id IS DISTINCT FROM OLD.parent_id
       AND (
         (OLD.parent_id IS NOT NULL AND EXISTS (
           SELECT 1
           FROM nanoflow_internal.read_task_structure_lifecycle_claim('task', OLD.parent_id) old_parent_claim
           WHERE old_parent_claim.manifest_status = 'applied'
         ))
         OR (NEW.parent_id IS NOT NULL AND EXISTS (
           SELECT 1
           FROM nanoflow_internal.read_task_structure_lifecycle_claim('task', NEW.parent_id) new_parent_claim
           WHERE new_parent_claim.manifest_status = 'applied'
         ))
       ) THEN
      RAISE EXCEPTION 'task_structure_restore_pending'
        USING ERRCODE = 'P0001',
          DETAIL = pg_catalog.format(
            'old_parent_id=%s; new_parent_id=%s; operation_id=%s',
            OLD.parent_id, NEW.parent_id, v_claim.operation_id
          );
    END IF;

    IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
       AND nanoflow_internal.has_incident_claimed_connection(OLD.id, OLD.project_id) THEN
      RAISE EXCEPTION 'connection_structure_restore_pending'
        USING ERRCODE = 'P0001',
          DETAIL = pg_catalog.format('endpoint_task_id=%s operation_id=%s', OLD.id, v_claim.operation_id);
    END IF;

    -- Ordinary same-project child structure edits remain legal. The revisioned
    -- inverse decides later whether its stored postimage is still restorable.
    RETURN NEW;
  END IF;

  -- An ordinary task cannot cross into or out of a claimed task subtree. The
  -- parent row does not change, so its own trigger cannot see this structural edit.
  IF TG_OP = 'UPDATE' AND v_old_parent_id IS DISTINCT FROM v_new_parent_id AND EXISTS (
    SELECT 1
    FROM unnest(ARRAY[v_old_parent_id, v_new_parent_id]) AS parent(id)
    CROSS JOIN LATERAL nanoflow_internal.read_task_structure_lifecycle_claim('task', parent.id) c
    WHERE c.manifest_status = 'applied'
      AND (NOT v_trusted_actor OR v_bypass IS DISTINCT FROM c.operation_id::TEXT)
  ) THEN
    RAISE EXCEPTION 'task_structure_restore_pending'
      USING ERRCODE = 'P0001',
        DETAIL = pg_catalog.format(
          'old_parent_id=%s; new_parent_id=%s', v_old_parent_id, v_new_parent_id
        );
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF TG_OP = 'DELETE' THEN
      v_incident_candidate := true;
    ELSE
      v_incident_candidate :=
        NEW.id IS DISTINCT FROM OLD.id
        OR NEW.project_id IS DISTINCT FROM OLD.project_id
        OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL);
    END IF;

    IF v_incident_candidate
       AND nanoflow_internal.has_incident_claimed_connection(OLD.id, OLD.project_id) THEN
      RAISE EXCEPTION 'connection_structure_restore_pending'
        USING ERRCODE = 'P0001',
          DETAIL = pg_catalog.format('endpoint_task_id=%s', OLD.id);
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_task_structure_lifecycle_write()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.guard_task_structure_connection_claim_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_entity_id UUID;
  v_claim RECORD;
  v_bypass TEXT := pg_catalog.current_setting('nanoflow.task_structure_lifecycle_bypass', true);
  v_trusted_actor BOOLEAN := current_user = (
    SELECT pg_catalog.pg_get_userbyid(c.relowner)
    FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.task_structure_operation_manifests'::REGCLASS
  );
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    v_entity_id := OLD.id;
    IF NOT nanoflow_internal.try_task_structure_project_shared_lock(OLD.project_id) THEN
      RAISE EXCEPTION 'task_structure_project_lock_busy' USING ERRCODE = '40001';
    END IF;
  ELSE
    v_entity_id := NEW.id;
  END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.project_id IS DISTINCT FROM OLD.project_id) THEN
    IF NOT nanoflow_internal.try_task_structure_project_shared_lock(NEW.project_id) THEN
      RAISE EXCEPTION 'task_structure_project_lock_busy' USING ERRCODE = '40001';
    END IF;
  END IF;

  SELECT * INTO v_claim
  FROM nanoflow_internal.read_task_structure_lifecycle_claim('connection', v_entity_id);

  IF FOUND THEN
    IF v_claim.manifest_status IS DISTINCT FROM 'applied' THEN
      RAISE EXCEPTION 'task_structure_lifecycle_claim_manifest_invalid'
        USING ERRCODE = 'P0001',
          DETAIL = pg_catalog.format('operation_id=%s connection_id=%s', v_claim.operation_id, v_entity_id);
    END IF;

    IF v_trusted_actor AND v_bypass = v_claim.operation_id::TEXT THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
    END IF;

    RAISE EXCEPTION 'connection_structure_restore_pending'
      USING ERRCODE = 'P0001',
        DETAIL = pg_catalog.format('connection_id=%s operation_id=%s', v_entity_id, v_claim.operation_id);
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_task_structure_connection_claim_write()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS zzz_task_structure_claim_write ON public.tasks;
DROP TRIGGER IF EXISTS zy_task_structure_lifecycle_write ON public.tasks;
CREATE TRIGGER zy_task_structure_lifecycle_write
BEFORE INSERT OR UPDATE OR DELETE ON public.tasks
FOR EACH ROW EXECUTE FUNCTION public.guard_task_structure_lifecycle_write();

DROP TRIGGER IF EXISTS zzz_connection_structure_claim_write ON public.connections;
CREATE TRIGGER zzz_connection_structure_claim_write
BEFORE INSERT OR UPDATE OR DELETE ON public.connections
FOR EACH ROW EXECUTE FUNCTION public.guard_task_structure_connection_claim_write();

CREATE OR REPLACE FUNCTION public.guard_task_structure_owner_transfer()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
     OR OLD.owner_id IS DISTINCT FROM NEW.owner_id THEN
    IF NOT nanoflow_internal.try_task_structure_project_shared_lock(OLD.id) THEN
      RAISE EXCEPTION 'task_structure_project_lock_busy' USING ERRCODE = '40001';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF OLD.owner_id IS DISTINCT FROM NEW.owner_id AND EXISTS (
    SELECT 1
    FROM public.task_structure_operation_manifests m
    WHERE m.project_id = OLD.id
      AND m.status = 'applied'
      AND NOT EXISTS (
        SELECT 1 FROM public.task_structure_task_only_restore_receipts r
        WHERE r.operation_id = m.operation_id
      )
  ) THEN
    RAISE EXCEPTION 'task_structure_owner_transfer_pending'
      USING ERRCODE = 'P0001',
        DETAIL = pg_catalog.format('project_id=%s', OLD.id);
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_task_structure_owner_transfer()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS zzz_project_structure_owner_transfer ON public.projects;
CREATE TRIGGER zzz_project_structure_owner_transfer
BEFORE UPDATE OF owner_id, deleted_at OR DELETE ON public.projects
FOR EACH ROW EXECUTE FUNCTION public.guard_task_structure_owner_transfer();

-- No inference, no partial admission: any applied non-task-only manifest that
-- lacks its exact persisted claim set aborts the deployment transaction.
SELECT public.sync_validate_task_structure_lifecycle_claims();

DO $postflight$
DECLARE
  v_signature TEXT;
  v_owner NAME;
  v_bypass BOOLEAN;
  v_super BOOLEAN;
BEGIN
  FOREACH v_signature IN ARRAY ARRAY[
    'public.sync_claim_task_structure_lifecycle(uuid,uuid,uuid,jsonb)',
    'public.sync_validate_task_structure_lifecycle_claims()',
    'nanoflow_internal.read_task_structure_lifecycle_claim(text,uuid)',
    'nanoflow_internal.has_incident_claimed_connection(uuid,uuid)',
    'public.guard_task_structure_owner_transfer()'
  ] LOOP
    SELECT r.rolname, r.rolbypassrls, r.rolsuper
      INTO v_owner, v_bypass, v_super
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
      WHERE p.oid = pg_catalog.to_regprocedure(v_signature);
    IF v_owner IS NULL OR NOT (v_bypass OR v_super) THEN
      RAISE EXCEPTION 'task-structure claim helpers require a BYPASSRLS/superuser owner: %', v_signature;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.tasks'::regclass
      AND t.tgname = 'zy_task_structure_lifecycle_write' AND t.tgenabled = 'O'
      AND t.tgfoid = 'public.guard_task_structure_lifecycle_write()'::regprocedure
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.connections'::regclass
      AND tgname = 'zzz_connection_structure_claim_write' AND tgenabled = 'O'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.projects'::regclass
      AND tgname = 'zzz_project_structure_owner_transfer' AND tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'task-structure claim guard triggers are missing or disabled';
  END IF;

  IF (SELECT p.prosecdef FROM pg_catalog.pg_proc p
      WHERE p.oid = 'public.guard_task_structure_lifecycle_write()'::regprocedure)
       IS DISTINCT FROM FALSE
     OR (SELECT p.prosecdef FROM pg_catalog.pg_proc p
      WHERE p.oid = 'public.guard_task_structure_connection_claim_write()'::regprocedure)
       IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'task-structure claim guards must remain SECURITY INVOKER';
  END IF;
END;
$postflight$;

COMMENT ON FUNCTION public.sync_validate_task_structure_lifecycle_claims() IS
  'Fails closed when an applied non-task-only manifest lacks its exact persisted task/connection claim set; never infers history.';
COMMENT ON FUNCTION nanoflow_internal.read_task_structure_lifecycle_claim(TEXT, UUID) IS
  'Private owner-privileged claim lookup used by invoker write guards.';
COMMENT ON FUNCTION nanoflow_internal.has_incident_claimed_connection(UUID, UUID) IS
  'Private indexed lookup for a task endpoint incident to a claimed connection.';
COMMENT ON FUNCTION public.guard_task_structure_lifecycle_write() IS
  'Consolidated invoker task fence preserving root protection, claimed identity/project/deletion, parent-boundary crossings and incident connection cascade checks; bypass also requires trusted owner execution.';
COMMENT ON FUNCTION public.guard_task_structure_connection_claim_write() IS
  'Invoker connection fence; any generic mutation of a claimed connection requires trusted owner execution plus the exact operation marker.';
COMMENT ON FUNCTION public.guard_task_structure_owner_transfer() IS
  'Prevents project owner transfer while an applied non-task-only structural manifest remains recoverable.';

-- Keep applied structure recovery available without blocking cleanup of unrelated rows.
CREATE OR REPLACE FUNCTION public.task_structure_has_retention_claim(p_project_id uuid, p_task_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog
AS $claim$
  SELECT EXISTS (
    SELECT 1
    FROM public.task_structure_lifecycle_claims c
    WHERE c.project_id = p_project_id AND c.entity_type = 'task' AND c.entity_id = p_task_id
  ) OR EXISTS (
    SELECT 1
    FROM public.connections edge
    JOIN public.task_structure_lifecycle_claims c
      ON c.entity_type = 'connection' AND c.entity_id = edge.id AND c.project_id = edge.project_id
    WHERE edge.project_id = p_project_id AND (edge.source_id = p_task_id OR edge.target_id = p_task_id)
  );
$claim$;
REVOKE ALL ON FUNCTION public.task_structure_has_retention_claim(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Exact preimages observed in production and in the standalone fresh-init.
DO $retention_preflight$
DECLARE
  task_oid oid := 'public.cleanup_old_deleted_tasks()'::regprocedure;
  connection_oid oid := 'public.cleanup_old_deleted_connections()'::regprocedure;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid IN (task_oid, connection_oid)
      AND (p.proowner <> 'postgres'::regrole OR NOT p.prosecdef
        OR p.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
        OR has_function_privilege('anon', p.oid, 'EXECUTE')
        OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
        OR has_function_privilege('service_role', p.oid, 'EXECUTE'))
  ) THEN
    RAISE EXCEPTION 'task structure retention function metadata drift';
  END IF;
  IF (SELECT md5(replace(prosrc, chr(13) || chr(10), chr(10))) FROM pg_catalog.pg_proc WHERE oid = task_oid)
       NOT IN ('bdb26d78fe6b317eb13d5b82b712ec21', 'b0342323d488b48a5124db83d6a6eef7')
     OR (SELECT md5(replace(prosrc, chr(13) || chr(10), chr(10))) FROM pg_catalog.pg_proc WHERE oid = connection_oid)
       NOT IN ('c72bee6bc97d6e78a86e8a08fe29d978', '16928885f3affec0d66af6609f102e3f', '24c44ef04dfb4e1a788f1ebcb8cb2444') THEN
    RAISE EXCEPTION 'task structure retention requires reviewed cleanup function bodies';
  END IF;
END;
$retention_preflight$;

CREATE OR REPLACE FUNCTION public.cleanup_old_deleted_tasks()
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted_count INTEGER := 0;
  v_attachment_job_count INTEGER := 0;
  task_record RECORD;
  connection_record RECORD;
  attachment_path TEXT;
  attachment_paths TEXT[];
  v_attachments JSONB;
  v_has_hold BOOLEAN;
BEGIN
  FOR task_record IN
    SELECT tasks.id AS task_id,
      tasks.project_id,
      projects.owner_id
    FROM public.tasks AS tasks
    JOIN public.projects AS projects ON projects.id = tasks.project_id
    WHERE tasks.deleted_at IS NOT NULL
      AND tasks.deleted_at < NOW() - INTERVAL '30 days'
      AND NOT public.task_structure_has_retention_claim(tasks.project_id, tasks.id)
      AND NOT EXISTS (
        SELECT 1 FROM public.attachment_object_restore_holds AS h
        WHERE h.project_id = tasks.project_id
          AND h.task_id = tasks.id
      )
    ORDER BY tasks.deleted_at ASC, tasks.id ASC
    LIMIT v_batch_size
  LOOP
    IF NOT nanoflow_internal.try_task_structure_project_shared_lock(task_record.project_id) THEN
      CONTINUE;
    END IF;

    -- Never block on task advisory while holding a task row. A concurrent
    -- acquire/claim owns the task key; skip this candidate and revisit later.
    IF NOT pg_try_advisory_xact_lock(hashtextextended(
      'nanoflow:attachment:restore-task:' || task_record.project_id::text || ':' || task_record.task_id::text,
      0
    )) THEN
      CONTINUE;
    END IF;

    SELECT tasks.attachments
      INTO v_attachments
    FROM public.tasks AS tasks
    JOIN public.projects AS projects ON projects.id = tasks.project_id
    WHERE tasks.id = task_record.task_id
      AND tasks.project_id = task_record.project_id
      AND projects.owner_id = task_record.owner_id
      AND tasks.deleted_at IS NOT NULL
      AND tasks.deleted_at < NOW() - INTERVAL '30 days'
      AND NOT EXISTS (
        SELECT 1 FROM public.attachment_object_restore_holds AS h
        WHERE h.project_id = tasks.project_id
          AND h.task_id = tasks.id
      )
    FOR UPDATE OF tasks SKIP LOCKED;

    IF NOT FOUND OR public.task_structure_has_retention_claim(task_record.project_id, task_record.task_id) THEN
      CONTINUE;
    END IF;

    -- Close the selection/acquire window. The task identity was locked above,
    -- so a hold added after candidate selection is visible here.
    IF EXISTS (
      SELECT 1 FROM public.attachment_object_restore_holds AS h
      WHERE h.project_id = task_record.project_id
        AND h.task_id = task_record.task_id
    ) THEN
      CONTINUE;
    END IF;

    attachment_paths := public.attachment_object_paths(
      task_record.owner_id,
      task_record.project_id,
      task_record.task_id,
      v_attachments,
      false
    );
    FOR attachment_path IN
      SELECT object_path
      FROM (SELECT DISTINCT unnest(attachment_paths) AS object_path) AS ordered_paths
      ORDER BY object_path COLLATE "C"
    LOOP
      PERFORM pg_advisory_xact_lock(
        hashtextextended('nanoflow:attachment:attachments:' || attachment_path, 0)
      );
    END LOOP;

    SELECT EXISTS(
      SELECT 1 FROM public.attachment_object_restore_holds AS h
      WHERE h.bucket = 'attachments'
        AND h.object_path = ANY(attachment_paths)
    ) INTO v_has_hold;
    IF v_has_hold THEN
      CONTINUE;
    END IF;

    IF cardinality(attachment_paths) > 0 THEN
      UPDATE public.tasks
      SET attachments = NULL
      WHERE id = task_record.task_id;

      INSERT INTO public.attachment_cleanup_jobs (
        bucket, object_path, owner_id, project_id, task_id
      )
      SELECT 'attachments', paths.object_path,
        task_record.owner_id, task_record.project_id, task_record.task_id
      FROM unnest(attachment_paths) AS paths(object_path)
      ON CONFLICT (bucket, object_path) DO NOTHING;
      v_attachment_job_count := v_attachment_job_count + cardinality(attachment_paths);
    END IF;

    INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
    VALUES (task_record.task_id, task_record.project_id, NOW(), NULL)
    ON CONFLICT (task_id) DO UPDATE SET
      project_id = EXCLUDED.project_id,
      deleted_at = EXCLUDED.deleted_at,
      deleted_by = EXCLUDED.deleted_by;

    FOR connection_record IN
      SELECT connections.id AS connection_id, connections.project_id
      FROM public.connections AS connections
      WHERE connections.project_id = task_record.project_id
        AND (connections.source_id = task_record.task_id
          OR connections.target_id = task_record.task_id)
      FOR UPDATE
    LOOP
      INSERT INTO public.connection_tombstones (
        connection_id, project_id, deleted_at, deleted_by
      )
      VALUES (connection_record.connection_id, connection_record.project_id, NOW(), NULL)
      ON CONFLICT (connection_id) DO UPDATE SET
        project_id = EXCLUDED.project_id,
        deleted_at = EXCLUDED.deleted_at,
        deleted_by = EXCLUDED.deleted_by;
      DELETE FROM public.connections WHERE id = connection_record.connection_id;
    END LOOP;

    DELETE FROM public.tasks WHERE id = task_record.task_id;
    v_deleted_count := v_deleted_count + 1;
  END LOOP;

  IF v_deleted_count > 0 THEN
    INSERT INTO public.cleanup_logs (type, details)
    VALUES ('deleted_tasks_cleanup', jsonb_build_object(
      'deleted_count', v_deleted_count,
      'attachment_job_count', v_attachment_job_count,
      'cleanup_time', NOW(),
      'mode', 'bounded_retire_attachment_jobs_then_delete'
    ));
  END IF;
  RETURN v_deleted_count;
END;
$$;

-- Query after the project lock using a fresh READ COMMITTED snapshot.
CREATE OR REPLACE FUNCTION nanoflow_internal.has_connection_retention_claim(
  p_project_id uuid, p_connection_id uuid
) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog
AS $claim$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.task_structure_lifecycle_claims c
    WHERE c.entity_type = 'connection' AND c.entity_id = p_connection_id
      AND c.project_id = p_project_id
  );
END;
$claim$;
REVOKE ALL ON FUNCTION nanoflow_internal.has_connection_retention_claim(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.cleanup_old_deleted_connections()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT integer := 5000;
  v_deleted_count integer := 0;
BEGIN
  WITH expired_connections AS MATERIALIZED (
    SELECT connections.id AS connection_id, connections.project_id
    FROM public.connections AS connections
    WHERE connections.deleted_at IS NOT NULL
      AND connections.deleted_at < now() - interval '30 days'
      AND NOT EXISTS (
        SELECT 1 FROM public.task_structure_lifecycle_claims c
        WHERE c.entity_type = 'connection' AND c.entity_id = connections.id
          AND c.project_id = connections.project_id
      )
    ORDER BY connections.deleted_at ASC, connections.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF connections SKIP LOCKED
  ),
  locked_connections AS MATERIALIZED (
    SELECT connection_id, project_id
    FROM expired_connections
    WHERE nanoflow_internal.try_task_structure_project_shared_lock(project_id)
  ),
  eligible_connections AS MATERIALIZED (
    SELECT connection_id, project_id
    FROM locked_connections
    WHERE NOT nanoflow_internal.has_connection_retention_claim(project_id, connection_id)
  ),
  connection_tombstone_rows AS (
    INSERT INTO public.connection_tombstones (
      connection_id, project_id, deleted_at, deleted_by
    )
    SELECT connections.connection_id, connections.project_id, now(), NULL
    FROM eligible_connections AS connections
    ON CONFLICT (connection_id)
    DO UPDATE SET
      project_id = EXCLUDED.project_id,
      deleted_at = EXCLUDED.deleted_at,
      deleted_by = EXCLUDED.deleted_by
    RETURNING connection_id
  ),
  deleted_connections AS (
    DELETE FROM public.connections AS connections
    USING connection_tombstone_rows AS tombstones
    WHERE connections.id = tombstones.connection_id
    RETURNING connections.id
  )
  SELECT count(*)::integer INTO v_deleted_count FROM deleted_connections;

  IF v_deleted_count > 0 THEN
    INSERT INTO public.cleanup_logs (type, details)
    VALUES (
      'deleted_connections_cleanup',
      jsonb_build_object(
        'deleted_count', v_deleted_count,
        'cleanup_time', now(),
        'mode', 'bounded_tombstone_then_delete'
      )
    );
  END IF;

  RETURN v_deleted_count;
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
