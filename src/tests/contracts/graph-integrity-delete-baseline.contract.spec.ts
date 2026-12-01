import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const migrationPath = 'supabase/migrations/20261201010000_graph_integrity_and_delete_baseline.sql';
const behaviorPath = 'supabase/tests/database/graph-integrity-delete-baseline.sql';
const migration = fs.readFileSync(path.join(process.cwd(), migrationPath), 'utf8');
const baselineConvergence = fs.readFileSync(path.join(process.cwd(),
  'supabase/migrations/20261130160000_sync_rpc_replay_digest_convergence.sql'), 'utf8');
const init = fs.readFileSync(path.join(process.cwd(), 'scripts/init-supabase.sql'), 'utf8');
const behavior = fs.readFileSync(path.join(process.cwd(), behaviorPath), 'utf8');

function body(sql: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${escaped}\\([^;]*?\\bAS\\s+(\\$[a-zA-Z0-9_]*\\$)([\\s\\S]*?)\\1\\s*;`, 'gi');
  const matches = [...sql.matchAll(pattern)];
  expect(matches.length, `${name} must have an explicit, parseable SQL definition`).toBeGreaterThan(0);
  return matches[matches.length - 1][2].replace(/\r\n/g, '\n');
}
function md5(value: string): string {
  return createHash('md5').update(value).digest('hex');
}
function executableSql(sql: string): string {
  return sql.replace(/^\s*--.*$/gm, '');
}

describe('graph integrity and project-delete baseline deployment contract', () => {
  it('seals reviewed installed preimages and the actual replacement bodies', () => {
    const helperHash = md5(body(migration, 'sync_delete_project__unguarded_20260628'));
    const triggerHash = md5(body(migration, 'prevent_tombstoned_task_writes'));
    expect(helperHash).toBe('68a78511151e785b4777b25554b9b5bc');
    expect(triggerHash).toBe('635ffecd8c95425c5f9c190babdfbaa7');
    expect(migration.match(/320f0a29e1002c76fcefad3080d85cd5/g)?.length).toBeGreaterThanOrEqual(2);
    expect(migration.match(/3d38eec517743686f9335426eb5bb7fc/g)?.length).toBeGreaterThanOrEqual(2);
    expect(migration.match(new RegExp(helperHash, 'g'))?.length).toBeGreaterThanOrEqual(3);
    expect(migration.match(new RegExp(triggerHash, 'g'))?.length).toBeGreaterThanOrEqual(3);
  });

  it('retains the reviewed public resolver/delegate wrapper instead of replaying historical RPC bodies', () => {
    expect(md5(body(baselineConvergence, 'sync_delete_project'))).toBe('24868117a3d97a0a99a27c4823714561');
    expect(executableSql(migration)).not.toMatch(/CREATE OR REPLACE FUNCTION public\.sync_delete_project\(/i);
    expect(executableSql(migration)).not.toMatch(/\bRENAME\s+TO\b|^\s*EXECUTE\b/im);
    const helper = body(migration, 'sync_delete_project__unguarded_20260628');
    expect(helper.indexOf('public.sync_resolve_operation_replay')).toBeLessThan(helper.indexOf('SELECT owner_id, updated_at, deleted_at'));
    expect(helper.indexOf('FOR UPDATE')).toBeLessThan(helper.indexOf("v_base_updated := (payload->>'base_updated_at')::timestamptz"));
    expect(helper).toMatch(/IF NOT isfinite\(v_base_updated\) THEN/);
    expect(helper).toMatch(/invalid_datetime_format OR datetime_field_overflow OR invalid_text_representation/);
    expect(helper).toMatch(/v_existing_deleted IS NULL AND v_base_updated IS DISTINCT FROM v_existing_updated/);
  });

  it('limits the tombstone exception to exact parent detach and preserves old-ID fencing', () => {
    const trigger = body(migration, 'prevent_tombstoned_task_writes');
    expect(trigger).toMatch(/tt\.task_id = NEW\.id OR tt\.task_id = v_previous_id/);
    expect(trigger).toMatch(/OLD\.parent_id IS NOT NULL AND NEW\.parent_id IS NULL/);
    expect(trigger).toMatch(/IS NOT DISTINCT FROM \(to_jsonb\(OLD\) - 'parent_id' - 'updated_at'\)/);
    expect(trigger).toMatch(/NOT EXISTS \(SELECT 1 FROM public\.tasks parent WHERE parent\.id = OLD\.parent_id\)/);
    expect(trigger).toMatch(/NEW\.updated_at := OLD\.updated_at;/);
    expect(trigger).not.toMatch(/current_setting|set_config|pg_trigger_depth/);
    expect(migration).toMatch(/REVOKE ALL ON FUNCTION public\.prevent_tombstoned_task_writes\(\) FROM PUBLIC, anon, authenticated, service_role;/);
  });

  it('drops only the reviewed duplicate and verifies retained FK/index dependencies', () => {
    const dropTargets = [...executableSql(migration).matchAll(/\bDROP INDEX(?: IF EXISTS)?\s+([^;]+);/gi)].map(match => match[1]);
    expect(dropTargets).toEqual(['public.idx_tasks_id_project_id']);
    expect(migration).toMatch(/i\.indkey = u\.indkey AND i\.indclass = u\.indclass AND i\.indcollation = u\.indcollation/);
    expect(migration).toMatch(/NOT i\.indisreplident AND NOT i\.indisclustered/);
    expect(migration).toMatch(/FROM pg_depend WHERE refclassid = 'pg_class'::regclass AND refobjid = v_old/);
    expect(migration).toMatch(/conindid = v_unique/);
    expect(migration).toMatch(/confdelsetcols = ARRAY\[v_parent_att\]/);
    expect(executableSql(migration)).not.toMatch(/\bCASCADE\b/);
  });

  it('installs identical final helper/trigger bodies and wrapper in fresh-init', () => {
    for (const name of ['sync_delete_project__unguarded_20260628', 'prevent_tombstoned_task_writes']) {
      expect(body(init, name), `${name} fresh-init body diverges from the deployed migration`).toBe(body(migration, name));
    }
    expect(md5(body(init, 'sync_delete_project'))).toBe('24868117a3d97a0a99a27c4823714561');
  });

  it('ships a true SQL regression at committed FK, authenticated write, cron and RPC seams', () => {
    const firstCommit = behavior.indexOf('COMMIT;');
    expect(firstCommit).toBeGreaterThan(behavior.indexOf('public.purge_tasks_v3('));
    expect(firstCommit).toBeLessThan(behavior.indexOf('DO $committed_graph_readback$'));
    expect(behavior).toMatch(/RAISE EXCEPTION 'committed parent purge left a dangling child'/);
    expect(behavior).toMatch(/SET LOCAL ROLE authenticated;/);
    expect(behavior).toMatch(/public\.cleanup_old_deleted_tasks\(\)/);
    expect(behavior).toMatch(/jsonb_populate_record\(NULL::public\.tasks, v_export\)/);
    expect(behavior).toMatch(/v_repeat := public\.sync_delete_project\(v_payload\)/);
    expect(behavior).toMatch(/result_payload = v_result AND reject_reason = v_result->>'reason'/);
    expect(behavior).toMatch(/RAISE EXCEPTION 'baseline rejection lost durable result evidence'/);
  });
});
