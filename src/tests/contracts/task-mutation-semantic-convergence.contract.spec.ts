import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migrationPath = 'supabase/migrations/20261201016000_task_mutation_semantic_convergence.sql';
const sql = readFileSync(migrationPath, 'utf8');
const cases = [
  ['batch_upsert_tasks(jsonb[],uuid)', 'b25e9f533a078a817e0846bb40b3acd8', '3d4071d53696a83ada13cb285156bccd'],
  ['sync_upsert_task__unguarded_20260628(jsonb)', '062a87f0447431ebd5ce929ee528da2f', 'aa2ebc9f6eb29bf37be44970cbc36c71'],
  ['sync_delete_tasks__unguarded_20260628(jsonb)', '4a0e498aaf7c9e31954be15ad4f46666', '1946c374de14cf2d6089faafea0f5d53'],
] as const;

/** SQL runtime regression is at public RPC seams in task-mutation-semantic.sql.
 * This verifies exact transforms and preservation of unrelated source bytes. */
describe('task semantic convergence exact source transforms', () => {
  it.each(cases)('binds %s to one reviewed private source and postimage', (signature, pre, post) => {
    const marker = `-- ${signature}`;
    const start = sql.indexOf(marker);
    const end = sql.indexOf('  -- ', start + marker.length);
    expect(start).toBeGreaterThan(0);
    expect(sql.slice(start)).toContain(`md5(v_body)<>'${pre}'`);
    expect(sql).toContain(`md5(v_body)<>'${post}'`);
    expect(end).toBeGreaterThan(start);
  });

  it('retains exact occurrence-count checks and postimage verification for every replacement', () => {
    const definitions = [...sql.matchAll(/v_old:=\$([a-z_0-9]+)\$([\s\S]*?)\$\1\$;\s*v_new:=\$\1\$([\s\S]*?)\$\1\$;/g)];
    expect(definitions).toHaveLength(29);
    expect(new Set(definitions.map(match => match[1])).size).toBe(29);
    expect(definitions.every(match => match[2].length > 0 && match[2] !== match[3])).toBe(true);
    expect((sql.match(/v_count:=\(length\(v_body\)-length\(replace\(v_body,v_old,''\)\)\)\/length\(v_old\);/g) ?? [])).toHaveLength(29);
    expect((sql.match(/v_body:=replace\(v_body,v_old,v_new\);/g) ?? [])).toHaveLength(29);
  });

  it('pairs the task fallback handoff with the batch missing-timestamp fence', () => {
    expect(sql).toMatch(/v_existing_exists AND v_payload_updated IS NULL THEN\n      CONTINUE/);
    expect(sql).toMatch(/IF v_local_updated IS NOT NULL[\s\S]*?NOT \(v_task_for_write \? 'updated_at'\)[\s\S]*?jsonb_set\(v_task_for_write, '\{updated_at\}', to_jsonb\(v_local_updated::TEXT\), true\)/);
    expect(sql).toMatch(/v_changed_fields := public\.sync_task_changed_fields\(v_task_id, v_task\)/);
  });

  it('changes purge evaluation syntax without removing the finite baseline fence', () => {
    expect(sql).toContain('FROM public.purge_tasks_v3(v_project_id, v_task_ids) AS purged;');
    const source = readFileSync('supabase/migrations/20261130120000_sync_delete_tasks_require_baseline.sql', 'utf8');
    expect(source).toMatch(/isfinite\(v_base_ts\)/i);
    const additions = [...sql.matchAll(/v_new:=\$([a-z_0-9]+)\$([\s\S]*?)\$\1\$;/g)].map(match => match[2]);
    expect(additions.some(value => value.includes('purged_count') && value.includes('FROM public.purge_tasks_v3'))).toBe(true);
    expect(sql).not.toMatch(/GRANT\s+EXECUTE/i);
  });

  it('public behavioral SQL actually checks row fields, same-operation replay and purge side-effect count', () => {
    const behavior = readFileSync('supabase/tests/database/task-mutation-semantic.sql', 'utf8');
    expect(behavior).toMatch(/v_result:=public\.sync_upsert_task\(v_payload\)/);
    expect(behavior).toMatch(/v_record\.tags IS DISTINCT FROM/);
    expect(behavior).toMatch(/v_calls<>1/);
    expect(behavior).toMatch(/operation_id_payload_mismatch/);
    expect(behavior).toMatch(/v_record\.due_date IS DISTINCT FROM/);
  });
});
