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
  it('applies the shipped Focus receipt upgrades to fresh databases in order', () => {
    const wrapper = read('init-supabase-checked.sql');
    const archive = '../supabase/migrations/archive/remote-ledger-widget-focus-20261225/';
    const receiptUpgrades = [
      '20261217132257_widget_focus_action_receipt_atomicity.sql',
      '20261218063352_20261217150000_widget_focus_action_transaction_boundary.sql',
      '20261218063354_20261218120000_widget_focus_action_task_actionability.sql',
      '20261220024859_widget_focus_action_wait_expected_minutes.sql',
      '20261222192232_widget_action_canonical_ack.sql',
      '20261222234440_widget_focus_action_session_identity_fence.sql',
      '20261225084200_widget_focus_receipt_scope_proof.sql',
    ];
    const includes = wrapper.split('\n').filter(line => line.startsWith('\\ir ')).map(line => line.slice(4));
    const firstUpgrade = includes.indexOf(archive + receiptUpgrades[0]);
    expect(firstUpgrade).toBeGreaterThan(includes.indexOf('init-supabase.sql'));
    expect(includes.slice(firstUpgrade, firstUpgrade + receiptUpgrades.length))
      .toEqual(receiptUpgrades.map(file => archive + file));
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
