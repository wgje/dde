import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string): string => fs.readFileSync(path.join(process.cwd(), file), 'utf8').replace(/\r\n/g, '\n');
const migration = read('supabase/migrations/20261201024000_read_surface_acl_convergence.sql');
const behavior = read('supabase/tests/database/read-surface-acl-convergence.sql');
const preconditions = read('supabase/tests/database/read-surface-acl-convergence-preconditions.sql');
const storage = read('supabase/tests/database/storage-policy-access-matrix.sql');

// Independently reviewed live prosrc hashes, not pg_get_functiondef hashes.
const retiredSources = [
  ['public.get_all_projects_data(timestamp with time zone)', '3b34ff4ea16f18368db82326a0c491c9'],
  ['public.get_dashboard_stats()', '7eae9278c968dda305b9ec5396af45fa'],
  ['public.get_projects_list(integer,integer)', '00a9c7aaf2936e88d4a70393b4ed61d0'],
  ['public.get_user_projects_meta(timestamp with time zone)', 'a6c4644c8f593a84043174f9c5af001b'],
] as const;

describe('read surface ACL convergence artifact contract', () => {
  it('binds precisely the four reviewed postgres INVOKER function sources', () => {
    const reviewed = [...migration.matchAll(/\('(public\.[^']+)','([0-9a-f]{32})','(?:empty|catalog-public)'\)/g)]
      .map(match => [match[1], match[2]]);
    expect(reviewed).toEqual(retiredSources);
    expect(migration).toMatch(/source\.proowner<>postgres_oid OR source\.prosecdef/);
    expect(migration).toMatch(/md5\(pg_catalog\.replace\(source\.prosrc,E'\\r\\n',E'\\n'\)\)/);
    expect(migration).toMatch(/source\.proconfig IS DISTINCT FROM ARRAY\['search_path=""'\]/);
    expect(migration).toMatch(/source\.proconfig IS DISTINCT FROM ARRAY\['search_path=pg_catalog, public'\]/);
    const revoked = [...migration.matchAll(/REVOKE EXECUTE ON FUNCTION ([^\n]+)\s+FROM PUBLIC, anon, authenticated, service_role;/g)]
      .map(match => match[1]);
    expect(revoked).toEqual(retiredSources.map(([signature]) => signature));
  });

  it('is one atomic metadata-only statement with the exact owner-policy gate', () => {
    const statements = migration.replace(/^--.*$/gm, '').trim();
    expect(statements.startsWith('DO $read_surface_acl$')).toBe(true);
    expect(statements.endsWith('$read_surface_acl$;')).toBe(true);
    expect(migration).not.toMatch(/^\s*(?:BEGIN|COMMIT|ROLLBACK)\s*;/m);
    expect(migration).not.toMatch(/\b(?:CREATE OR REPLACE FUNCTION|ALTER FUNCTION|CREATE POLICY|ALTER POLICY|DROP POLICY)\b/i);
    expect(migration).not.toMatch(/^\s*(?:INSERT INTO|UPDATE|DELETE FROM)\b/m);
    expect(migration).toMatch(/FROM pg_catalog\.pg_policy p WHERE p\.polrelid=audit_oid\)<>1/);
    expect(migration).toMatch(/p\.polroles=ARRAY\[authenticated_oid\]::oid\[\]/);
    expect(migration).toMatch(/p\.polname='sync_operation_log_owner_select' AND p\.polcmd='r'/);
    expect(migration).toMatch(/p\.polpermissive/);
    expect(migration).toMatch(/pg_catalog\.pg_get_expr\(p\.polqual,p\.polrelid\)='\(user_id = \( SELECT auth\.uid\(\) AS uid\)\)'/);
    expect(migration).toMatch(/p\.polwithcheck IS NULL/);
    const grants = migration.match(/^\s*GRANT [^;]+;/gm);
    expect(grants?.map(grant => grant.trim())).toEqual(['GRANT SELECT ON TABLE public.sync_operation_log TO authenticated;']);
    for (const scope of ['functions', 'table', 'policies', 'triggers', 'other_table_acl']) {
      expect(migration).toMatch(new RegExp(`${scope}_after IS DISTINCT FROM ${scope}_before`));
    }
  });

  it('binds the synthetic production preimage to reviewed historical function bytes', () => {
    const historical = read('supabase/migrations/20260404062520_20260404103000_projects_soft_delete_alignment.sql');
    const fixture = /-- BEGIN reviewed production preimage\n([\s\S]*?)-- END reviewed production preimage/.exec(preconditions)?.[1];
    expect(fixture, 'fresh init is not the reviewed production preimage').toBeDefined();
    for (const [signature] of retiredSources) {
      const name = signature.slice('public.'.length, signature.indexOf('('));
      const source = historical.match(new RegExp(String.raw`CREATE OR REPLACE FUNCTION public\.${name}\([\s\S]*?\n\$\$;`))?.[0];
      expect(source).toBeDefined();
      expect(fixture).toContain(source);
    }
    for (const signature of ['public.get_all_projects_data(timestamptz)', 'public.get_dashboard_stats()', 'public.get_projects_list(integer,integer)']) {
      expect(fixture).toContain(`ALTER FUNCTION ${signature} SECURITY INVOKER STABLE;`);
    }
    expect(fixture).toContain('ALTER TABLE public.sync_operation_log NO FORCE ROW LEVEL SECURITY;');
    expect(preconditions.indexOf('-- BEGIN reviewed production preimage')).toBeLessThan(preconditions.indexOf('-- Represent the exposed production preimage'));
    expect(preconditions.trimEnd().endsWith('ROLLBACK;')).toBe(true);
  });

  it('executes this actual statement for unsafe-policy/source rollback and idempotency tests', () => {
    const embedded = /\$candidate_024\$([\s\S]*?)\$candidate_024\$/.exec(preconditions);
    expect(embedded?.[1], 'SQL negative cases must execute the shipped migration verbatim').toBe(migration);
    expect(preconditions).toMatch(/EXECUTE actual_source;/);
    expect(preconditions).toMatch(/after_catalog=before_catalog/);
    for (const label of [
      'unsafe-owner-select-policy-rejected-without-partial-acl',
      'extra-permissive-select-policy-rejected-without-partial-acl',
      'owner-policy-role-drift-rejected-without-partial-acl',
      'unexpected-audit-write-grant-rejected-without-partial-acl',
      'unknown-function-body-rejected-without-partial-acl',
      'actual-migration-is-idempotent',
    ]) expect(preconditions).toMatch(new RegExp(`'${label}'`));
    expect(preconditions).toMatch(/READ_SURFACE_ACL_PRECONDITION_FAILED/);
    expect(preconditions.trimEnd().endsWith('ROLLBACK;')).toBe(true);
  });

  it('ships actual role/RPC/table regressions including owner evidence and foreign isolation', () => {
    for (const [signature] of retiredSources) {
      const name = signature.slice('public.'.length, signature.indexOf('('));
      expect(behavior).toMatch(new RegExp(`SELECT to_jsonb\\(public\\.${name}\\(`));
    }
    for (const actor of ['authenticated', 'anon', 'service_role']) expect(behavior).toMatch(new RegExp(`'${actor}'`));
    for (const label of ['owner-can-export-original-audit-evidence', 'foreign-cannot-read-owner-audit',
      'foreign-owner-can-read-own-audit', 'authenticated-no-sub-cannot-read-audit', 'anon-audit-select-denied',
      'owner-audit-insert-denied', 'owner-audit-update-denied', 'owner-audit-delete-denied',
      'owner-audit-content-survives-denied-mutations']) expect(behavior).toMatch(new RegExp(`'${label}'`));
    expect(behavior).toMatch(/EXECUTE query INTO value/);
    expect(behavior).toMatch(/READ_SURFACE_ACL_REGRESSION_FAILED/);
    expect(behavior).not.toMatch(/CREATE OR REPLACE FUNCTION public\.|ALTER POLICY|DISABLE ROW LEVEL SECURITY/);
    expect(behavior.trimEnd().endsWith('ROLLBACK;')).toBe(true);
  });

  it('allows only service no-sub denial or false and retains strict anonymous helper denial', () => {
    const optionalCases = [...storage.matchAll(/PERFORM pg_temp\.storage_check\('helper','(service-[^']+)','service_role',NULL,\s*[^\n]+,'\{"deniedOrFalse":true\}'\);/g)]
      .map(match => match[1]);
    expect(optionalCases).toEqual(['service-upload-helper-no-sub-fails-closed', 'service-delete-helper-no-sub-fails-closed']);
    expect(storage.match(/\{"deniedOrFalse":true\}/g)).toHaveLength(2);
    expect(storage).toMatch(/result->>'sqlState'='42501'/);
    expect(storage).toMatch(/result->'value'='false'::jsonb/);
    for (const helper of ['upload', 'delete']) {
      expect(storage).toMatch(new RegExp(`'anon-${helper}-helper-execute-denied','anon',NULL,[\\s\\S]*?'\\{"error":"42501"\\}'\\);`));
    }
  });
});
