import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migrationPath = 'supabase/migrations/20261129160000_sync_upsert_project_stale_noop.sql';
const migration = readFileSync(migrationPath, 'utf8');
const readText = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const projectBody = (source: string): string => {
  const match = source.match(/CREATE OR REPLACE FUNCTION public\.sync_upsert_project\(payload JSONB\)[\s\S]*?AS \$\$([\s\S]*?)\$\$;/);
  if (!match) throw new Error('Project source implementation is absent');
  return match[1];
};
const hash = (source: string): string => createHash('md5').update(source).digest('hex');

describe('Project stale no-op forward migration', () => {
  it('supports reviewed production, historical-private and init-private sources without relaxing drift checks', () => {
    const history = projectBody(readText('supabase/migrations/20260515100000_sync_rpc_stale_write_protection.sql'));
    const production = history.split('\n').filter(line => !(
      line.includes('--') && (line.includes('payload') || line.includes('alive'))
    )).join('\n');
    const freshInit = projectBody(readText('scripts/init-supabase.sql'));
    expect(hash(production)).toBe('0deb49ab6bc849ed4a83db07ed53823c');
    expect(hash(history)).toBe('10fd372c190c5e3ce0be00791d4c482c');
    expect(hash(freshInit)).toBe('cf673b7a56747c874c16644f5791e447');
    for (const body of [production, history, freshInit]) {
      expect(migration).toContain(hash(body));
      expect(migration).toContain(hash(body.replace(/\n/g, '\r\n')));
    }
    expect(migration.indexOf('v_expected_patched_md5 IS NULL')).toBeLessThan(migration.indexOf('EXECUTE v_patched_definition;'));
    expect(migration).toContain('project stale-noop migration wrapper drift');
  });

  it('inserts a deterministic conflict return before the existing entity-write branch', () => {
    expect(migration).toContain("v_marker constant text := '  IF v_existing_updated IS NULL THEN';");
    expect(migration).toContain("'      ''status'', ''remote-newer'','");
    expect(migration).toContain("'      ''remote_updated_at'', v_existing_updated,'");
    expect(migration).toContain("'      ''reason'', ''stale_project_payload'','");
    expect(migration).toContain("'    RETURN v_result;'");
    expect(migration).toContain('pg_catalog.replace(v_body, v_marker, v_guard || v_marker)');
    expect(migration).toContain('v_skew_grace CONSTANT INTERVAL := INTERVAL');
    expect(migration).toContain("''1 second''");
  });

  it('makes inserted line endings explicit and verifies body and security metadata after replacement', () => {
    expect(migration).toContain('pg_catalog.array_to_string(ARRAY[');
    expect(migration).toContain('], pg_catalog.chr(10)) || pg_catalog.chr(10)');
    expect(migration).toContain('pg_catalog.md5(v_patched_body) <> v_expected_patched_md5');
    for (const column of ['proowner', 'proacl', 'proconfig', 'prosecdef']) {
      expect(migration).toContain(`v_after.${column} IS DISTINCT FROM v_original.${column}`);
    }
    expect(migration).toContain('project stale-noop changed the public replay wrapper');
    expect(migration).not.toMatch(/\b(?:GRANT|REVOKE|ALTER\s+TABLE|POLICY)\b/i);
    expect(migration).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\s+(?:INTO\s+|TABLE\s+)?auth\.users\b/i);
  });
});
