import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
const migrationPath = 'supabase/migrations/20261206040000_offline_task_delete_domain_receipts.sql';
const read = (name: string) => fs.readFileSync(path.join(process.cwd(), name), 'utf8').replace(/\r\n/g, '\n');

describe('offline task delete domain receipts forward contract', () => {
  it('keeps fresh initialization byte-equivalent to the forward migration', () => {
    const init = read('scripts/init-supabase.sql');
    const marker = '-- Source migration 20261206040000_offline_task_delete_domain_receipts.sql\n';
    const start = init.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const contentStart = start + marker.length;
    const next = init.indexOf('-- Source migration ', contentStart);
    expect(next).toBeGreaterThan(contentStart);
    expect(init.slice(contentStart, next).trimEnd()).toBe(read(migrationPath).trimEnd());
  });
  it('binds formatted and compact preimages and no-ops only reviewed postimages', () => {
    const sql = read(migrationPath);
    expect(sql).toContain('154324450286d264ddce4a52c4d2c97b');
    expect(sql).toContain('6b48a1e4fd5e022df00c82f6aa00c6ee');
    expect(sql).toContain('a6e7dfa78fe6762e8aef7f47ba5151fe');
    const noOpPostimages = sql.match(/IF body_hash IN \(([^)]*)\)/s)?.[1] ?? '';
    expect(noOpPostimages).toContain('d308f517497e753e3240d203a7d27ce3');
    expect(noOpPostimages).toContain('a302d3c48f38986a18b3a2a9ab9daf79');
    expect(noOpPostimages).toContain('771ff983a7688722a7503f8ff00a04b2');
    expect(noOpPostimages).not.toContain('a6e7dfa78fe6762e8aef7f47ba5151fe');
    expect(sql).toContain("IF body_hash NOT IN ('a6e7dfa78fe6762e8aef7f47ba5151fe','154324450286d264ddce4a52c4d2c97b','6b48a1e4fd5e022df00c82f6aa00c6ee')");
    expect(sql).toContain("IF body_hash = 'a6e7dfa78fe6762e8aef7f47ba5151fe' THEN");
    expect(sql).not.toContain('historical domain apply core lacks task-delete receipt guard');
    expect(sql).toContain("expected_postimage := '771ff983a7688722a7503f8ff00a04b2'");
    expect(sql).toContain("expected_postimage := 'd308f517497e753e3240d203a7d27ce3'");
    expect(sql).toContain("expected_postimage := 'a302d3c48f38986a18b3a2a9ab9daf79'");
    expect(sql).toContain('unreviewed domain apply preimage');
    expect(sql).toContain('domain apply post-patch hash mismatch');
    expect(sql).toContain('patch anchors are not unique');
    expect(sql).toContain('receipt_guard := replace(receipt_guard');
  });
  it('derives the formatted a6e7 postimage from the exact guard and spaced anchors', () => {
    const init = read('scripts/init-supabase.sql');
    const sql = read(migrationPath);
    const marker = 'CREATE OR REPLACE FUNCTION public.sync_apply_command_domain_tables()';
    let cursor = -1;
    let formatted: string | undefined;
    while ((cursor = init.indexOf(marker, cursor + 1)) >= 0) {
      const bodyStart = init.indexOf('AS $$', cursor) + 'AS $$'.length;
      const bodyEnd = init.indexOf('$$;', bodyStart);
      const candidate = init.slice(bodyStart, bodyEnd);
      if (createHash('md5').update(candidate).digest('hex') === 'a6e7dfa78fe6762e8aef7f47ba5151fe') {
        formatted = candidate;
        break;
      }
    }
    if (!formatted) throw new Error('formatted a6e7 domain body missing');
    const guardStart = sql.indexOf('receipt_guard text := $guard$') + 'receipt_guard text := $guard$'.length;
    const guardEnd = sql.indexOf('$guard$;', guardStart);
    const guard = sql.slice(guardStart, guardEnd);
    const baselineAnchor = "          'base_updated_at', NEW.base_updated_at,\n          'project_id', COALESCE(";
    const baselineReplacement = "          'base_updated_at', NEW.base_updated_at,\n          'base_updated_at_map', jsonb_build_object(NEW.entity_id::text, NULLIF(NEW.base_updated_at, '')),\n          'project_id', COALESCE(";
    const receiptAnchor = "      domain_status := COALESCE(domain_result->>'status', 'unknown');";
    let finalBody = formatted.split(baselineAnchor).join(baselineReplacement);
    finalBody = finalBody.split(receiptAnchor).join(receiptAnchor + guard);
    expect(formatted.length).toBe(8754);
    expect(finalBody.length).toBe(9685);
    expect(createHash('md5').update(finalBody).digest('hex')).toBe('771ff983a7688722a7503f8ff00a04b2');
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
