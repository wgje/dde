import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const initPath = 'scripts/init-supabase.sql';
const migrationPath = 'supabase/migrations/20261129140000_updated_at_trigger_deduplication.sql';
function read(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

describe('updated_at trigger deduplication', () => {
  it('keeps one canonical BEFORE UPDATE timestamp trigger per business table in fresh-init', () => {
    const init = read(initPath);
    for (const trigger of [
      'update_projects_updated_at', 'update_tasks_updated_at', 'update_connections_updated_at',
      'update_user_preferences_updated_at', 'update_black_box_entries_updated_at',
    ]) expect(init).toContain(`CREATE TRIGGER ${trigger}`);
    expect(init).not.toContain('CREATE TRIGGER set_updated_at');
    expect(init).not.toContain('CREATE TRIGGER trigger_black_box_updated_at');
  });

  it('preflights the canonical functions, drops only known duplicate trigger names, and writes no business rows', () => {
    const migration = read(migrationPath);
    for (const trigger of [
      'set_updated_at ON public.projects', 'set_updated_at ON public.tasks',
      'set_updated_at ON public.connections', 'set_updated_at ON public.user_preferences',
      'trigger_black_box_updated_at ON public.black_box_entries',
    ]) expect(migration).toContain(`DROP TRIGGER IF EXISTS ${trigger}`);
    expect(migration).toContain('expected five canonical updated_at triggers, found %');
    expect(migration).toContain('unexpected trigger implementation');
    expect(migration).toContain('duplicate updated_at trigger remains after deduplication');
    expect(migration).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\s+(?:INTO\s+)?public\.(?:projects|tasks|connections|user_preferences|black_box_entries)\b/i);
  });
});
