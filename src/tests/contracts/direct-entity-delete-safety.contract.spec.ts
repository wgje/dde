import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const initPath = path.join(process.cwd(), 'scripts', 'init-supabase.sql');
const migrationPath = path.join(
  process.cwd(),
  'supabase',
  'migrations',
  '20261130110000_revoke_direct_task_project_delete.sql',
);

const requiredStatements = [
  'DROP POLICY IF EXISTS "owner delete" ON public.projects;',
  'DROP POLICY IF EXISTS "tasks owner delete" ON public.tasks;',
  'REVOKE DELETE ON TABLE public.projects, public.tasks FROM PUBLIC, anon, authenticated;',
];

describe('direct entity delete safety', () => {
  it('keeps the fresh-init terminal state fail-closed for task/project DELETE', () => {
    const sql = fs.readFileSync(initPath, 'utf8');
    const marker = '-- FINAL CONVERGENCE: deny direct hard-delete of attachment-bearing entities';
    const terminal = sql.slice(sql.lastIndexOf(marker));
    for (const statement of requiredStatements) expect(terminal).toContain(statement);
    expect(terminal).not.toContain('GRANT DELETE');
  });

  it('ships the same fail-closed postcondition as a forward migration', () => {
    const migration = fs.readFileSync(migrationPath, 'utf8');
    for (const statement of requiredStatements) expect(migration).toContain(statement);
    expect(migration).not.toContain('GRANT DELETE');
  });
});
