import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
const migrationPath = 'supabase/migrations/20261205032000_routine_completion_event_identity_guard.sql';
const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');
describe('routine completion event identity convergence', () => {
  it('verifies immutable identity before acknowledging an event ID collision', () => {
    const sql = read(migrationPath);
    const collision = sql.slice(sql.indexOf('ON CONFLICT (id) DO NOTHING;'));
    for (const comparison of ['v_existing.user_id IS DISTINCT FROM v_user', 'v_existing.routine_id IS DISTINCT FROM v_routine_id', 'v_existing.date_key IS DISTINCT FROM v_date_key']) expect(collision).toContain(comparison);
    expect(collision.indexOf('routine_completion_identity_conflict')).toBeLessThan(collision.indexOf("'idempotent-replay'"));
    expect(sql).toContain('FOR SHARE');
    expect(sql).toContain("'quarantined', 'routine_completion_identity_conflict'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION');
    expect(sql).not.toMatch(/DELETE FROM|TRUNCATE|GRANT EXECUTE/i);
  });
  it('applies the forward migration after the immutable fresh initialization', () => {
    const sql = read('scripts/init-supabase-checked.sql');
    expect(sql).toContain('\\ir ../' + migrationPath);
    expect(sql.indexOf('\\ir init-supabase.sql')).toBeLessThan(sql.indexOf('\\ir ../' + migrationPath));
  });
  it('keeps the two-owner SQL regression synthetic and rollback-only', () => {
    const sql = read('supabase/tests/database/routine-completion-identity-regression.sql');
    for (const assertion of ['WRONG_SUCCESS_DIFFERENT_ROUTINE', 'WRONG_SUCCESS_DIFFERENT_DATE', 'WRONG_SUCCESS_DIFFERENT_OWNER', 'aggregate corrupted', 'missing rejection receipts']) expect(sql).toContain(assertion);
    expect(sql).toContain('SET LOCAL ROLE authenticated');
    expect(sql.trimEnd().endsWith('ROLLBACK;')).toBe(true);
  });
});
