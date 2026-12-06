import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const sql = readFileSync(path.join(process.cwd(), 'scripts/init-supabase.sql'), 'utf8');

describe('fresh initialization environment contract', () => {
  it('checks external Supabase prerequisites before writing application objects', () => {
    const start = sql.indexOf('DO $nanoflow_preflight$');
    const end = sql.indexOf('$nanoflow_preflight$;', start);
    expect(start).toBeGreaterThan(-1);
    const firstDdl = sql.indexOf('CREATE OR REPLACE FUNCTION update_updated_at_column()');
    expect(firstDdl).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(end).toBeLessThan(firstDdl);
    const preflight = sql.slice(start, end);
    for (const dependency of ['auth.uid()', 'auth.users', 'storage.objects', 'storage.buckets', 'storage.foldername(text)', 'vault.decrypted_secrets', 'anon', 'authenticated', 'service_role']) {
      expect(preflight).toContain(dependency);
    }
    expect(preflight).toContain('RAISE EXCEPTION');
    expect(preflight).not.toMatch(/CREATE\s+(?:ROLE|SCHEMA|FUNCTION|TABLE)/i);
  });

  it('treats personal-retention pg_cron scheduling as optional', () => {
    const names = sql.indexOf("WHERE jobname IN ('nanoflow-personal-retention', 'nanoflow-cron-log-retention')");
    expect(names).toBeGreaterThan(-1);
    const block = sql.slice(sql.lastIndexOf('DO $$', names), sql.indexOf('END $$;', names));
    const guard = block.indexOf("to_regclass('cron.job') IS NULL");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(block.indexOf('FOR v_job IN'));
    expect(block.slice(guard, block.indexOf('FOR v_job IN'))).toContain('RETURN;');
    expect(block).toContain('PERFORM cron.schedule(');
  });
});