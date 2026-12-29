-- Synthetic local database only. Rollback-only regression for projection tombstone parity.
-- Run after fresh init plus the current command-projection convergence migration.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';

CREATE FUNCTION pg_temp.projection_tombstone_assert(ok BOOLEAN, label TEXT)
RETURNS VOID LANGUAGE plpgsql AS $assert$
BEGIN
  IF ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'PROJECTION_TOMBSTONE_ASSERT: %', label;
  END IF;
END;
$assert$;

CREATE FUNCTION pg_temp.projection_command(
  p_owner UUID,
  p_operation UUID,
  p_entity UUID,
  p_command TEXT,
  p_physical_ms BIGINT,
  p_patch JSONB,
  p_field_versions JSONB DEFAULT '{}'::jsonb,
  p_entity_type TEXT DEFAULT 'project',
  p_device TEXT DEFAULT 'sql-synthetic-device'
)
RETURNS VOID LANGUAGE sql AS $command$
  INSERT INTO public.sync_command_log (
    operation_id, user_id, installation_id, device_id, entity_type, entity_id, command,
    logical_clock_physical_ms, logical_clock_logical, dependency_operation_ids, intent,
    normalized_result_patch, field_versions, envelope, status
  ) VALUES (
    p_operation, p_owner, 'sql-synthetic-installation', p_device,
    p_entity_type, p_entity, p_command, p_physical_ms, 0, '[]'::jsonb, '{}'::jsonb,
    p_patch, p_field_versions,
    jsonb_build_object(
      'schemaVersion', 1,
      'operationId', p_operation,
      'ownerUserId', p_owner,
      'installationId', 'sql-synthetic-installation',
      'deviceId', p_device,
      'logicalClock', jsonb_build_object('physicalMs', p_physical_ms, 'logical', 0),
      'entityType', p_entity_type,
      'entityId', p_entity,
      'command', p_command,
      'intent', '{}'::jsonb,
      'normalizedResultPatch', p_patch,
      'dependencyOperationIds', '[]'::jsonb,
      'fieldVersions', p_field_versions
    ),
    'accepted-shadow'
  );
$command$;

DO $regression$
DECLARE
  v_owner UUID := 'a1111111-1111-4111-8111-111111111111';
  v_entity UUID := 'a2222222-2222-4222-8222-222222222222';
  v_projection public.sync_command_projection%ROWTYPE;
