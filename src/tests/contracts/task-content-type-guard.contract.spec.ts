import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sql = readFileSync('supabase/migrations/20261201025000_task_content_type_guard.sql', 'utf8');
const source = JSON.parse(readFileSync('src/tests/fixtures/task-content-type-guard.preimages.json', 'utf8')) as {
  sourceCatalogSha256: string;
  functions: Array<{ signature: string; sourceBodyMd5: string; body: string }>;
};
const md5 = (value: string) => createHash('md5').update(value).digest('hex');
const expected = [
  ['batch_upsert_tasks(jsonb[],uuid)', '3d4071d53696a83ada13cb285156bccd', '435c8fcee635e006b135a4c461c983ba'],
  ['sync_upsert_task__unguarded_20260628(jsonb)', '3f0cf3492d9676d43056af16c351894e', 'a663e46d0e8fe0e3133b192c8e63ac0f'],
] as const;
const patches = [...sql.matchAll(/v_old:=\$(content_patch_\d+)\$([\s\S]*?)\$\1\$;\s*v_new:=\$\1\$([\s\S]*?)\$\1\$;/g)];

describe('025 task content exact source convergence', () => {
  it.each(expected)('applies one narrow exact transform to %s with all other bytes preserved', (signature, preimage, postimage) => {
    const index = expected.findIndex(([name]) => name === signature);
    const fixture = source.functions[index];
    expect(fixture.signature).toBe(signature);
    expect(fixture.sourceBodyMd5).toBe(preimage);
    expect(md5(fixture.body)).toBe(preimage);
    expect(patches).toHaveLength(2);
    const [, , before, after] = patches[index];
    expect(fixture.body.split(before)).toHaveLength(2);
    const upgraded = fixture.body.replace(before, after);
    expect(md5(upgraded)).toBe(postimage);
    expect(upgraded.replace(after, before)).toBe(fixture.body);
    expect(sql).toContain(`md5(v_body)<>'${preimage}'`);
    expect(sql).toContain(`md5(v_body)<>'${postimage}'`);
  });

  it('requires private exact security metadata and refuses drift rather than regranting it', () => {
    expect((sql.match(/to_jsonb\(p\.\*\)-'prosrc'/g) ?? [])).toHaveLength(4);
    expect((sql.match(/p\.oid=v_oid AND a\.grantee<>p\.proowner/g) ?? [])).toHaveLength(2);
    expect((sql.match(/ARRAY\['search_path=pg_catalog, pg_temp'\]/g) ?? [])).toHaveLength(2);
    expect(sql).not.toMatch(/\b(?:GRANT|DROP FUNCTION|ALTER FUNCTION|CREATE OR REPLACE FUNCTION)\b/);
    expect(sql).not.toMatch(/UPDATE\s+(?:public\.)?sync_operation_log/i);
    expect(sql).not.toMatch(/CREATE OR REPLACE FUNCTION public\.sync_(?:resolve|rpc_replay|operation_log_fill)/);
  });

  it('leaves existing helper owner/protocol/LWW ordering and every intent branch untouched', () => {
    const helper = source.functions[1].body;
    const [, , before, after] = patches[1];
    const upgraded = helper.replace(before, after);
    const guard = upgraded.indexOf("IF (v_task ? 'content') AND jsonb_typeof");
    expect(guard).toBeGreaterThan(upgraded.indexOf("'project_not_owned'"));
    expect(guard).toBeGreaterThan(upgraded.indexOf("'client-version-rejected'"));
    expect(guard).toBeGreaterThan(upgraded.indexOf("'stale_task_payload'"));
    expect(guard).toBeLessThan(upgraded.indexOf('PERFORM public.batch_upsert_tasks'));
    const rejectedBranch = after.slice(0, after.indexOf("PERFORM set_config('app.operation_id'"));
    expect(rejectedBranch).not.toMatch(/INSERT INTO|UPDATE public\./);
    expect(rejectedBranch).toContain("'decision','preserve-local-operation'");
    const batch = source.functions[0].body.replace(patches[0][2], patches[0][3]);
    expect(batch).toMatch(/WHEN v_has_content THEN EXCLUDED\.content\s+ELSE existing\.content/);
    expect(batch).toContain("v_has_content AND jsonb_typeof(v_task->'content') IS DISTINCT FROM 'string'");
  });

  it('supplies runnable public RPC cases with actual row, receipt and replay assertions', () => {
    const behavioral = readFileSync('supabase/tests/database/task-content-type-guard.sql', 'utf8');
    expect(behavioral).toContain("set_config('role','authenticated',true)");
    expect(behavioral).toContain("ARRAY['task_full_upsert','task_text_update']");
    expect(behavioral).toMatch(/v_row IS DISTINCT FROM v_before/);
    expect(behavioral).toContain('installed an acknowledgement receipt');
    expect(behavioral).toContain('operation_id_payload_mismatch');
    expect(behavioral).toContain('explicit empty string did not clear');
    expect(behavioral.trimEnd().endsWith('ROLLBACK;')).toBe(true);
  });
});
