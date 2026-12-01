import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

const migrationPath = 'supabase/migrations/20261201018000_connection_tombstone_insert_guard.sql';
const regressionPath = 'supabase/tests/database/connection-tombstone-insert-guard.sql';
const read = (relative: string): string => fs.readFileSync(path.join(process.cwd(), relative), 'utf8');
const md5 = (text: string): string => createHash('md5').update(text.replace(/\r\n/g, '\n')).digest('hex');
function functionBody(sql: string, name: string): string {
  const pattern = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([^;]*?\\bAS\\s+(\\$[A-Za-z0-9_]*\\$)([\\s\\S]*?)\\1\\s*;`, 'gi');
  const matches = [...sql.matchAll(pattern)];
  expect(matches.length, `${name} explicit definition`).toBeGreaterThan(0);
  return matches[matches.length - 1][2].replace(/\r\n/g, '\n');
}

describe('connection permanent tombstone insert guard and bounded batch contract', () => {
  it('preserves the current soft-delete UPDATE trigger and scopes the recorder privilege repair', () => {
    const migration = read(migrationPath);
    expect(migration).not.toMatch(/DROP TRIGGER[^;]*\btrg_prevent_connection_resurrection\b/i);
    expect(migration).not.toMatch(/CREATE OR REPLACE FUNCTION public\.(?:prevent_soft_deleted_row_resurrection|prevent_tombstoned_connection_writes)\(/i);
    expect(migration).toMatch(/7c2379ec42612b40d67ef36dd6f31951/);
    expect(migration).toMatch(/tgname = 'trg_prevent_connection_resurrection'/);
    expect(migration).toMatch(/tgtype = 19/);
    const recorder = functionBody(migration, 'record_connection_tombstone');
    expect(md5(recorder)).toBe('db47ff893b78dbbfebe47238e293f4df');
    expect(recorder).toMatch(/NOT EXISTS \(SELECT 1 FROM public\.projects p WHERE p\.id = OLD\.project_id\)/);
    expect(migration).toMatch(/REVOKE ALL ON FUNCTION public\.record_connection_tombstone\(\) FROM PUBLIC, anon, authenticated, service_role/);
    expect(migration).not.toMatch(/GRANT[^;]*UPDATE[^;]*ON public\.connection_tombstones/i);
  });

  it('adds an RLS-independent global-ID tombstone fence without trusting caller settings', () => {
    const migration = read(migrationPath);
    const body = functionBody(migration, 'prevent_connection_permanent_id_reuse');
    expect(migration).toMatch(/SECURITY DEFINER\s+VOLATILE\s+SET search_path = pg_catalog, pg_temp/);
    expect(body).toMatch(/ct\.connection_id = NEW\.id/);
    expect(body).not.toMatch(/ct\.project_id\s*=/);
    expect(body).not.toMatch(/current_setting|set_config|pg_trigger_depth/);
    expect(body).toMatch(/RETURN NULL/);
    expect(body).toMatch(/PERFORM existing\.id FROM public\.connections existing[\s\S]*FOR KEY SHARE NOWAIT/);
    expect(body.indexOf('FOR KEY SHARE NOWAIT')).toBeLessThan(body.indexOf('FROM public.connection_tombstones'));
    expect(md5(body)).toBe('d0c70db0e3cfe140c9546c396ea57911');
    expect(migration).toMatch(/BEFORE INSERT ON public\.connections/);
    expect(migration).toMatch(/REVOKE ALL ON FUNCTION public\.prevent_connection_permanent_id_reuse\(\) FROM PUBLIC, anon, authenticated, service_role/);
  });

  it('restores the precise historical bounded owner-only batch body', () => {
    const migration = read(migrationPath);
    const boundedSource = read('supabase/migrations/20260716001900_bounded_authenticated_rpc_inputs.sql');
    const body = functionBody(migration, 'batch_get_tombstones');
    expect(body).toBe(functionBody(boundedSource, 'batch_get_tombstones'));
    expect(md5(body)).toBe('a3a2696028e9b5824ca36b3850c26ab5');
    expect(body).toMatch(/cardinality\(COALESCE\(p_project_ids, ARRAY\[\]::UUID\[\]\)\) > v_max_project_ids/);
    expect(body.match(/p\.owner_id = v_user_id/g)).toHaveLength(2);
    expect(body).toMatch(/v_max_project_ids CONSTANT INTEGER := 100/);
    expect(migration).toMatch(/2f23c8ed2aefa5e61163039601032d73/);
  });

  it('keeps real behavioral SQL for delete/insert/upsert/RLS-hidden IDs and cap boundaries', () => {
    const regression = read(regressionPath);
    for (const scenario of ['delete-then-same-id-insert', 'same-id-other-owned-project',
      'foreign-hidden-tombstone-id-insert', 'insert-on-conflict-tombstone',
      'existing-soft-delete-update-guard', 'id-change-to-permanent-tombstone',
      'batch-strict-owner', 'batch-exact-100', 'batch-101-cap', 'batch-multidimensional-cap']) {
      expect(regression).toMatch(new RegExp(`'${scenario}'`));
    }
    expect(regression).toMatch(/SET LOCAL ROLE authenticated/);
    expect(regression).toMatch(/DELETE FROM public\.connections/);
    expect(regression).toMatch(/CONNECTION_TOMBSTONE_INSERT_GUARD_FAILED/);
  });

  it('installs the same final permanent ID fence and bounded batch body in fresh-init', () => {
    const migration = read(migrationPath);
    const init = read('scripts/init-supabase.sql');
    for (const name of ['prevent_connection_permanent_id_reuse', 'record_connection_tombstone', 'batch_get_tombstones']) {
      expect(functionBody(init, name)).toBe(functionBody(migration, name));
    }
  });
});
