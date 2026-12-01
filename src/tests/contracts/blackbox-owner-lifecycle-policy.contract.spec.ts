import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string): string => fs.readFileSync(path.join(process.cwd(), file), 'utf8').replace(/\r\n/g, '\n');
const migration = read('supabase/migrations/20261201028000_blackbox_owner_lifecycle_policy.sql');
const behavior = read('supabase/tests/database/blackbox-owner-lifecycle-policy.sql');
interface PolicyShape { name: string; command: string; permissive: boolean; roles: string[]; using: string | null; check: string | null }
function policies(name: string): PolicyShape[] {
  const match = new RegExp(`${name} constant jsonb:='((?:[^']|'')*)'::jsonb;`).exec(migration);
  expect(match, `reviewed ${name} must be a literal set`).not.toBeNull();
  return JSON.parse(match![1].replace(/''/g, "'")) as PolicyShape[];
}

describe('Black Box owner lifecycle policy convergence', () => {
  it('binds complete production/fresh preimages and the complete owner-only postimage', () => {
    const production = policies('production_policies');
    const fresh = policies('fresh_policies');
    const final = policies('final_policies');
    expect(production.map(policy => policy.name)).toEqual([
      'black_box_delete_optimized', 'black_box_insert_optimized', 'black_box_select_optimized', 'black_box_update_optimized',
    ]);
    expect(production.find(policy => policy.command === 'r')?.using).toMatch(/ OR .*project_id/);
    expect(fresh.map(policy => policy.name)).toEqual([
      'black_box_delete_policy', 'black_box_insert_policy', 'black_box_select_policy', 'black_box_update_policy',
    ]);
    const owner = '(user_id = ( SELECT auth.uid() AS uid))';
    expect(final).toEqual([
      { name: 'black_box_owner_delete', command: 'd', permissive: true, roles: ['authenticated'], using: owner, check: null },
      { name: 'black_box_owner_insert', command: 'a', permissive: true, roles: ['authenticated'], using: null, check: owner },
      { name: 'black_box_owner_select', command: 'r', permissive: true, roles: ['authenticated'], using: owner, check: null },
      { name: 'black_box_owner_update', command: 'w', permissive: true, roles: ['authenticated'], using: owner, check: owner },
    ]);
  });

  it('requires exact owner/RLS/ACL before changing policy and preserves other metadata', () => {
    expect(migration).toMatch(/c\.relowner=postgres_oid AND c\.relrowsecurity AND c\.relforcerowsecurity/);
    expect(migration).toMatch(/authenticated=arwd\/postgres/);
    expect(migration).toMatch(/source_policies IS DISTINCT FROM production_policies[\s\S]*source_policies IS DISTINCT FROM fresh_policies/);
    expect(migration.indexOf('unreviewed policy source')).toBeLessThan(migration.indexOf('DROP POLICY %I'));
    expect(migration).toMatch(/table_after IS DISTINCT FROM table_before/);
    expect(migration).toMatch(/triggers_after IS DISTINCT FROM triggers_before/);
    expect(migration).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/m);
    expect(migration).not.toMatch(/^\s*(GRANT|REVOKE|INSERT INTO|UPDATE|DELETE FROM|ALTER FUNCTION)\b/m);
    expect(migration).not.toMatch(/CREATE OR REPLACE FUNCTION|DISABLE TRIGGER|DISABLE ROW LEVEL SECURITY/);
  });

  it('ships 26 actual-role counterexample, CRUD, owner-transfer and restore cases', () => {
    expect(behavior.match(/PERFORM pg_temp\.bb_assert\(/g)).toHaveLength(26);
    for (const label of ['owner-deleted-project-entry-remains-visible', 'project-owner-cannot-read-foreign-entry',
      'foreign-user-can-read-own-entry-linked-to-other-project', 'owner-update-in-deleted-project',
      'foreign-update-owner-entry-has-no-effect', 'foreign-delete-owner-entry-has-no-effect',
      'owner-cannot-transfer-user-id', 'owner-insert-into-deleted-project', 'foreign-cannot-insert-for-owner',
      'owner-delete-original-deleted-project-entry', 'owner-restore-original-id-from-export',
      'restored-original-content-and-owner-exact']) expect(behavior).toMatch(new RegExp(`'${label}'`));
    expect(behavior).toMatch(/jsonb_populate_record\(NULL::public\.black_box_entries/);
    expect(behavior).toMatch(/EXECUTE query INTO value/);
    expect(behavior).toMatch(/BLACKBOX_OWNER_LIFECYCLE_FAILED/);
    expect(behavior).not.toMatch(/CREATE OR REPLACE FUNCTION public\.|ALTER POLICY|DISABLE TRIGGER/);
    expect(behavior.trimEnd().endsWith('ROLLBACK;')).toBe(true);
  });
});
