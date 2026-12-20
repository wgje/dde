import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

interface DeclarationReport { indeterminate: string[]; missing: string[]; present: string[] }
interface Coverage { analyzeFreshInitRpcDeclarationCoverage(source: string, names: string[]): DeclarationReport }
const require = createRequire(import.meta.url);
const coverage = require('../../../scripts/lib/supabase-rpc-function-coverage.cjs') as Coverage;
const init = readFileSync('scripts/init-supabase.sql', 'utf8');
const declaration = 'CREATE FUNCTION public.alpha() RETURNS void LANGUAGE sql AS $fn$ SELECT $fn$;';
const names = ['alpha', 'missing_rpc'];
const markers = '-- FINAL CONVERGENCE: 20261129120000 blackbox owner conflict fence\n'
  + '-- FINAL CONVERGENCE: 20261129130000 attachment object retirement protocol\n'
  + '-- FINAL CONVERGENCE: 20261129150000 Black Box stale upsert no-op\n'
  + '-- FINAL CONVERGENCE: 20261129160000 Project stale upsert no-op\n';
const approvedPatches = [
  { label: 'Black Box owner fence', tag: '$migration$', marker: '-- FINAL CONVERGENCE: 20261129120000 blackbox owner conflict fence', sha256: '7cb0d8c25e4a7a09216e2f3ce05715fd218ddd26ddfe3ab96e42eb5edbbecd10' },
  { label: 'attachment purge path', tag: '$purge_paths$', marker: '-- FINAL CONVERGENCE: 20261129130000 attachment object retirement protocol', sha256: '31748b4bd972958e569f34ba9b820fe33771523d3f225f10a280484f7f8261ac' },
  { label: 'Black Box stale no-op', tag: '$migration$', marker: '-- FINAL CONVERGENCE: 20261129150000 Black Box stale upsert no-op', sha256: '0bcdffea2f6ab80984025d1d2536fa133292ff7ce5466c2aa42c1ac1167ff928' },
  { label: 'Project stale no-op', tag: '$migration$', marker: '-- FINAL CONVERGENCE: 20261129160000 Project stale upsert no-op', sha256: '0daed60b68420fc46012f459f59a3d8017338d740bf9d26c1e67eeb2031b2908' },
  { label: 'offline task delete receipt boundary', tag: '$migration$', marker: '-- Source migration 20261206040000_offline_task_delete_domain_receipts.sql', sha256: 'a995b0c4eafd480ab22dee31f3a9ef31e760d7fb32a437e42d423e0b65ceca3e' },
  { label: 'manifest policy InitPlan only', tag: '$task_structure_manifest_policy_initplan$', marker: '-- 120_task_structure_manifest_policy_initplan', sha256: '10ac483f380a703d69c7c49125fd3dd5eb1619107d1aa7b4296ac17aba4aa21a' },
  { label: 'connection relation kind helper patch', tag: '$relation_kind_rpc$', marker: '-- Source migration 20261211010000_connection_relation_kind.sql', sha256: '6024aa833c2ca58effb68a8af9f44139dd39298c52d0f9cb43a4ede75475faa6' },
  { label: 'offline connection payload boundary patch', tag: '$offline_connection_domain_patch$', marker: '-- Source migration 20261211030000_offline_connection_domain_payload.sql', sha256: 'd0669458c4160f8d181994b297e558da23479057450f3d029c23b174a3ac3cfb' },
].map(patch => {
  const offset = init.indexOf(patch.marker);
  const start = init.indexOf(`DO ${patch.tag}`, offset);
  if (offset < 0 || start < 0) throw new Error(`missing reviewed DO block: ${patch.label}`);
  const bodyStart = start + 3 + patch.tag.length;
  const end = init.indexOf(patch.tag, bodyStart);
  if (end < 0) throw new Error(`unterminated reviewed DO block: ${patch.label}`);
  return { ...patch, body: init.slice(bodyStart, end), sql: init.slice(start, end + patch.tag.length + 1) };
});
function assertUnknown(sql: string): void {
  expect(coverage.analyzeFreshInitRpcDeclarationCoverage(sql, names)).toEqual({
    indeterminate: names, missing: [], present: [],
  });
}

