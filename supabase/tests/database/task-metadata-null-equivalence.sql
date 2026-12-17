-- Synthetic-only regression for sync_task_changed_fields metadata null equivalence.
-- Run with psql -X -v ON_ERROR_STOP=1; transaction always rolls back.
-- RED on the old helper: remote JSONB null vs payload JSON null is reported as changed.
-- GREEN on the fixed helper: SQL NULL and JSONB null compare equal without weakening
-- missing-key handling or the helper's existing snake_case-first alias precedence.
BEGIN;
SET LOCAL statement_timeout = '15s';

CREATE FUNCTION pg_temp.assert_task_metadata_case(
  p_task uuid,
  p_column text,
  p_label text,
  p_remote jsonb,
  p_payload jsonb,
  p_expected jsonb
) RETURNS void
LANGUAGE plpgsql
AS $assert$
DECLARE
  v_actual jsonb;
BEGIN
  EXECUTE format('UPDATE public.tasks SET %I = $1 WHERE id = $2', p_column)
    USING p_remote, p_task;
  v_actual := public.sync_task_changed_fields(p_task, p_payload);
  IF v_actual IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION
      'TASK_METADATA_NULL_EQUIVALENCE_FAIL column=% case=% expected=% actual=%',
      p_column, p_label, p_expected, v_actual;
  END IF;
END;
$assert$;

