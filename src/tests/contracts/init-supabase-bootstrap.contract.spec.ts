import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(path.join(process.cwd(), 'scripts', file), 'utf8');
describe('checked Supabase initialization entry point', () => {
  it('runs the prerequisite guard before the frozen application bootstrap and stops on error', () => {
    const wrapper = read('init-supabase-checked.sql');
    expect(wrapper).toContain('\\set ON_ERROR_STOP on');
    expect(wrapper.indexOf('\\ir init-supabase-preflight.sql')).toBeLessThan(wrapper.indexOf('\\ir init-supabase.sql'));
    expect(wrapper).not.toMatch(/CREATE|ALTER|DROP/);
  });
  it('rejects missing platform dependencies without fabricating Auth, Storage or Vault', () => {
    const preflight = read('init-supabase-preflight.sql');
    for (const dependency of ['auth.uid()', 'auth.users', 'storage.objects', 'storage.buckets', 'storage.foldername(text)', 'vault.decrypted_secrets', 'anon', 'authenticated', 'service_role']) expect(preflight).toContain(dependency);
    expect(preflight).toContain('RAISE EXCEPTION');
    expect(preflight).toContain('initialization refuses an existing NanoFlow application');
    expect(preflight.indexOf("to_regclass('public.projects')")).toBeLessThan(preflight.indexOf("to_regprocedure('auth.uid()')"));
    expect(preflight).not.toMatch(/CREATE\s+(?:ROLE|SCHEMA|FUNCTION|TABLE)/i);
    expect(read('init-supabase.sql')).not.toContain('DO $nanoflow_preflight$');
  });
});
