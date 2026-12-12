BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Normalize the JSONB-null sentinel at structural comparison boundaries.
-- A SQL NULL and the JSONB literal null both mean "no parking metadata"; an
-- object, array, scalar, or a genuine structural change still remains distinct.
CREATE OR REPLACE FUNCTION public.task_structure_parking_meta_equal(p_left JSONB, p_right JSONB)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
  SELECT CASE
    WHEN p_left IS NULL AND p_right IS NULL THEN TRUE
    WHEN p_left IS NULL THEN jsonb_typeof(p_right) = 'null'
    WHEN p_right IS NULL THEN jsonb_typeof(p_left) = 'null'
    WHEN jsonb_typeof(p_left) = 'null' OR jsonb_typeof(p_right) = 'null'
      THEN jsonb_typeof(p_left) = 'null' AND jsonb_typeof(p_right) = 'null'
    ELSE p_left = p_right
  END;
$function$;

REVOKE ALL ON FUNCTION public.task_structure_parking_meta_equal(JSONB, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

-- The deployed private bodies are the only accepted preimages. Rewriting the
-- exact current definition preserves its owner, SECURITY DEFINER flag,
-- search_path, volatility and existing ACLs.
DO $patch$
DECLARE
  v_oid OID;
  v_body_md5 TEXT;
  v_definition TEXT;
  v_patched TEXT;
  v_candidate TEXT;
  v_patched_count INTEGER;
BEGIN
  v_oid := to_regprocedure('public.sync_apply_task_structure_keep_children_v1__legacy(jsonb)');
  IF v_oid IS NULL THEN RAISE EXCEPTION 'task structure legacy apply function is missing'; END IF;
  SELECT md5(replace(p.prosrc, chr(13)||chr(10), chr(10))) INTO v_body_md5
    FROM pg_proc p WHERE p.oid = v_oid;
  IF v_body_md5 <> 'e7b3f30625bfcaa460f5c9cf0c37b1c2' THEN
    RAISE EXCEPTION 'unreviewed task structure legacy apply body: %', v_body_md5;
  END IF;
  SELECT pg_get_functiondef(v_oid) INTO v_definition;
  v_patched := replace(v_definition,
    't.parking_meta IS DISTINCT FROM m.pre_parking_meta',
    'NOT public.task_structure_parking_meta_equal(t.parking_meta, m.pre_parking_meta)');
  v_patched := replace(v_patched,
    't.parking_meta IS DISTINCT FROM m.post_parking_meta',
    'NOT public.task_structure_parking_meta_equal(t.parking_meta, m.post_parking_meta)');
  v_patched := replace(v_patched,
    'm.pre_parking_meta IS DISTINCT FROM m.post_parking_meta',
    'NOT public.task_structure_parking_meta_equal(m.pre_parking_meta, m.post_parking_meta)');
  v_patched := replace(v_patched,
    'AND m.post_stage IS NULL AND m.post_parking_meta IS NULL',
    'AND m.post_stage IS NULL AND public.task_structure_parking_meta_equal(m.post_parking_meta, NULL::JSONB)');
  IF v_patched = v_definition OR position('parking_meta IS DISTINCT FROM' IN v_patched) > 0 THEN
    RAISE EXCEPTION 'task structure legacy apply patch did not cover every comparison';
  END IF;
  EXECUTE v_patched;

  v_oid := to_regprocedure('public.sync_restore_task_structure_operation_v1__legacy(jsonb)');
  IF v_oid IS NULL THEN RAISE EXCEPTION 'task structure legacy restore function is missing'; END IF;
  SELECT md5(replace(p.prosrc, chr(13)||chr(10), chr(10))) INTO v_body_md5
    FROM pg_proc p WHERE p.oid = v_oid;
  IF v_body_md5 <> '0d5bc53b205a31a4b17c5368b8171ea7' THEN
    RAISE EXCEPTION 'unreviewed task structure legacy restore body: %', v_body_md5;
  END IF;
  SELECT pg_get_functiondef(v_oid) INTO v_definition;
  v_patched := replace(v_definition,
    't.parking_meta IS DISTINCT FROM m.post_parking_meta',
    'NOT public.task_structure_parking_meta_equal(t.parking_meta, m.post_parking_meta)');
  v_patched := replace(v_patched,
    't.parking_meta IS DISTINCT FROM m.pre_parking_meta',
    'NOT public.task_structure_parking_meta_equal(t.parking_meta, m.pre_parking_meta)');
  IF v_patched = v_definition OR position('parking_meta IS DISTINCT FROM' IN v_patched) > 0 THEN
    RAISE EXCEPTION 'task structure legacy restore patch did not cover every comparison';
  END IF;
  EXECUTE v_patched;

  v_patched_count := 0;
  FOREACH v_candidate IN ARRAY ARRAY[
    'sync_restore_task_only_v1',
    'sync_restore_task_only_v1__legacy'
  ] LOOP
    v_oid := to_regprocedure('public.' || v_candidate || '(jsonb)');
    IF v_oid IS NULL THEN CONTINUE; END IF;
    SELECT md5(replace(p.prosrc, chr(13)||chr(10), chr(10))), pg_get_functiondef(v_oid)
      INTO v_body_md5, v_definition
      FROM pg_proc p WHERE p.oid = v_oid;
    IF position('v_root.parking_meta IS DISTINCT FROM v_member.post_parking_meta' IN v_definition) = 0
      AND position('v_member.post_parking_meta IS NOT NULL' IN v_definition) = 0 THEN
      CONTINUE;
    END IF;
    IF v_body_md5 NOT IN (
      '08f9a8241355e28c7b128a4a826a1755',
      '17c12f3706beb90bcdb54fd91542c6fa',
      'c180f39be70eb734a15365fa3437d541'
    ) THEN
      RAISE EXCEPTION 'unreviewed task-only restore body %: %', v_candidate, v_body_md5;
    END IF;
    v_patched := replace(v_definition,
      'v_member.post_parking_meta IS NOT NULL',
      'NOT public.task_structure_parking_meta_equal(v_member.post_parking_meta, NULL::JSONB)');
    v_patched := replace(v_patched,
      'v_root.parking_meta IS DISTINCT FROM v_member.post_parking_meta',
      'NOT public.task_structure_parking_meta_equal(v_root.parking_meta, v_member.post_parking_meta)');
    IF v_patched = v_definition OR position('parking_meta IS DISTINCT FROM' IN v_patched) > 0
      OR position('post_parking_meta IS NOT NULL' IN v_patched) > 0 THEN
      RAISE EXCEPTION 'task-only restore patch did not cover every comparison in %', v_candidate;
    END IF;
    EXECUTE v_patched;
    v_patched_count := v_patched_count + 1;
  END LOOP;
  IF v_patched_count = 0 THEN
    RAISE EXCEPTION 'task-only restore function with parking comparisons is missing';
  END IF;
END;
$patch$;

REVOKE ALL ON FUNCTION public.sync_apply_task_structure_keep_children_v1__legacy(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_restore_task_structure_operation_v1__legacy(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_restore_task_only_v1__legacy(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
