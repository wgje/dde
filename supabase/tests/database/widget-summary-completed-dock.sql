-- Synthetic regression for 20261209030000_widget_summary_dock_completion_filter.sql.
-- Single transaction and rollback-only; the candidate migration must be applied first.
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

DO $r143_prereq$
DECLARE
  v_function oid := to_regprocedure('public.widget_summary_wave1(uuid,date,integer)');
  v_language_oid oid;
  v_arg_names text[];
  v_arg_default_count smallint;
  v_arg_defaults text;
BEGIN
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'widget_summary_wave1 is missing';
  END IF;
  SELECT p.prolang, p.proargnames, p.pronargdefaults,
         pg_catalog.pg_get_expr(p.proargdefaults, 0)
    INTO v_language_oid, v_arg_names, v_arg_default_count, v_arg_defaults
    FROM pg_catalog.pg_proc AS p
   WHERE p.oid = v_function;
  IF v_language_oid IS DISTINCT FROM (
       SELECT l.oid FROM pg_catalog.pg_language AS l WHERE l.lanname = 'plpgsql'
     )
     OR v_arg_names IS DISTINCT FROM ARRAY['p_user_id', 'p_today', 'p_preview_limit']::text[]
     OR v_arg_default_count IS DISTINCT FROM 1
     OR v_arg_defaults IS DISTINCT FROM '6' THEN
    RAISE EXCEPTION 'widget_summary_wave1 language or signature drifted';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_proc AS metadata
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(metadata.proacl, pg_catalog.acldefault('f', metadata.proowner))
      ) AS acl
      LEFT JOIN pg_catalog.pg_roles AS grantee ON grantee.oid = acl.grantee
     WHERE metadata.oid = v_function
       AND acl.privilege_type = 'EXECUTE'
       AND (
         acl.grantee = 0
         OR grantee.rolname IS NULL
         OR grantee.rolname NOT IN ('postgres', 'service_role')
         OR (grantee.rolname = 'service_role' AND acl.is_grantable)
       )
  ) THEN
    RAISE EXCEPTION 'widget_summary_wave1 ACL is outside the reviewed boundary';
  END IF;
  IF NOT has_function_privilege('service_role', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role lacks EXECUTE on widget_summary_wave1';
  END IF;
  IF has_function_privilege('anon', v_function, 'EXECUTE')
     OR has_function_privilege('authenticated', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'widget_summary_wave1 ACL is too broad';
  END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = v_function) IS NOT TRUE THEN
    RAISE EXCEPTION 'widget_summary_wave1 must remain SECURITY DEFINER';
  END IF;
  IF (SELECT provolatile FROM pg_proc WHERE oid = v_function) <> 's' THEN
    RAISE EXCEPTION 'widget_summary_wave1 must remain STABLE';
  END IF;
END;
$r143_prereq$;

INSERT INTO auth.users(id) VALUES
  ('d143d0c0-0000-4000-8000-000000000001'),
  ('d143d0c0-0000-4000-8000-000000000002'),
  ('d143d0c0-0000-4000-8000-000000000003'),
  ('d143d0c0-0000-4000-8000-000000000004')
ON CONFLICT DO NOTHING;

INSERT INTO public.projects(id, owner_id, title) VALUES
  ('d143d0c0-0000-4000-8000-000000000100', 'd143d0c0-0000-4000-8000-000000000001', 'r143 accessible'),
  ('d143d0c0-0000-4000-8000-000000000101', 'd143d0c0-0000-4000-8000-000000000001', 'r143 deleted'),
  ('d143d0c0-0000-4000-8000-000000000102', 'd143d0c0-0000-4000-8000-000000000002', 'r143 foreign'),
  ('d143d0c0-0000-4000-8000-000000000200', 'd143d0c0-0000-4000-8000-000000000003', 'r143 completed only')
ON CONFLICT DO NOTHING;
UPDATE public.projects SET deleted_at = '2026-12-01T00:00:00Z'
WHERE id = 'd143d0c0-0000-4000-8000-000000000101';

INSERT INTO public.tasks(id, project_id, title, content, status, parking_meta, updated_at) VALUES
  ('d143d0c0-0000-4000-8000-000000000301', 'd143d0c0-0000-4000-8000-000000000100', 'active parked', 'synthetic', 'active', '{"state":"parked"}'::jsonb, '2026-12-09T10:00:00Z'),
  ('d143d0c0-0000-4000-8000-000000000302', 'd143d0c0-0000-4000-8000-000000000100', 'completed parked', 'synthetic', 'completed', '{"state":"parked"}'::jsonb, '2026-12-09T12:00:00Z'),
  ('d143d0c0-0000-4000-8000-000000000303', 'd143d0c0-0000-4000-8000-000000000100', 'second active parked', 'synthetic', 'active', '{"state":"parked"}'::jsonb, '2026-12-09T11:00:00Z'),
  ('d143d0c0-0000-4000-8000-000000000304', 'd143d0c0-0000-4000-8000-000000000100', 'deleted parked', 'synthetic', 'active', '{"state":"parked"}'::jsonb, '2026-12-09T13:00:00Z'),
  ('d143d0c0-0000-4000-8000-000000000305', 'd143d0c0-0000-4000-8000-000000000100', 'not parked', 'synthetic', 'active', NULL, '2026-12-09T14:00:00Z'),
  ('d143d0c0-0000-4000-8000-000000000306', 'd143d0c0-0000-4000-8000-000000000101', 'deleted project parked', 'synthetic', 'active', '{"state":"parked"}'::jsonb, '2026-12-09T15:00:00Z'),
  ('d143d0c0-0000-4000-8000-000000000307', 'd143d0c0-0000-4000-8000-000000000102', 'foreign completed parked', 'synthetic', 'completed', '{"state":"parked"}'::jsonb, '2026-12-09T16:00:00Z'),
  ('d143d0c0-0000-4000-8000-000000000308', 'd143d0c0-0000-4000-8000-000000000102', 'foreign active parked', 'synthetic', 'active', '{"state":"parked"}'::jsonb, '2026-12-09T17:00:00Z'),
  ('d143d0c0-0000-4000-8000-000000000309', 'd143d0c0-0000-4000-8000-000000000200', 'completed only parked', 'synthetic', 'completed', '{"state":"parked"}'::jsonb, '2026-12-09T18:00:00Z');
UPDATE public.tasks SET deleted_at = '2026-12-01T00:00:00Z'
WHERE id = 'd143d0c0-0000-4000-8000-000000000304';

-- Preserve the gate read cooldown semantics while changing only dock count eligibility.
DO $r143_gate_fixture$
DECLARE
  v_unread_at timestamptz := now() - interval '2 hours';
  v_read_at timestamptz := now() - interval '10 minutes';
BEGIN
  INSERT INTO public.black_box_entries(id, user_id, content, date, is_read, is_completed, is_archived, updated_at, created_at)
  VALUES
    ('d143d0c0-0000-4000-8000-000000000401', 'd143d0c0-0000-4000-8000-000000000001', 'unread old', '2026-12-08', false, false, false, v_unread_at, v_unread_at),
    ('d143d0c0-0000-4000-8000-000000000402', 'd143d0c0-0000-4000-8000-000000000001', 'read cooldown', '2026-12-08', true, false, false, v_read_at, v_read_at);
  PERFORM set_config('r143.read_at', v_read_at::text, true);
END;
$r143_gate_fixture$;

SET LOCAL ROLE service_role;
DO $r143_dock_count$
DECLARE
  v_owner uuid := 'd143d0c0-0000-4000-8000-000000000001';
  v_completed_owner uuid := 'd143d0c0-0000-4000-8000-000000000003';
  v_empty_owner uuid := 'd143d0c0-0000-4000-8000-000000000004';
  v_result jsonb;
  v_expected_watermark timestamptz := '2026-12-09T12:00:00Z';
  v_completed_watermark timestamptz := '2026-12-09T18:00:00Z';
  v_read_at timestamptz := current_setting('r143.read_at')::timestamptz;
BEGIN
  SELECT public.widget_summary_wave1(v_owner, '2026-12-10'::date, 6) INTO v_result;
  IF (v_result->>'dockCount')::int <> 2 THEN
    RAISE EXCEPTION 'dockCount must exclude completed parked rows: %', v_result;
  END IF;
  IF (v_result->>'dockWatermark')::timestamptz IS DISTINCT FROM v_expected_watermark THEN
    RAISE EXCEPTION 'dockWatermark must retain the later completed parked row: %', v_result;
  END IF;
  IF (v_result->>'pendingBlackBoxCount')::int <> 1
     OR (v_result->>'unreadBlackBoxCount')::int <> 1
     OR jsonb_array_length(v_result->'blackBoxPreview') <> 1
     OR (v_result->>'nextGateReviewAt')::timestamptz IS DISTINCT FROM v_read_at + interval '30 minutes' THEN
    RAISE EXCEPTION 'gate read cooldown behavior drifted: %', v_result;
  END IF;

  SELECT public.widget_summary_wave1(v_completed_owner, '2026-12-10'::date, 6) INTO v_result;
  IF (v_result->>'dockCount')::int <> 0 THEN
    RAISE EXCEPTION 'completed-only dock count must be zero: %', v_result;
  END IF;
  IF (v_result->>'dockWatermark')::timestamptz IS DISTINCT FROM v_completed_watermark THEN
    RAISE EXCEPTION 'completed-only completion watermark was dropped: %', v_result;
  END IF;

  SELECT public.widget_summary_wave1(v_empty_owner, '2026-12-10'::date, 6) INTO v_result;
  IF (v_result->>'dockCount')::int <> 0 OR (v_result->>'dockWatermark') IS NOT NULL THEN
    RAISE EXCEPTION 'empty owner dock result is not empty: %', v_result;
  END IF;
END;
$r143_dock_count$;
RESET ROLE;

-- The behavior assertions above must run first: on the exact preimage this
-- block fails with the completed row included in dockCount. This postimage
-- check then proves the applied function body is exactly the reviewed bytes.
DO $r143_postimage_shape$
DECLARE
  v_function oid := to_regprocedure('public.widget_summary_wave1(uuid,date,integer)');
  v_body_hash text;
  v_config text[];
BEGIN
  SELECT encode(extensions.digest(p.prosrc, 'sha256'), 'hex'), p.proconfig
    INTO v_body_hash, v_config
    FROM pg_proc AS p
   WHERE p.oid = v_function;
  IF v_body_hash IS NULL OR v_body_hash NOT IN (
       '18772b41cb1a4394c43ad34b092c6efe809bc95a3646ce1b64494753161529b6',
       'ec9c0cacd670b4f7134a8e7ff4e4495d010992bd20ba509f9690f2e85fdc5e78'
     )
     OR v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::text[] THEN
    RAISE EXCEPTION 'widget_summary_wave1 postimage body or search_path drifted';
  END IF;
END;
$r143_postimage_shape$;

SET LOCAL ROLE authenticated;
DO $r143_authenticated_denied$
BEGIN
  PERFORM public.widget_summary_wave1('d143d0c0-0000-4000-8000-000000000001', '2026-12-10'::date, 6);
  RAISE EXCEPTION 'authenticated role must not execute widget_summary_wave1';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END;
$r143_authenticated_denied$;
RESET ROLE;

SET LOCAL ROLE anon;
DO $r143_anon_denied$
BEGIN
  PERFORM public.widget_summary_wave1('d143d0c0-0000-4000-8000-000000000001', '2026-12-10'::date, 6);
  RAISE EXCEPTION 'anon role must not execute widget_summary_wave1';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END;
$r143_anon_denied$;
RESET ROLE;

SELECT 'WIDGET_SUMMARY_COMPLETED_DOCK_SQL_PASS' AS result;
ROLLBACK;
