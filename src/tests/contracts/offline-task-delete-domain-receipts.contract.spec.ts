import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
const migrationPath = 'supabase/migrations/20261206040000_offline_task_delete_domain_receipts.sql';
const read = (name: string) => fs.readFileSync(path.join(process.cwd(), name), 'utf8').replace(/\r\n/g, '\n');

describe('offline task delete domain receipts forward contract', () => {
  it('keeps fresh initialization byte-equivalent to the forward migration', () => {
    const init = read('scripts/init-supabase.sql');
    const marker = '-- Source migration 20261206040000_offline_task_delete_domain_receipts.sql\n';
    expect(init.slice(init.lastIndexOf(marker) + marker.length)).toBe(read(migrationPath));
  });
  it('binds both reviewed sources and rejects unknown preimages and altered postimages', () => {
    const sql = read(migrationPath);
    expect(sql).toContain('154324450286d264ddce4a52c4d2c97b');
    expect(sql).toContain('a6e7dfa78fe6762e8aef7f47ba5151fe');
    expect(sql).toContain('unreviewed domain apply preimage');
    expect(sql).toContain('unreviewed domain apply postimage');
    expect(sql).toContain('patch anchors are not unique');
    expect(sql).toContain('receipt_guard := replace(receipt_guard');
  });
  it('forwards a task baseline map and requires an explicit complete deletion receipt', () => {
    const sql = read(migrationPath);
    expect(sql).toContain("''base_updated_at_map'',jsonb_build_object(NEW.entity_id::text,NULLIF(NEW.base_updated_at,''''))");
    expect(sql).toContain("jsonb_typeof(domain_result->'skipped_ids') IS DISTINCT FROM 'array'");
    expect(sql).toContain("domain_result->'skipped_ids' IS DISTINCT FROM '[]'::jsonb");
    expect(sql).toContain("domain_status := 'reconciliation-pending'");
    expect(sql).toContain("'rawRpcResult', domain_result");
  });
  it('preserves helper ACL and does not reinsert or replay stored commands', () => {
    const sql = read(migrationPath);
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC, anon, authenticated');
    expect(sql).toContain('TO service_role');
    expect(sql).not.toMatch(/(?:DELETE FROM|UPDATE|INSERT INTO) public\.sync_command_log/i);
    expect(sql).not.toContain('DROP TRIGGER');
  });
});
