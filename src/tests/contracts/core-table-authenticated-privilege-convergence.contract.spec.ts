import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const initPath = path.join(process.cwd(), 'scripts', 'init-supabase.sql');
const migrationPath = path.join(
  process.cwd(),
  'supabase',
  'migrations',
  '20261130130000_core_table_authenticated_privilege_convergence.sql',
);
const tables = [
  'public.black_box_entries',
  'public.connection_tombstones',
  'public.connections',
  'public.projects',
  'public.task_tombstones',
  'public.tasks',
  'public.user_preferences',
];

function expectLeastPrivilege(source: string): void {
  expect(source).toContain('REVOKE ALL ON TABLE');
  expect(source).toContain('FROM PUBLIC, anon, authenticated;');
  for (const table of tables) expect(source).toContain(table);
  expect(source).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.projects, public.tasks TO authenticated;');
  expect(source).toContain('GRANT SELECT, INSERT ON TABLE');
  expect(source).not.toMatch(/GRANT\s+ALL\s+ON\s+TABLE[^;]*\bTO\s+authenticated/i);
}

describe('core authenticated table privilege convergence', () => {
  it('fresh-init revokes historical broad privileges then grants required DML only', () => {
    const sql = fs.readFileSync(initPath, 'utf8');
    const marker = '-- Rebuild core table grants from zero';
    const terminal = sql.slice(sql.lastIndexOf(marker));
    expectLeastPrivilege(terminal);
  });

  it('forward migration converges stale production ACLs idempotently', () => {
    expectLeastPrivilege(fs.readFileSync(migrationPath, 'utf8'));
  });
});