describe('reviewed definition-only RPC SQL patches', () => {
  it.each(approvedPatches)('binds $label to the complete reviewed body bytes', patch => {
    expect(createHash('sha256').update(patch.body).digest('hex')).toBe(patch.sha256);
    expect(coverage.analyzeFreshInitRpcDeclarationCoverage(`${declaration}\n${patch.sql}`, names)).toEqual({
      indeterminate: [], missing: ['missing_rpc'], present: ['alpha'],
    });
  });
  it.each(approvedPatches)('rejects a changed $label body even with original review markers', patch => {
    assertUnknown(`${markers}${declaration}\n${patch.sql.replace('DECLARE', 'DECLARE\n  changed_source text;')}`);
  });
  it.each(approvedPatches)('rejects a byte-only hash mismatch in $label', patch => {
    assertUnknown(`${declaration}\n${patch.sql.replace('DECLARE', 'DECLARE\n-- new unreviewed comment')}`);
  });
  it.each(approvedPatches)('rejects appended dynamic EXECUTE inside $label', patch => {
    const closeWithSemicolon = `END;\n${patch.tag}`;
    const changed = patch.sql.includes(closeWithSemicolon)
      ? patch.sql.replace(closeWithSemicolon, `  EXECUTE unknown_definition;\n${closeWithSemicolon}`)
      : patch.sql.replace(`END\n${patch.tag}`, `  EXECUTE unknown_definition;\nEND\n${patch.tag}`);
    expect(changed).not.toBe(patch.sql);
    assertUnknown(`${declaration}\n${changed}`);
  });
  it.each(approvedPatches)('rejects an unreviewed procedural-language header for $label', patch => {
    assertUnknown(`${declaration}\n${patch.sql.replace('DO ', 'DO LANGUAGE plpgsql ')}`);
  });
  it.each(approvedPatches)('rejects different outer dollar delimiters for $label', patch => {
    assertUnknown(`${declaration}\n${patch.sql.replaceAll(patch.tag, '$unreviewed$')}`);
  });
  it.each(approvedPatches)('keeps explicit later DROP and RENAME effective after $label', patch => {
    const dropped = coverage.analyzeFreshInitRpcDeclarationCoverage(`${declaration}\n${patch.sql}\nDROP FUNCTION public.alpha();`, ['alpha']);
    expect(dropped).toEqual({ indeterminate: [], missing: ['alpha'], present: [] });
    const renamed = coverage.analyzeFreshInitRpcDeclarationCoverage(`${declaration}\n${patch.sql}\nALTER FUNCTION public.alpha() RENAME TO beta;`, ['alpha', 'beta']);
    expect(renamed).toEqual({ indeterminate: [], missing: ['alpha'], present: ['beta'] });
  });
  it.each(approvedPatches)('keeps earlier unrelated uncertainty after $label', patch => {
    assertUnknown(`${markers}${declaration}\nDO $rogue$ BEGIN EXECUTE unknown_definition; END $rogue$;\n${patch.sql}`);
  });
  it.each(approvedPatches)('keeps later unrelated uncertainty after $label', patch => {
    assertUnknown(`${markers}${declaration}\n${patch.sql}\nDO $rogue$ BEGIN EXECUTE unknown_definition; END $rogue$;`);
  });
  it('does not let review comment markers certify arbitrary dynamic SQL', () => {
    assertUnknown(`${markers}${declaration}\nDO $rogue$ BEGIN EXECUTE unknown_definition; END $rogue$;`);
  });
  it('does not grant authority to copied Black Box variable names', () => {
    assertUnknown(`${declaration}\nDO $rogue$ DECLARE v_oid oid; v_patched_definition text; BEGIN v_patched_definition := replace('x','x','y'); EXECUTE v_patched_definition; END $rogue$;`);
  });
  it('does not grant authority to copied attachment helper and variable names', () => {
    assertUnknown(`${declaration}\nDO $rogue$ DECLARE old_loop text; BEGIN PERFORM public.retire_attachment_objects_internal(); EXECUTE unknown_definition; END $rogue$;`);
  });
});
