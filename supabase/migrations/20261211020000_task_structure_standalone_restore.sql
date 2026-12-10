BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Task-only recovery is a terminal, owner-bound recovery mode for a keep-children
-- deletion whose original structure can no longer be restored. It restores only
-- the deleted root as unassigned and never moves children or changes content or
-- connections. The receipt is the audit source of truth for that decision.

DO $preflight$
BEGIN
  IF pg_catalog.to_regclass('public.task_structure_operation_manifests') IS NULL
     OR pg_catalog.to_regclass('public.task_structure_operation_members') IS NULL
     OR pg_catalog.to_regclass('public.tasks') IS NULL
     OR pg_catalog.to_regclass('public.connections') IS NULL
     OR pg_catalog.to_regclass('public.task_tombstones') IS NULL THEN
    RAISE EXCEPTION 'task-only restore requires the task structure manifest foundation';
  END IF;
  IF pg_catalog.to_regprocedure('public.task_structure_manifest_digest(uuid, uuid, uuid, text, jsonb)') IS NULL THEN
    RAISE EXCEPTION 'task-only restore requires reviewed manifest digest function';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.tasks'::regclass
      AND a.attname = 'structure_revision'
      AND NOT a.attisdropped
      AND a.atttypid = 'bigint'::regtype
  ) THEN
    RAISE EXCEPTION 'task-only restore requires tasks.structure_revision';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_constraint c
      WHERE c.contype = 'f' AND c.convalidated AND NOT c.condeferrable
        AND c.confrelid = 'public.tasks'::regclass
        AND ((c.conrelid = 'public.tasks'::regclass AND c.conname = 'tasks_parent_project_fkey')
          OR (c.conrelid = 'public.connections'::regclass AND c.conname IN (
            'connections_source_project_fkey', 'connections_target_project_fkey')))) <> 3 THEN
    RAISE EXCEPTION 'task-only restore requires verified parent and connection endpoint foreign keys';
  END IF;
END
$preflight$;

