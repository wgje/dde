-- FINAL CONVERGENCE: 20261129150000 Black Box stale upsert no-op
-- A stale operation records its deterministic result without touching the entity row;
-- this prevents BEFORE UPDATE timestamp triggers and downstream UPDATE hooks from making
-- an unchanged row appear newer. The historic operation receipt is still written below.
DO $migration$
DECLARE
  v_oid oid;
  v_body text;
  v_expected_md5 text;
  v_definition text;
  v_patched_definition text;
  v_patched_body text;
  v_insert constant text := '  INSERT INTO public.black_box_entries AS b (';
  v_insert_replacement constant text := $stale_branch$  IF v_is_stale THEN
    v_written_updated := v_existing_updated;
  ELSE
  INSERT INTO public.black_box_entries AS b ($stale_branch$;
  v_applied_result_marker constant text := '  v_result := jsonb_build_object('
    || chr(10) || '    ''status'', ''applied'',';
BEGIN
  v_oid := to_regprocedure('public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb)');
  IF v_oid IS NOT NULL THEN
    v_expected_md5 := 'b09c10b5bc8036c7330c10d3945f3244';
  ELSE
    v_oid := to_regprocedure('public.sync_upsert_blackbox_entry(jsonb)');
    v_expected_md5 := '1fe6a884b4b35db8ae54c226a1451399';
  END IF;

  SELECT p.prosrc INTO v_body FROM pg_catalog.pg_proc AS p WHERE p.oid = v_oid;
  IF v_oid IS NULL OR pg_catalog.md5(v_body) <> v_expected_md5 THEN
    RAISE EXCEPTION 'blackbox stale-noop migration drift: expected body md5 %, got %',
      v_expected_md5, COALESCE(pg_catalog.md5(v_body), '<missing>');
  END IF;
  IF (length(v_body) - length(replace(v_body, v_insert, ''))) / length(v_insert) <> 1
    OR (length(v_body) - length(replace(v_body, v_applied_result_marker, ''))) / length(v_applied_result_marker) <> 1
    OR position('v_is_stale := COALESCE(' IN v_body) = 0
    OR position('WHERE b.user_id = v_user' IN v_body) = 0 THEN
    RAISE EXCEPTION 'expected one reviewed owner-fenced blackbox upsert block';
  END IF;

  v_patched_body := replace(v_body, v_insert, v_insert_replacement);
  v_patched_body := replace(v_patched_body, v_applied_result_marker,
    chr(10) || '  END IF;' || chr(10) || chr(10) || v_applied_result_marker);
  IF v_patched_body = v_body THEN
    RAISE EXCEPTION 'failed to branch stale Black Box operations away from the entity write';
  END IF;

  v_definition := pg_catalog.pg_get_functiondef(v_oid);
  v_patched_definition := replace(v_definition, v_body, v_patched_body);
  IF v_patched_definition = v_definition THEN
    RAISE EXCEPTION 'failed to patch Black Box stale upsert function definition';
  END IF;
  EXECUTE v_patched_definition;

  SELECT p.prosrc INTO v_body FROM pg_catalog.pg_proc AS p WHERE p.oid = v_oid;
  IF position('IF v_is_stale THEN' IN v_body) = 0
    OR position('v_written_updated := v_existing_updated;' IN v_body) = 0
    OR position('WHERE b.user_id = v_user' IN v_body) = 0
    OR position('IF NOT FOUND THEN' IN v_body) = 0
    OR position('stale_payload' IN v_body) = 0 THEN
    RAISE EXCEPTION 'Black Box stale-noop postcondition failed';
  END IF;
END;
$migration$;