DO $task_metadata_null_equivalence$
DECLARE
  v_owner uuid := '9f000000-0000-4000-8000-000000000001';
  v_project uuid := '9f000000-0000-4000-8000-000000000002';
  v_task uuid := '9f000000-0000-4000-8000-000000000003';
  v_column text;
  v_alias text;
  v_meta jsonb;
  v_meta_changed jsonb;
  v_missing jsonb;
  v_snake_null jsonb;
  v_camel_null jsonb;
  v_snake_string_null jsonb;
  v_snake_equal jsonb;
  v_camel_equal jsonb;
  v_snake_changed jsonb;
  v_camel_changed jsonb;
  v_both_aliases jsonb;
  v_snake_equal_camel_changed jsonb;
  v_expected_empty jsonb := '[]'::jsonb;
  v_expected_changed jsonb;
  v_assertions integer := 0;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner);
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  INSERT INTO public.projects(id, owner_id, title)
    VALUES (v_project, v_owner, 'task metadata null equivalence synthetic project');
  INSERT INTO public.tasks(id, project_id, title, content, parking_meta, attention_meta)
    VALUES (v_task, v_project, 'task metadata null equivalence synthetic task', '',
      'null'::jsonb, 'null'::jsonb);

  v_meta := jsonb_build_object('state', 'parked', 'version', 1);
  v_meta_changed := jsonb_build_object('state', 'parked', 'version', 2);

  FOREACH v_column IN ARRAY ARRAY['parking_meta', 'attention_meta'] LOOP
    v_alias := CASE v_column
      WHEN 'parking_meta' THEN 'parkingMeta'
      ELSE 'attentionMeta'
    END;
    v_expected_changed := jsonb_build_array(v_column);
    v_missing := jsonb_build_object('id', v_task);
    v_snake_null := jsonb_build_object(v_column, 'null'::jsonb);
    v_camel_null := jsonb_build_object(v_alias, 'null'::jsonb);
    v_snake_string_null := jsonb_build_object(v_column, '"null"'::jsonb);
    v_snake_equal := jsonb_build_object(v_column, v_meta);
    v_camel_equal := jsonb_build_object(v_alias, v_meta);
    v_snake_changed := jsonb_build_object(v_column, v_meta_changed);
    v_camel_changed := jsonb_build_object(v_alias, v_meta_changed);
    v_both_aliases := jsonb_build_object(v_column, 'null'::jsonb, v_alias, v_meta);
    v_snake_equal_camel_changed := jsonb_build_object(
      v_column, v_meta, v_alias, v_meta_changed);

    -- SQL NULL remote and missing payload keys: key-presence guard prevents a report.
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'sql-null/missing', NULL::jsonb, v_missing, v_expected_empty);
    v_assertions := v_assertions + 1;

    -- SQL NULL remote vs JSON null payload: already equal before the fix.
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'sql-null/json-null/snake', NULL::jsonb, v_snake_null, v_expected_empty);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'sql-null/json-null/camel', NULL::jsonb, v_camel_null, v_expected_empty);
    v_assertions := v_assertions + 2;

    -- Missing keys stay unreported even when remote contains a non-null object.
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'object/missing', v_meta, v_missing, v_expected_empty);
    v_assertions := v_assertions + 1;

    -- JSONB null remote vs JSON null payload is the reported bug: old helper reports a change.
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'json-null/json-null/snake', 'null'::jsonb, v_snake_null, v_expected_empty);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'json-null/json-null/camel', 'null'::jsonb, v_camel_null, v_expected_empty);
    v_assertions := v_assertions + 2;

    -- Missing keys stay unreported when remote is JSONB null.
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'json-null/missing', 'null'::jsonb, v_missing, v_expected_empty);
    v_assertions := v_assertions + 1;

    -- Non-null additions and changes remain distinct from either null form.
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'json-null/object/snake', 'null'::jsonb, v_snake_equal, v_expected_changed);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'json-null/object/camel', 'null'::jsonb, v_camel_equal, v_expected_changed);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'object/null/snake', v_meta, v_snake_null, v_expected_changed);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'object/null/camel', v_meta, v_camel_null, v_expected_changed);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'object/change/snake', v_meta, v_snake_changed, v_expected_changed);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'object/change/camel', v_meta, v_camel_changed, v_expected_changed);
    v_assertions := v_assertions + 6;

    -- Equal non-null values compare equal for both aliases.
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'object/equal/snake', v_meta, v_snake_equal, v_expected_empty);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'object/equal/camel', v_meta, v_camel_equal, v_expected_empty);
    v_assertions := v_assertions + 2;

    -- The JSON string "null" is not SQL NULL and must remain a real change.
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'json-null/string-null', 'null'::jsonb, v_snake_string_null, v_expected_changed);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'string-null/json-null', '"null"'::jsonb, v_snake_null, v_expected_changed);
    v_assertions := v_assertions + 2;

    -- Existing helper alias precedence is snake_case first: snake null wins over camel object.
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'json-null/both-aliases/snake-null', 'null'::jsonb, v_both_aliases,
      v_expected_empty);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'object/both-aliases/snake-null', v_meta, v_both_aliases,
      v_expected_changed);
    PERFORM pg_temp.assert_task_metadata_case(
      v_task, v_column, 'object/snake-equal-camel-changed', v_meta,
      v_snake_equal_camel_changed, v_expected_empty);
    v_assertions := v_assertions + 3;
  END LOOP;

  RAISE NOTICE 'task metadata null equivalence GREEN: % assertions across parking_meta and attention_meta', v_assertions;
END;
$task_metadata_null_equivalence$;