BEGIN
  UPDATE public.sync_protocol_state
    SET capabilities = '["field-lww-v1"]'::jsonb
    WHERE scope = 'global';

  -- Seed a field and a tombstone at version 200.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000001', v_entity, 'project.create', 100,
    jsonb_build_object('label', 'before'));

  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.fields->>'label' = 'before'
      AND v_projection.field_versions->'label'->>'physicalMs' = '100'
      AND v_projection.tombstone IS NULL,
    'create applies a field and leaves no tombstone'
  );

  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000002', v_entity, 'project.delete', 200,
    '{}'::jsonb);

  -- A newer ordinary edit must not cross the tombstone.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000003', v_entity, 'project.update', 300,
    jsonb_build_object('label', 'after-delete'));

  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.fields->>'label' = 'before'
      AND v_projection.field_versions->'label'->>'physicalMs' = '100'
      AND v_projection.tombstone->>'operationId' = 'b0000000-0000-4000-8000-000000000002'
      AND v_projection.tombstone->>'physicalMs' = '200',
    'newer ordinary edit is fenced by the tombstone'
  );

  -- An older delete must not regress the tombstone.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000004', v_entity, 'project.delete', 150,
    '{}'::jsonb);
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone->>'operationId' = 'b0000000-0000-4000-8000-000000000002',
    'older delete cannot regress the tombstone'
  );

  -- A strictly newer delete advances the tombstone.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000005', v_entity, 'project.delete', 400,
    '{}'::jsonb);
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone->>'operationId' = 'b0000000-0000-4000-8000-000000000005'
      AND v_projection.tombstone->>'physicalMs' = '400',
    'newer delete advances the tombstone'
  );

  -- An older restore cannot clear the tombstone.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000006', v_entity, 'project.restore', 350,
    jsonb_build_object('label', 'old-restore'));
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone->>'operationId' = 'b0000000-0000-4000-8000-000000000005'
      AND v_projection.fields->>'label' = 'before',
    'older restore cannot clear or patch the entity'
  );

  -- A strictly newer restore applies its patch and clears the tombstone.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000007', v_entity, 'project.restore', 500,
    jsonb_build_object('label', 'restored'));
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone IS NULL
      AND v_projection.fields->>'label' = 'restored'
      AND v_projection.field_versions->'label'->>'physicalMs' = '500',
    'newer restore applies its field patch and clears the tombstone'
  );

  -- A delayed older delete cannot recreate the tombstone after a restore.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-0000000000ab', v_entity, 'project.delete', 450,
    '{}'::jsonb);
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone IS NULL
      AND v_projection.restore_version->>'operationId' = 'b0000000-0000-4000-8000-000000000007'
      AND v_projection.fields->>'label' = 'restored',
    'delete older than the restore cannot recreate the tombstone'
  );

  -- After restore, ordinary edits work again.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000008', v_entity, 'project.update', 600,
    jsonb_build_object('label', 'later'));
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone IS NULL
      AND v_projection.fields->>'label' = 'later'
      AND v_projection.field_versions->'label'->>'physicalMs' = '600',
    'ordinary edit applies after restore'
  );

  -- A later delete fences the entity again.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000009', v_entity, 'project.delete', 800,
    '{}'::jsonb);
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000010', v_entity, 'project.update', 900,
    jsonb_build_object('label', 'blocked-after-delete'));
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone->>'operationId' = 'b0000000-0000-4000-8000-000000000009'
      AND v_projection.fields->>'label' = 'later'
      AND v_projection.field_versions->'label'->>'physicalMs' = '600',
    'ordinary edit is blocked after the later delete'
  );

  -- Restore clears the fence, but its field patch still follows field LWW.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000011', v_entity, 'project.restore', 1000,
    jsonb_build_object('label', 'stale-field'),
    jsonb_build_object('label', jsonb_build_object(
      'physicalMs', 550, 'logical', 0,
      'deviceId', 'sql-synthetic-device',
      'operationId', 'b0000000-0000-4000-8000-0000000000aa'
    )));
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone IS NULL
      AND v_projection.fields->>'label' = 'later'
      AND v_projection.field_versions->'label'->>'physicalMs' = '600',
    'restore clears the tombstone but an older field version does not overwrite'
  );

  -- A newer field version applies normally after the restore.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000012', v_entity, 'project.update', 1100,
    jsonb_build_object('label', 'final'));
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone IS NULL
      AND v_projection.fields->>'label' = 'final'
      AND v_projection.field_versions->'label'->>'physicalMs' = '1100',
    'newer field version applies after restore'
  );

  -- Final restore round-trip.
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000013', v_entity, 'project.delete', 1200,
    '{}'::jsonb);
  PERFORM pg_temp.projection_command(v_owner,
    'b0000000-0000-4000-8000-000000000014', v_entity, 'project.restore', 1300,
    jsonb_build_object('label', 'final-restored'));
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'project' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone IS NULL
      AND v_projection.fields->>'label' = 'final-restored'
      AND v_projection.field_versions->'label'->>'physicalMs' = '1300',
    'newer restore after delete applies its patch'
  );
END;
$regression$;

-- All six receipt orders for an edit made between delete and restore.
DO $arrival_orders$
DECLARE
  v_owner UUID := 'ca000000-0000-4000-8000-000000000001';
  v_entity UUID;
  v_order INTEGER[];
  v_index INTEGER := 0;
  v_step INTEGER;
  v_command TEXT;
  v_patch JSONB;
  v_projection public.sync_command_projection%ROWTYPE;
