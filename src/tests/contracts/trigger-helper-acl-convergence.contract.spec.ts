import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 15_000, hookTimeout: 15_000 });

const root = process.cwd();
const sql = readFileSync(path.join(root, 'supabase/migrations/20261201022000_trigger_helper_acl_convergence.sql'), 'utf8');
const names = ['update_updated_at_column', 'trigger_set_updated_at', 'user_preferences_keep_latest_backup_proof',
  'prevent_tombstoned_connection_writes', 'record_connection_tombstone', 'prevent_tombstoned_task_writes',
  'check_version_increment', 'validate_task_data', 'prevent_soft_deleted_row_resurrection'];
const md5 = (value: string) => createHash('md5').update(value.replace(/\r\n/g, '\n')).digest('hex');

function lastBody(file: string, name: string): string {
  const source = readFileSync(path.join(root, file), 'utf8');
  const matches = [...source.matchAll(new RegExp(String.raw`CREATE OR REPLACE FUNCTION public\.${name}\([\s\S]*?AS (\$[A-Za-z_0-9]*\$)([\s\S]*?)\1;`, 'gi'))];
  return matches.at(-1)?.[2] ?? '';
}
function runtimeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return ['tests', 'node_modules'].includes(entry.name) ? [] : runtimeFiles(path.join(dir, entry.name));
    return entry.isFile() && /\.ts$/.test(entry.name) && !/\.(?:spec|test)(?:[-.]|\.ts$)/.test(entry.name)
      ? [path.join(dir, entry.name)] : [];
  });
}

describe('internal trigger EXECUTE convergence', () => {
  it('limits the mutation to exactly nine known trigger identities', () => {
    const actual = [...sql.matchAll(/\('([a-z_]+)',(?:true|false),'[^']+',ARRAY\[/g)].map(match => match[1]);
    expect(actual).toEqual(names);
    expect(sql).toMatch(/prorettype<>'pg_catalog\.trigger'::regtype/);
    expect(sql).toMatch(/owner_name<>'postgres'/);
    expect(sql).toMatch(/current_function\.prosecdef IS DISTINCT FROM target\.security_definer/);
    expect(sql).toMatch(/md5\(normalized_body\)=ANY\(target\.body_md5s\)/);
    expect(sql).not.toMatch(/CREATE OR REPLACE FUNCTION|ALTER FUNCTION|DROP TRIGGER|CREATE TRIGGER|GRANT EXECUTE/);
  });

  it('requires actual graph and recorder postimages rather than re-accepting unsafe legacy bodies', () => {
    const task = lastBody('supabase/migrations/20261201010000_graph_integrity_and_delete_baseline.sql', 'prevent_tombstoned_task_writes');
    const recorder = lastBody('supabase/migrations/20261201018000_connection_tombstone_insert_guard.sql', 'record_connection_tombstone');
    expect(md5(task)).toBe('635ffecd8c95425c5f9c190babdfbaa7');
    expect(md5(recorder)).toBe('db47ff893b78dbbfebe47238e293f4df');
    expect(sql).toContain("('prevent_tombstoned_task_writes',true,'catalog-temp',ARRAY['635ffecd8c95425c5f9c190babdfbaa7'])");
    expect(sql).toContain("('record_connection_tombstone',true,'catalog-temp',ARRAY['db47ff893b78dbbfebe47238e293f4df'])");
  });

  it('compares all non-ACL function metadata and complete trigger rows before and after', () => {
    expect((sql.match(/to_jsonb\(p\.\*\)-'proacl'/g) ?? [])).toHaveLength(2);
    expect((sql.match(/jsonb_agg\(to_jsonb\(t\.\*\) ORDER BY t\.oid\)/g) ?? [])).toHaveLength(2);
    expect(sql).toMatch(/metadata_after IS DISTINCT FROM metadata_before OR triggers_after IS DISTINCT FROM triggers_before/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.%I\(\) FROM PUBLIC, anon, authenticated, service_role/);
  });

  it('has no direct normal runtime RPC callers for these trigger-only signatures', () => {
    const calls: string[] = [];
    for (const file of [...runtimeFiles(path.join(root, 'src')), ...runtimeFiles(path.join(root, 'supabase/functions'))]) {
      const source = readFileSync(file, 'utf8');
      for (const call of source.matchAll(/\.rpc\s*(?:<[^;()]+>)?\s*\(\s*['"]([a-z_]+)['"]/g)) {
        if (names.includes(call[1])) calls.push(`${path.relative(root, file)}:${call[1]}`);
      }
    }
    expect(calls).toEqual([]);
  });

  it('supplies real authenticated trigger execution and recorder behavior regression', () => {
    const behavior = readFileSync(path.join(root, 'supabase/tests/database/trigger-helper-acl.sql'), 'utf8');
    expect(behavior).toMatch(/SET LOCAL ROLE authenticated/);
    expect(behavior).toMatch(/INSERT INTO public\.tasks/);
    expect(behavior).toMatch(/DELETE FROM public\.connections/);
    expect(behavior).toMatch(/FROM public\.connection_tombstones ct/);
    expect(behavior).toMatch(/last_backup_proof_at=now\(\)/);
    expect(behavior).toMatch(/EXCEPTION WHEN insufficient_privilege/);
  });
});
