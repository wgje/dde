BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 20261212180000: let a trusted definer task upsert reach the existing-row
-- UPDATE path for a live claimed child.
--
-- batch_upsert_tasks writes with INSERT ... ON CONFLICT (id) DO UPDATE. For an
-- existing row PostgreSQL fires BEFORE INSERT before it resolves the conflict,
-- so the 20261211160000 claim fence rejected the insert half of an ordinary
-- text update with task_structure_restore_pending. This migration admits only
-- that exact candidate: trusted definer actor, same claim owner, non-root
-- claimed task, same project, and a locked live row with the same id. The
-- INSERT then conflicts and the UPDATE pass re-validates every structural
-- field, deletion, parent boundary and incident claimed connection. Genuine
-- inserts, resurrection of a deleted row and direct caller inserts stay fenced.
--
-- Rollback: forward-correct by reapplying the 20261211160000 guard body
-- (md5 2a6a8bc38106edf0cf6a8f1cfc64e105). Claims, receipts, ACLs and the
-- trigger binding are not changed by this migration.

DO $preflight$
DECLARE
  v_oid OID := to_regprocedure('public.guard_task_structure_lifecycle_write()');
  v_owner NAME;
  v_bypass BOOLEAN;
  v_super BOOLEAN;
  v_body_md5 TEXT;
BEGIN
  IF v_oid IS NULL THEN
    RAISE EXCEPTION '20261212180000 requires the task-structure lifecycle guard';
  END IF;
  SELECT r.rolname, r.rolbypassrls, r.rolsuper, md5(p.prosrc)
    INTO v_owner, v_bypass, v_super, v_body_md5
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
   WHERE p.oid = v_oid;
  IF v_owner IS NULL OR NOT (v_bypass OR v_super) THEN
    RAISE EXCEPTION '20261212180000 guard owner cannot bypass RLS: %', v_owner;
  END IF;
  IF v_body_md5 <> '2a6a8bc38106edf0cf6a8f1cfc64e105' THEN
    RAISE EXCEPTION '20261212180000 guard preimage drift'
      USING DETAIL = pg_catalog.format('body_md5=%s', v_body_md5);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.tasks'::REGCLASS
      AND tgname = 'zy_task_structure_lifecycle_write'
      AND tgenabled = 'O'
      AND tgfoid = v_oid
  ) THEN
    RAISE EXCEPTION '20261212180000 lifecycle trigger is missing, disabled or rebound';
  END IF;
END;
$preflight$;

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

    -- A trusted definer upsert can reach this row through INSERT ... ON CONFLICT
    -- for an existing live claimed child. PostgreSQL fires BEFORE INSERT before
    -- it resolves the conflict, so admit only that exact update-candidate shape;
    -- the UPDATE pass then re-validates every structural field and boundary.
    IF TG_OP = 'INSERT' AND v_trusted_actor
       AND auth.uid() = v_claim.owner_id
       AND NOT v_claim.is_root
       AND NEW.project_id = v_claim.project_id THEN
      PERFORM 1
      FROM public.tasks t
      WHERE t.id = NEW.id
        AND t.project_id = NEW.project_id
        AND t.deleted_at IS NULL
      FOR KEY SHARE;
      IF FOUND THEN
        RETURN NEW;
      END IF;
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

DO $postflight$
DECLARE
  v_oid OID := to_regprocedure('public.guard_task_structure_lifecycle_write()');
  v_owner NAME;
  v_bypass BOOLEAN;
  v_super BOOLEAN;
  v_body_md5 TEXT;
  v_secdef BOOLEAN;
  v_config TEXT[];
BEGIN
  IF v_oid IS NULL THEN
    RAISE EXCEPTION '20261212180000 guard disappeared during apply';
  END IF;
  SELECT r.rolname, r.rolbypassrls, r.rolsuper, md5(p.prosrc), p.prosecdef, p.proconfig
    INTO v_owner, v_bypass, v_super, v_body_md5, v_secdef, v_config
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
   WHERE p.oid = v_oid;
  IF v_owner IS NULL OR NOT (v_bypass OR v_super) THEN
    RAISE EXCEPTION '20261212180000 guard owner cannot bypass RLS: %', v_owner;
  END IF;
  IF v_body_md5 <> '4d53e224a4ff1bf6668d4cf292c30c00' THEN
    RAISE EXCEPTION '20261212180000 guard postimage drift'
      USING DETAIL = pg_catalog.format('body_md5=%s', v_body_md5);
  END IF;
  IF v_secdef IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION '20261212180000 guard must stay SECURITY INVOKER';
  END IF;
  IF v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']::TEXT[] THEN
    RAISE EXCEPTION '20261212180000 guard search_path drift';
  END IF;
  IF has_function_privilege('anon', v_oid, 'EXECUTE')
     OR has_function_privilege('authenticated', v_oid, 'EXECUTE')
     OR has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION '20261212180000 guard leaked executable privilege';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_trigger
      WHERE tgrelid = 'public.tasks'::REGCLASS
        AND tgname = 'zy_task_structure_lifecycle_write'
        AND tgenabled = 'O'
        AND tgfoid = v_oid) <> 1 THEN
    RAISE EXCEPTION '20261212180000 lifecycle trigger changed during apply';
  END IF;
END;
$postflight$;

NOTIFY pgrst, 'reload schema';

COMMIT;