BEGIN
  FOREACH v_order SLICE 1 IN ARRAY ARRAY[
    ARRAY[200,250,300], ARRAY[200,300,250], ARRAY[250,200,300],
    ARRAY[250,300,200], ARRAY[300,200,250], ARRAY[300,250,200]
  ] LOOP
    v_index := v_index + 1;
    v_entity := ('cb000000-0000-4000-8000-' || lpad(v_index::text, 12, '0'))::uuid;
    FOREACH v_step IN ARRAY ARRAY[100] || v_order LOOP
      v_command := CASE v_step
        WHEN 100 THEN 'task.create'
        WHEN 200 THEN 'task.delete'
        WHEN 250 THEN 'task.update'
        WHEN 300 THEN 'task.restore'
      END;
      v_patch := CASE v_step
        WHEN 100 THEN jsonb_build_object('content', 'before deletion')
        WHEN 250 THEN jsonb_build_object('content', 'offline edit')
        ELSE '{}'::jsonb
      END;
      PERFORM pg_temp.projection_command(v_owner,
        ('cc000000-0000-4000-8000-' || lpad((v_index * 1000 + v_step)::text, 12, '0'))::uuid,
        v_entity, v_command, v_step, v_patch, '{}'::jsonb, 'task',
        CASE WHEN v_step = 250 THEN 'device-b' ELSE 'device-a' END);
    END LOOP;
    SELECT * INTO v_projection FROM public.sync_command_projection
      WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_entity;
    PERFORM pg_temp.projection_tombstone_assert(
      v_projection.tombstone IS NULL
        AND v_projection.fields->>'content' = 'before deletion'
        AND v_projection.field_versions->'content'->>'physicalMs' = '100'
        AND v_projection.restore_version->>'physicalMs' = '300',
      format('task lifecycle preserves pre-delete content, arrival order %s', v_order)
    );
  END LOOP;
END;
$arrival_orders$;

-- Projection-only reconstruction must preserve facts without command-log provenance.
DO $external_projection_facts$
DECLARE
  v_owner UUID := 'ca000000-0000-4000-8000-000000000002';
  v_entity UUID := 'cb000000-0000-4000-8000-000000000099';
  v_projection public.sync_command_projection%ROWTYPE;
BEGIN
  PERFORM pg_temp.projection_command(v_owner,
    'cc000000-0000-4000-8000-000000000091', v_entity, 'task.create', 100,
    '{"title":"Original"}', '{}'::jsonb, 'task');
  -- The dedicated restore path records a version that has no command-log row.
  UPDATE public.sync_command_projection
  SET fields = fields || '{"content":"legacy content"}',
      restore_version = '{"physicalMs":300,"logical":0,"deviceId":"task-structure-restore","operationId":"cc000000-0000-4000-8000-000000000099"}'
  WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_entity;
  PERFORM pg_temp.projection_command(v_owner,
    'cc000000-0000-4000-8000-000000000092', v_entity, 'task.delete', 200,
    '{}'::jsonb, '{}'::jsonb, 'task');
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_owner AND entity_type = 'task' AND entity_id = v_entity;
  PERFORM pg_temp.projection_tombstone_assert(
    v_projection.tombstone IS NULL
      AND v_projection.fields->>'content' = 'legacy content'
      AND v_projection.restore_version->>'operationId' = 'cc000000-0000-4000-8000-000000000099',
    'projection-only replay retains an unlogged field and dedicated restore version'
  );
END;
$external_projection_facts$;

-- Both owners have the same entity ID. Only the signed-in owner's restore can cross the read boundary.
INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, restore_version) VALUES
  ('da000000-0000-4000-8000-000000000001', 'task', 'db000000-0000-4000-8000-000000000001',
    '{"physicalMs":500,"logical":1,"deviceId":"owner-a-device","operationId":"dc000000-0000-4000-8000-000000000001"}'),
  ('da000000-0000-4000-8000-000000000002', 'task', 'db000000-0000-4000-8000-000000000001',
    '{"physicalMs":900,"logical":2,"deviceId":"owner-b-device","operationId":"dc000000-0000-4000-8000-000000000002"}');
SELECT pg_temp.projection_tombstone_assert(
  NOT has_function_privilege('anon', 'public.sync_pull_offline_projections_v2()', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.sync_pull_offline_projections_v2()', 'EXECUTE'),
  'readback privilege is limited to authenticated callers'
);
SELECT set_config('request.jwt.claim.sub', 'da000000-0000-4000-8000-000000000001', true);
SET LOCAL ROLE authenticated;
SELECT pg_temp.projection_tombstone_assert(
  (SELECT count(*) = 1 AND bool_and(user_id = auth.uid() AND tombstone IS NULL
    AND restore_version->>'operationId' = 'dc000000-0000-4000-8000-000000000001')
    FROM public.sync_pull_offline_projections_v2()),
  'readback preserves the owner-bound restore clock without exposing the other owner'
);
SELECT pg_temp.projection_tombstone_assert(
  (SELECT count(*) = 1 AND bool_and(entity_id = 'db000000-0000-4000-8000-000000000001')
    FROM public.sync_pull_offline_projections()),
  'existing owner-scoped projection RPC remains available'
);
RESET ROLE;

ROLLBACK;
