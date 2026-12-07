import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const source = readFileSync('supabase/migrations/20261207110000_task_structure_keep_children_manifest.sql', 'utf8');
describe('structural migration existing-function admission', () => {
  it('checks exact function fingerprints and metadata before replacing an existing signature', () => {
    const gate = source.indexOf('DO $structure_function_preimages$');
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(gate).toBeLessThan(source.indexOf('CREATE OR REPLACE FUNCTION public.prevent_soft_deleted_row_resurrection'));
    const body = source.slice(gate, source.indexOf('$structure_function_preimages$;', gate));
    for (const marker of ['pg_catalog.md5', 'proowner', 'prosecdef', 'proconfig', 'provolatile', 'aclexplode', 'has_function_privilege', 'unreviewed task structure function']) {
      expect(body).toContain(marker);
    }
    const functions = [...source.matchAll(/CREATE OR REPLACE FUNCTION public\.(\w+)\([\s\S]*?AS \$function\$([\s\S]*?)\$function\$;/g)]
      .filter(match => match[1] !== 'prevent_soft_deleted_row_resurrection');
    expect(functions).toHaveLength(8);
    for (const match of functions) {
      expect(body).toContain(match[1]);
      expect(body).toContain(createHash('md5').update(match[2].replaceAll('\r\n', '\n')).digest('hex'));
    }
    expect(source).not.toContain('DROP FUNCTION IF EXISTS public.task_structure_validate_members');
  });
  it('keeps the complete structural installation in one bounded transaction', () => {
    expect(source).toMatch(/^BEGIN;/);
    expect(source).toContain("SET LOCAL lock_timeout = '5s'");
    expect(source).toContain("SET LOCAL statement_timeout = '60s'");
    expect(source.trim()).toMatch(/COMMIT;$/);
  });
});