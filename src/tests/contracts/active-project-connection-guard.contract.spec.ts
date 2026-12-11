import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

const read = (file: string): string => fs.readFileSync(path.join(process.cwd(), file), 'utf8').replace(/\r\n/g, '\n');
const md5 = (text: string): string => createHash('md5').update(text).digest('hex');
const migration = read('supabase/migrations/20261201020000_active_project_connection_guard.sql');
const init = read('scripts/init-supabase.sql');
const behavior = read('supabase/tests/database/active-project-connection-guard.sql');
function bodies(sql: string, name: string): string[] {
  const pattern = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([^;]*?\\bAS\\s+(\\$[A-Za-z0-9_]*\\$)([\\s\\S]*?)\\1\\s*;`, 'gi');
  return [...sql.matchAll(pattern)].map(match => match[2]);
}
function constant(name: string): string {
  const match = new RegExp(`${name} constant text := (E)?'([^']*)'`).exec(migration);
  expect(match, `${name} must be literal reviewed SQL`).not.toBeNull();
  return match![1] ? match![2].replace(/\\n/g, '\n') : match![2];
}

describe('active-project connection RPC convergence', () => {
  it('changes only the two reviewed connection-body seams and rejects unknown sources', () => {
    const ownerBefore = constant('v_old_owner');
    const ownerAfter = constant('v_new_owner');
    const rowBefore = constant('v_old_row');
    const rowAfter = constant('v_new_row');
    expect(ownerBefore).toBe('  SELECT p.owner_id INTO v_existing_owner FROM public.projects p WHERE p.id = v_project_id;');
    expect(ownerAfter).toBe('  SELECT p.owner_id INTO v_existing_owner FROM public.projects p\n    WHERE p.id = v_project_id AND p.deleted_at IS NULL\n    FOR SHARE NOWAIT;');
    expect(rowBefore).toBe('    WHERE c.id = v_conn_id\n    FOR UPDATE;');
    expect(rowAfter).toBe('    WHERE c.id = v_conn_id\n    FOR UPDATE OF c;');
    const freshBefore = bodies(init, 'sync_upsert_connection').find(body => md5(body) === 'bf6f7770fe76796c16c08e9ba60293ab');
    expect(freshBefore, 'reviewed historical fresh helper preimage remains available').toBeDefined();
    const freshAfter = freshBefore!.replace(ownerBefore, ownerAfter).replace(rowBefore, rowAfter);
    expect(md5(freshAfter)).toBe('63cd1187056cc0614d66ccc7d899905b');
    expect(migration).toMatch(/ELSE RAISE EXCEPTION 'unreviewed connection helper body/);
    expect(migration).toMatch(/v_metadata_after IS DISTINCT FROM v_metadata_before/);
    expect(migration).toMatch(/v_wrapper_before/);
  });

  it('binds both production/fresh sources and postimages without changing task/delete/purge functions', () => {
    for (const hash of ['d900a39d071de0e2f454dab0b2fe09e3', 'fdcb737166c84f502f2a1f4c551bd8f2',
      'bf6f7770fe76796c16c08e9ba60293ab', '63cd1187056cc0614d66ccc7d899905b']) expect(migration).toMatch(new RegExp(hash));
    expect(migration).not.toMatch(/CREATE OR REPLACE FUNCTION public\./i);
    expect(migration).not.toMatch(/sync_upsert_task|sync_delete_tasks|CREATE POLICY|ALTER POLICY|DROP POLICY/);
    expect(migration).toMatch(/has_function_privilege\('service_role',v_function.oid,'EXECUTE'\)/);
    expect(migration).toMatch(/v_function.proconfig IS NULL/);
  });

  it('ships real wrapper/receipt/domain regressions with independent endpoint fixtures', () => {
    for (const name of ['active-owner-write-and-replay', 'deleted-project-existing-row-rejected',
      'deleted-project-new-row-rejected', 'foreign-project-owner-rejected', 'absent-project-rejected',
      'existing-stale-fence-preserved', 'existing-endpoint-fence-preserved',
      'existing-permanent-tombstone-fence-preserved', 'active-project-purge-path-still-works',
      'original-id-content-export-restore']) expect(behavior).toMatch(new RegExp(`'${name}'`));
    expect(behavior).toMatch(/public\.sync_upsert_connection\(p\)/);
    expect(behavior).toMatch(/public\.sync_delete_tasks\(p\)/);
    expect(behavior).toMatch(/to_jsonb\(row_connection\.\*\)/);
    expect(behavior).not.toMatch(/CREATE OR REPLACE FUNCTION public\./);
    expect(behavior).toMatch(/ACTIVE_PROJECT_CONNECTION_GUARD_FAILED/);
  });

  it('has a canonical explicit final helper and unchanged guarded delegate in fresh-init', () => {
    const finalHelpers = bodies(init, 'sync_upsert_connection__unguarded_20260628');
    expect(finalHelpers.length, 'root installs an explicit postimage').toBeGreaterThan(0);
    expect(['fdcb737166c84f502f2a1f4c551bd8f2', '63cd1187056cc0614d66ccc7d899905b']).toContain(md5(finalHelpers.at(-1)!));
    const wrappers = bodies(init, 'sync_upsert_connection');
    expect(md5(wrappers.at(-2)!)).toBe('d60e468523b33219ba0aa44dfd747864');
    const lifecycle = init.slice(init.indexOf('-- Source migration 20261211160000_task_structure_lifecycle_claims.sql')).replace(/\s+/g, ' ');
    expect(lifecycle).toContain('ALTER FUNCTION public.sync_upsert_connection(JSONB) RENAME TO sync_upsert_connection__pre_claim_20261211;');
    expect(lifecycle).toContain('REVOKE ALL ON FUNCTION public.sync_upsert_connection__pre_claim_20261211(JSONB) FROM PUBLIC, anon, authenticated, service_role;');
    expect(wrappers.at(-1)).toContain("public.sync_entity_xact_lock(v_user, 'connection', v_connection_id)");
    expect(wrappers.at(-1)).toContain('RETURN public.sync_upsert_connection__pre_claim_20261211(payload);');
  });
});