-- Public RPC regression: null-equivalence changes only changed_fields diagnostics.
-- A stale repeat remains remote-newer; a fresh timestamp still executes an applied write.
DO $task_metadata_public_rpc$
DECLARE
  v_owner uuid := '9f100000-0000-4000-8000-000000000001';
  v_project uuid := '9f100000-0000-4000-8000-000000000002';
  v_task uuid := '9f100000-0000-4000-8000-000000000003';
  v_tombstone uuid := '9f100000-0000-4000-8000-000000000004';
  v_protocol integer;
  v_epoch bigint;
  v_env jsonb;
  v_task_payload jsonb;
  v_payload jsonb;
  v_first_result jsonb;
  v_stale_result jsonb;
  v_stale_changed_result jsonb;
  v_fresh_result jsonb;
  v_before_stale jsonb;
  v_after_stale jsonb;
  v_before_diff jsonb;
  v_after_diff jsonb;
  v_initial_updated timestamptz;
  v_remote_after_first timestamptz;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_owner);
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  INSERT INTO public.projects(id, owner_id, title)
    VALUES (v_project, v_owner, 'task metadata public rpc synthetic project');

  -- Seed past state, then let the first public write advance the remote timestamp.
  INSERT INTO public.tasks(id, project_id, title, content, updated_at, parking_meta, attention_meta)
    VALUES (v_task, v_project, 'stable metadata title', 'stable metadata content',
      now() - interval '1 hour', 'null'::jsonb, 'null'::jsonb)
    RETURNING updated_at INTO v_initial_updated;

  SELECT COALESCE(min_protocol_version, 1), COALESCE(deployment_epoch, 0)
    INTO v_protocol, v_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  v_env := jsonb_build_object(
    'protocol_version', v_protocol,
    'deployment_epoch', v_epoch,
    'client_git_sha', 'metadata-null-equivalence-release-a',
    'client_origin', 'https://synthetic.invalid');

  v_task_payload := jsonb_build_object(
    'id', v_task,
    'project_id', v_project,
    'title', 'stable metadata title',
    'content', 'stable metadata content',
    'parking_meta', 'null'::jsonb,
    'attention_meta', 'null'::jsonb,
    'write_intent', 'task_full_upsert',
    'updated_at', now() - interval '1 minute');

  v_payload := v_env || jsonb_build_object(
    'operation_id', '9f100000-0000-4000-8000-000000000101',
    'task', v_task_payload);
  PERFORM set_config('role', 'authenticated', true);
  v_first_result := public.sync_upsert_task(v_payload);
  PERFORM set_config('role', 'postgres', true);
  IF v_first_result->>'status' IS DISTINCT FROM 'applied'
    OR v_first_result->'changed_fields' IS DISTINCT FROM '[]'::jsonb
  THEN
    RAISE EXCEPTION 'metadata null equivalence first public apply failed: %', v_first_result;
  END IF;

  v_remote_after_first := (v_first_result->>'updated_at')::timestamptz;
  IF v_remote_after_first IS NULL OR v_remote_after_first <= v_initial_updated THEN
    RAISE EXCEPTION 'first public apply did not advance remote timestamp: %, initial %',
      v_remote_after_first, v_initial_updated;
  END IF;

  -- Identical content, distinct operation, explicitly stale timestamp: still a stale reject,
  -- but changed_fields must now be empty instead of reporting the JSON-null metadata columns.
  SELECT to_jsonb(t) INTO v_before_stale FROM public.tasks t WHERE id = v_task;
  v_payload := v_env || jsonb_build_object(
    'operation_id', '9f100000-0000-4000-8000-000000000102',
    'task', jsonb_set(v_task_payload, '{updated_at}',
      to_jsonb((v_remote_after_first - interval '5 seconds')::text), true));
  PERFORM set_config('role', 'authenticated', true);
  v_stale_result := public.sync_upsert_task(v_payload);
  PERFORM set_config('role', 'postgres', true);
  SELECT to_jsonb(t) INTO v_after_stale FROM public.tasks t WHERE id = v_task;
  IF v_stale_result->>'status' IS DISTINCT FROM 'remote-newer'
    OR v_stale_result->>'decision' IS DISTINCT FROM 'rejected'
    OR v_stale_result->>'reason' IS DISTINCT FROM 'stale_task_payload'
    OR v_stale_result->'changed_fields' IS DISTINCT FROM '[]'::jsonb
    OR (v_stale_result->>'remote_updated_at')::timestamptz IS DISTINCT FROM v_remote_after_first
    OR v_after_stale IS DISTINCT FROM v_before_stale
    OR NOT EXISTS (
      SELECT 1 FROM public.sync_operation_log l
      WHERE l.operation_id = '9f100000-0000-4000-8000-000000000102'
        AND l.status = 'remote-newer'
        AND l.result_payload->>'reason' = 'stale_task_payload'
        AND l.result_payload->'changed_fields' = '[]'::jsonb
    )
  THEN
    RAISE EXCEPTION 'stale identical task was misclassified or mutated: %', v_stale_result;
  END IF;

  -- A true stale business-content change must remain rejected and still identify content.
  SELECT to_jsonb(t) INTO v_before_diff FROM public.tasks t WHERE id = v_task;
  v_payload := v_env || jsonb_build_object(
    'operation_id', '9f100000-0000-4000-8000-000000000103',
    'task', jsonb_set(
      jsonb_set(v_task_payload, '{updated_at}',
        to_jsonb((v_remote_after_first - interval '5 seconds')::text), true),
      '{content}', to_jsonb('stale different content'::text), true));
  PERFORM set_config('role', 'authenticated', true);
  v_stale_changed_result := public.sync_upsert_task(v_payload);
  PERFORM set_config('role', 'postgres', true);
  SELECT to_jsonb(t) INTO v_after_diff FROM public.tasks t WHERE id = v_task;
  IF v_stale_changed_result->>'status' IS DISTINCT FROM 'remote-newer'
    OR v_stale_changed_result->>'reason' IS DISTINCT FROM 'stale_task_payload'
    OR v_stale_changed_result->'changed_fields' IS DISTINCT FROM jsonb_build_array('content')
    OR v_after_diff IS DISTINCT FROM v_before_diff
  THEN
    RAISE EXCEPTION 'stale different content was not rejected with content diagnostic: %',
      v_stale_changed_result;
  END IF;

  -- Equal remote timestamp and distinct operation still takes the applied path. Empty
  -- changed_fields is diagnostic only; it is not a no-op receipt.
  v_payload := v_env || jsonb_build_object(
    'operation_id', '9f100000-0000-4000-8000-000000000104',
    'task', jsonb_set(v_task_payload, '{updated_at}',
      to_jsonb(v_remote_after_first::text), true));
  PERFORM set_config('role', 'authenticated', true);
  v_fresh_result := public.sync_upsert_task(v_payload);
  PERFORM set_config('role', 'postgres', true);
  IF v_fresh_result->>'status' IS DISTINCT FROM 'applied'
    OR v_fresh_result->>'reason' IS DISTINCT FROM 'fresh-local-update'
    OR v_fresh_result->'changed_fields' IS DISTINCT FROM '[]'::jsonb
    OR NOT EXISTS (
      SELECT 1 FROM public.sync_operation_log l
      WHERE l.operation_id = '9f100000-0000-4000-8000-000000000104'
        AND l.status = 'applied'
        AND l.result_payload->'changed_fields' = '[]'::jsonb
    )
  THEN
    RAISE EXCEPTION 'equivalent fresh repeat did not take the applied path: %', v_fresh_result;
  END IF;

  -- Existing task tombstone trigger remains authoritative even for a fresh full upsert.
  INSERT INTO public.task_tombstones(task_id, project_id, deleted_at, deleted_by)
    VALUES (v_tombstone, v_project, now(), v_owner);
  v_payload := v_env || jsonb_build_object(
    'operation_id', '9f100000-0000-4000-8000-000000000105',
    'task', jsonb_build_object(
      'id', v_tombstone,
      'project_id', v_project,
      'title', 'must not resurrect',
      'content', 'must not resurrect',
      'write_intent', 'task_full_upsert',
      'updated_at', now()));
  PERFORM set_config('role', 'authenticated', true);
  v_fresh_result := public.sync_upsert_task(v_payload);
  PERFORM set_config('role', 'postgres', true);
  IF v_fresh_result->>'status' IS DISTINCT FROM 'remote-newer'
    OR v_fresh_result->>'reason' IS DISTINCT FROM 'remote-tombstone'
    OR EXISTS (SELECT 1 FROM public.tasks WHERE id = v_tombstone)
    OR NOT EXISTS (SELECT 1 FROM public.task_tombstones WHERE task_id = v_tombstone)
    OR NOT EXISTS (SELECT 1 FROM public.sync_operation_log
      WHERE operation_id='9f100000-0000-4000-8000-000000000105'
        AND status='remote-newer' AND result_payload->>'reason'='remote-tombstone')
  THEN
    RAISE EXCEPTION 'task tombstone guard weakened: result %', v_fresh_result;
  END IF;

  RAISE NOTICE 'task metadata public RPC null equivalence GREEN: stale reject, changed content reject, fresh applied, tombstone retained';
END;
$task_metadata_public_rpc$;

ROLLBACK;