CREATE TABLE IF NOT EXISTS public.task_structure_task_only_restore_receipts (
  operation_id UUID PRIMARY KEY
    REFERENCES public.task_structure_operation_manifests(operation_id) ON DELETE CASCADE,
  owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  deleted_task_id UUID NOT NULL,
  expected_deleted_at TIMESTAMPTZ NOT NULL,
  restore_operation_id UUID NOT NULL UNIQUE,
  request_digest TEXT NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  manifest_digest TEXT NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  restored_revision BIGINT NOT NULL CHECK (restored_revision >= 0),
  restored_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_task_structure_task_only_restores_owner_project
  ON public.task_structure_task_only_restore_receipts (owner_id, project_id, restored_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_structure_task_only_restores_project
  ON public.task_structure_task_only_restore_receipts (project_id);

ALTER TABLE public.task_structure_task_only_restore_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_structure_task_only_restore_receipts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS task_structure_task_only_restores_owner_access
  ON public.task_structure_task_only_restore_receipts;
CREATE POLICY task_structure_task_only_restores_owner_access
  ON public.task_structure_task_only_restore_receipts FOR ALL TO authenticated
  USING (owner_id = auth.uid())
  WITH CHECK (owner_id = auth.uid());
REVOKE ALL ON TABLE public.task_structure_task_only_restore_receipts
  FROM PUBLIC, anon, authenticated, service_role;

-- A task-only recovery permanently consumes the structural inverse. Even if a
-- later writer tries to call the older full-manifest restore, the terminal
-- receipt prevents the manifest from claiming a full structural restore.
CREATE OR REPLACE FUNCTION public.guard_task_structure_task_only_terminal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
BEGIN
  IF NEW.status = 'restored' AND EXISTS (
    SELECT 1 FROM public.task_structure_task_only_restore_receipts r
    WHERE r.operation_id = NEW.operation_id
  ) THEN
    RAISE EXCEPTION 'task-only restore is terminal'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS zz_task_structure_task_only_terminal_guard
  ON public.task_structure_operation_manifests;
CREATE TRIGGER zz_task_structure_task_only_terminal_guard
  BEFORE UPDATE OF status ON public.task_structure_operation_manifests
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_task_structure_task_only_terminal();
REVOKE ALL ON FUNCTION public.guard_task_structure_task_only_terminal()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_restore_task_only_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_project_id UUID := NULLIF(payload->>'project_id', '')::UUID;
  v_deleted_task_id UUID := NULLIF(payload->>'deleted_task_id', '')::UUID;
  v_expected_deleted_at TIMESTAMPTZ;
  v_expected_deleted_ms BIGINT;
  v_declared_digest TEXT := NULLIF(payload->>'manifest_digest', '');
  v_restore_operation_id UUID := NULLIF(payload->>'restore_operation_id', '')::UUID;
  v_manifest public.task_structure_operation_manifests%ROWTYPE;
  v_receipt public.task_structure_task_only_restore_receipts%ROWTYPE;
  v_member public.task_structure_operation_members%ROWTYPE;
  v_root public.tasks%ROWTYPE;
  v_member_count INTEGER;
  v_deleted_member_count INTEGER;
  v_restored_revision BIGINT;
  v_restore_digest TEXT;
  v_changed INTEGER;
BEGIN
  IF v_owner IS NULL OR v_operation_id IS NULL OR v_project_id IS NULL
     OR v_deleted_task_id IS NULL OR v_restore_operation_id IS NULL
     OR NULLIF(payload->>'expected_deleted_at', '') IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  BEGIN
    v_expected_deleted_at := (payload->>'expected_deleted_at')::TIMESTAMPTZ;
    v_expected_deleted_ms := floor(extract(epoch FROM v_expected_deleted_at) * 1000)::BIGINT;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid_expected_deleted_at');
  END;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_operation_id::TEXT, 0));

  SELECT * INTO v_manifest
  FROM public.task_structure_operation_manifests m
  WHERE m.operation_id = v_operation_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_not_found');
  END IF;
  IF v_manifest.owner_id <> v_owner OR v_manifest.kind <> 'keep-children' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_not_owned');
  END IF;
  IF v_manifest.project_id <> v_project_id THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_project_mismatch');
  END IF;

  PERFORM 1 FROM public.projects p
  WHERE p.id = v_project_id AND p.owner_id = v_owner AND p.deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'project_not_owned_or_deleted');
  END IF;

  IF payload ? 'manifest_digest' AND v_declared_digest IS DISTINCT FROM v_manifest.manifest_digest THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_digest_mismatch');
  END IF;

  v_restore_digest := public.task_structure_manifest_digest(
    v_owner, v_project_id, v_restore_operation_id, 'task-only-restore',
    jsonb_build_object(
      'source_operation_id', v_operation_id,
      'deleted_task_id', v_deleted_task_id,
      'expected_deleted_at_ms', v_expected_deleted_ms,
      'manifest_digest', v_manifest.manifest_digest
    )
  );

  SELECT * INTO v_receipt
  FROM public.task_structure_task_only_restore_receipts r
  WHERE r.operation_id = v_operation_id
  FOR UPDATE;
  IF FOUND THEN
    IF v_receipt.owner_id <> v_owner OR v_receipt.project_id <> v_project_id
       OR v_receipt.deleted_task_id <> v_deleted_task_id
       OR v_receipt.manifest_digest <> v_manifest.manifest_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'receipt_identity_mismatch');
    END IF;
    IF v_receipt.restore_operation_id = v_restore_operation_id THEN
      IF v_receipt.request_digest = v_restore_digest
         AND floor(extract(epoch FROM v_receipt.expected_deleted_at) * 1000)::BIGINT = v_expected_deleted_ms THEN
        RETURN jsonb_build_object(
          'status', 'idempotent-replay',
          'operation_id', v_operation_id,
          'restore_operation_id', v_restore_operation_id,
          'project_id', v_project_id,
          'deleted_task_id', v_deleted_task_id,
          'expected_deleted_at', v_expected_deleted_at,
          'manifest_digest', v_manifest.manifest_digest,
          'request_digest', v_receipt.request_digest,
          'restored_revision', v_receipt.restored_revision::TEXT,
          'restored_count', 1,
          'connection_count', 0,
          'restored_connection_count', 0
        );
      END IF;
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'restore_request_mismatch');
    END IF;
    RETURN jsonb_build_object(
      'status', 'rejected', 'reason', 'task_only_already_restored',
      'operation_id', v_operation_id,
      'restore_operation_id', v_receipt.restore_operation_id,
      'project_id', v_receipt.project_id,
      'deleted_task_id', v_receipt.deleted_task_id,
      'expected_deleted_at', v_receipt.expected_deleted_at,
      'manifest_digest', v_receipt.manifest_digest
    );
  END IF;

  IF v_manifest.status = 'restored' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_already_restored');
  END IF;
  IF v_manifest.status <> 'applied' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_not_applied');
  END IF;

  SELECT count(*) INTO v_member_count
  FROM public.task_structure_operation_members m
  WHERE m.operation_id = v_operation_id;
  IF v_member_count <> v_manifest.member_count OR v_member_count < 1 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'member_count_mismatch');
  END IF;

  SELECT count(*) INTO v_deleted_member_count
  FROM public.task_structure_operation_members m
  WHERE m.operation_id = v_operation_id
    AND m.pre_deleted_at IS NULL
    AND m.post_deleted_at IS NOT NULL;
  IF v_deleted_member_count <> 1 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'deleted_parent_identity_mismatch');
  END IF;

  SELECT * INTO v_member
  FROM public.task_structure_operation_members m
  WHERE m.operation_id = v_operation_id
    AND m.task_id = v_deleted_task_id
    AND m.pre_deleted_at IS NULL
    AND m.post_deleted_at IS NOT NULL;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'deleted_task_identity_mismatch');
  END IF;
  IF floor(extract(epoch FROM v_member.post_deleted_at) * 1000)::BIGINT IS DISTINCT FROM v_expected_deleted_ms THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'deletion_time_mismatch');
  END IF;
  IF v_member.post_parent_id IS DISTINCT FROM v_member.pre_parent_id
     OR v_member.post_stage IS NOT NULL
     OR v_member.post_order IS DISTINCT FROM v_member.pre_order
     OR v_member.post_rank IS DISTINCT FROM v_member.pre_rank
     OR v_member.post_x IS DISTINCT FROM v_member.pre_x
     OR v_member.post_y IS DISTINCT FROM v_member.pre_y
     OR v_member.post_short_id IS DISTINCT FROM v_member.pre_short_id
     OR v_member.post_parking_meta IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'malformed_manifest_root_postimage');
  END IF;

  -- The root's UPDATE lock fences INSERT and retarget operations through its
  -- immediate parent/endpoint foreign keys. Lock existing direct children and
  -- incident links as well, including deleted rows that a writer could revive
  -- without changing the foreign key. No other project rows are needed.
  SELECT * INTO v_root
  FROM public.tasks t
  WHERE t.id = v_deleted_task_id AND t.project_id = v_project_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'member_missing');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.task_tombstones tt
    WHERE tt.task_id = v_deleted_task_id AND tt.project_id = v_project_id
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'task_tombstoned');
  END IF;
  IF v_root.deleted_at IS NULL THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'root_not_deleted');
  END IF;
  IF v_root.deleted_at IS DISTINCT FROM v_member.post_deleted_at
     OR v_root.structure_revision IS DISTINCT FROM v_member.post_structure_revision
     OR v_root.parent_id IS DISTINCT FROM v_member.post_parent_id
     OR v_root.stage IS DISTINCT FROM v_member.post_stage
     OR v_root."order" IS DISTINCT FROM v_member.post_order
     OR v_root.rank IS DISTINCT FROM v_member.post_rank
     OR v_root.x IS DISTINCT FROM v_member.post_x
     OR v_root.y IS DISTINCT FROM v_member.post_y
     OR v_root.short_id IS DISTINCT FROM v_member.post_short_id
     OR v_root.parking_meta IS DISTINCT FROM v_member.post_parking_meta THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'root_postimage_mismatch');
  END IF;

  PERFORM 1 FROM public.tasks t
  WHERE t.project_id = v_project_id AND t.parent_id = v_deleted_task_id
  ORDER BY t.id FOR UPDATE;
  PERFORM 1 FROM public.connections c
  WHERE c.project_id = v_project_id AND (c.source_id = v_deleted_task_id OR c.target_id = v_deleted_task_id)
  ORDER BY c.id FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM public.tasks t
    WHERE t.project_id = v_project_id
      AND t.parent_id = v_deleted_task_id
      AND t.deleted_at IS NULL
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'live_child_exists');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.connections c
    WHERE c.project_id = v_project_id
      AND c.deleted_at IS NULL
      AND (c.source_id = v_deleted_task_id OR c.target_id = v_deleted_task_id)
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'active_connection_exists');
  END IF;

  UPDATE public.tasks t
  SET parent_id = NULL,
      stage = NULL,
      parking_meta = NULL,
      deleted_at = NULL,
      updated_at = now()
  WHERE t.id = v_deleted_task_id
    AND t.project_id = v_project_id
    AND t.deleted_at = v_expected_deleted_at
    AND t.structure_revision = v_member.post_structure_revision
  RETURNING t.structure_revision INTO v_restored_revision;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed <> 1 OR v_restored_revision IS DISTINCT FROM v_member.post_structure_revision + 1 THEN
    RAISE EXCEPTION 'task-only restore postcondition mismatch' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.task_structure_task_only_restore_receipts (
    operation_id, owner_id, project_id, deleted_task_id, expected_deleted_at,
    restore_operation_id, request_digest, manifest_digest, restored_revision
  ) VALUES (
    v_operation_id, v_owner, v_project_id, v_deleted_task_id, v_expected_deleted_at,
    v_restore_operation_id, v_restore_digest, v_manifest.manifest_digest, v_restored_revision
  );

  RETURN jsonb_build_object(
    'status', 'applied',
    'operation_id', v_operation_id,
    'restore_operation_id', v_restore_operation_id,
    'project_id', v_project_id,
    'deleted_task_id', v_deleted_task_id,
    'expected_deleted_at', v_expected_deleted_at,
    'manifest_digest', v_manifest.manifest_digest,
    'request_digest', v_restore_digest,
    'restored_revision', v_restored_revision::TEXT,
    'restored_count', 1,
    'connection_count', 0,
    'restored_connection_count', 0
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_restore_task_only_v1(JSONB)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_restore_task_only_v1(JSONB)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.sync_get_task_structure_task_only_restore_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_restore_operation_id UUID := NULLIF(payload->>'restore_operation_id', '')::UUID;
  v_receipt public.task_structure_task_only_restore_receipts%ROWTYPE;
BEGIN
  IF v_owner IS NULL OR (v_operation_id IS NULL AND v_restore_operation_id IS NULL)
     OR (v_operation_id IS NOT NULL AND v_restore_operation_id IS NOT NULL) THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing_or_ambiguous_identity');
  END IF;

  IF v_operation_id IS NOT NULL THEN
    SELECT * INTO v_receipt
    FROM public.task_structure_task_only_restore_receipts r
    WHERE r.owner_id = v_owner AND r.operation_id = v_operation_id;
  ELSE
    SELECT * INTO v_receipt
    FROM public.task_structure_task_only_restore_receipts r
    WHERE r.owner_id = v_owner AND r.restore_operation_id = v_restore_operation_id;
  END IF;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'receipt_not_found');
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'mode', 'task-only',
    'operation_id', v_receipt.operation_id,
    'restore_operation_id', v_receipt.restore_operation_id,
    'project_id', v_receipt.project_id,
    'deleted_task_id', v_receipt.deleted_task_id,
    'expected_deleted_at', v_receipt.expected_deleted_at,
    'manifest_digest', v_receipt.manifest_digest,
    'request_digest', v_receipt.request_digest,
    'restored_revision', v_receipt.restored_revision::TEXT,
    'restored_at', v_receipt.restored_at
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_get_task_structure_task_only_restore_v1(JSONB)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_get_task_structure_task_only_restore_v1(JSONB)
  TO authenticated;

COMMENT ON TABLE public.task_structure_task_only_restore_receipts IS
  'Terminal audit receipt for restoring only a keep-children deleted root into the unassigned lane; the original full structure is no longer restorable.';
COMMENT ON FUNCTION public.sync_restore_task_only_v1(JSONB) IS
  'Owner-bound task-only recovery for a keep-children deletion. It restores the deleted root as unassigned and never moves children, changes content, or restores connections.';
COMMENT ON FUNCTION public.sync_get_task_structure_task_only_restore_v1(JSONB) IS
  'Owner-scoped readback of the terminal task-only restoration receipt.';

NOTIFY pgrst, 'reload schema';
COMMIT;
