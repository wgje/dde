import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const initPath = path.join(process.cwd(), 'scripts', 'init-supabase.sql');
const migrationPath = path.join(
  process.cwd(), 'supabase', 'migrations', '20261130120000_sync_delete_tasks_require_baseline.sql',
);

describe('sync_delete_tasks per-task baseline fence', () => {
  it('fresh-init skips a missing base map and every missing task baseline', () => {
    const sql = fs.readFileSync(initPath, 'utf8');
    const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.sync_delete_tasks(payload JSONB)');
    const end = sql.indexOf('COMMENT ON FUNCTION public.sync_delete_tasks(JSONB)', start);
    const section = sql.slice(start, end);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(section).toContain("v_missing_base_map BOOLEAN := v_base_map IS NULL OR jsonb_typeof(v_base_map) <> 'object'");
    expect(section).toContain('IF v_missing_base_map THEN');
    expect(section).toContain('IF v_base_ts IS NULL');
    expect(section).toContain("'skipped_ids', COALESCE(to_jsonb(v_skipped), '[]'::JSONB)");
  });

  it('fresh-init preserves its existing per-task missing-baseline guard', () => {
    const init = fs.readFileSync(initPath, 'utf8');
    expect(init).toContain("v_missing_base_map BOOLEAN := v_base_map IS NULL OR jsonb_typeof(v_base_map) <> 'object'");
    expect(init).toContain('IF v_missing_base_map THEN');
  });

  it('forward migration binds both wrapper/helper and direct layouts to exact reviewed hashes', () => {
    const migration = fs.readFileSync(migrationPath, 'utf8');
    expect(migration).toContain("to_regprocedure('public.sync_delete_tasks__unguarded_20260628(jsonb)')");
    expect(migration).toContain("to_regprocedure('public.sync_delete_tasks(jsonb)')");
    expect(migration).toContain("IF v_base_map IS NULL OR jsonb_typeof(v_base_map) IS DISTINCT FROM 'object' THEN");
    expect(migration).toContain('WHEN OTHERS THEN');
    expect(migration).toContain('NOT isfinite(v_base_ts)');
    expect(migration).toContain('body_sha256 = ANY (allowed_patched_hashes)');
    expect(migration).toContain('body_sha256 = ANY (allowed_direct_preimage_hashes)');
    expect(migration).toContain('wrapper_sha256 <> ALL (allowed_wrapper_hashes)');
    expect(migration).toContain('RETURN public.sync_delete_tasks__unguarded_20260628(payload);');
    expect(migration).toContain("has_function_privilege('authenticated', helper_oid, 'EXECUTE')");
    expect(migration).toContain("has_function_privilege('service_role', helper_oid, 'EXECUTE')");
    expect(migration).toContain('sync_delete_tasks target SECURITY DEFINER/search_path drift; review required');
    // search_path drift must fail closed even when proconfig is NULL: equality inside NOT(...)
    // would evaluate to NULL and silently skip the guard. Require IS DISTINCT FROM for both allowed layouts.
    expect(migration).toContain("helper_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::TEXT[]");
    expect(migration).toContain("helper_config IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::TEXT[]");
    expect(migration).not.toContain('OR NOT (\n        helper_config = ARRAY');
    expect(migration).not.toContain('OR NOT (\n      helper_config = ARRAY');
  });
});
