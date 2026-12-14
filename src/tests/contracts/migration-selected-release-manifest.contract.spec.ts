import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const require = createRequire(import.meta.url);
const guard = require(path.join(root, 'scripts/validate-migration-dry-run-rollback.cjs'));
const read = (relative: string) => JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
const sha256 = (relative: string) => createHash('sha256').update(readFileSync(path.join(root, relative))).digest('hex');

type Migration = {
  order: number;
  version: string;
  name: string;
  path: string;
  sha256: string;
  transaction: 'explicit' | 'implicit-server-transaction';
  category: string;
};
type Assertion = { id: string; query?: string; source?: string; expect: unknown };
type Manifest = {
  format: string;
  releaseId: string;
  targetProjectRef: string;
  sourceGitSha: string | null;
  productionProof: boolean;
  productionWrites: number;
  baseLedger: { path: string; rowCount: number; maxVersion: string; canonicalRowsSha256: string; capturedAtUtc: string };
  execution: { method: string; broadDbPushAllowed: boolean; migrationRepairAllowed: boolean; requireFreshLedgerBeforeEachApply: boolean; requireReceiptAfterEachApply: boolean; recordReturnedIdentity: boolean };
  migrations: Migration[];
  preAssertions: Assertion[];
  postAssertions: Assertion[];
  edge: { deployAfterSql: boolean; deployBeforeWeb: boolean; functions: Array<{ slug: string; verifyJwt: boolean; source: string }>; sharedSources: string[]; requiredSecrets: Array<{ name: string; pattern: string; verification: string }>; postDeploySmoke: string[]; rollback: string };
  android: { requiredAfterEdge: boolean; rebuildFromSourceGitSha: boolean; candidateArtifact: string; candidateObservedSha256: string };
  rollback: Array<{ scope: string; policy: string }>;
  gates: { expectedGuardAfterPending: { unappliedHistorical: number; unappliedCurrent: number } };
};
type AliasManifest = {
  expectedProjectRef: string;
  aliases: Array<{ appliedAliases: Array<{ version: string; name: string }> }>;
  productionOnly?: unknown[];
  pendingLocalMigrations?: Array<{ version: string; name: string; reason: string }>;
};
type Ledger = { projectRef: string; rowCount: number; rows: Array<{ version: string; name: string }>; canonicalRowsSha256: string; capturedAtUtc: string; sourceGitSha: string };

const manifest = read('scripts/release-manifests/20261213-widget-hold.json') as Manifest;
const aliases = read('scripts/migration-version-alias-manifest.json') as AliasManifest;
const ledger = read('scripts/migration-ledger-snapshot.json') as Ledger;
const expectedSlugs = ['widget-bootstrap-ticket', 'widget-register', 'widget-summary', 'widget-focus-action', 'widget-black-box-action'];
const expectedVersions = ['20261213010000', '20261213020000', '20261213030000', '20261213040000', '20261213050000'];

function assertAssertions(items: Assertion[], label: string): void {
  expect(Array.isArray(items)).toBe(true);
  expect(items.length).toBeGreaterThan(0);
  expect(new Set(items.map(item => item.id)).size).toBe(items.length);
  for (const item of items) {
    expect(item.id).toMatch(/^[a-z0-9-]+$/);
    if (item.query !== undefined) expect(item.query.trim().length).toBeGreaterThan(0);
    if (item.source !== undefined) expect(item.source.trim().length).toBeGreaterThan(0);
    expect(item.query !== undefined || item.source !== undefined).toBe(true);
    expect(item).toHaveProperty('expect');
  }
}

function relativeImports(file: string): string[] {
  const source = readFileSync(path.join(root, file), 'utf8');
  return [...source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map(match => match[1]);
}

function resolveRelative(fromFile: string, spec: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
}

function ddlParamTypes(sql: string, name: string): string[] {
  const match = sql.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\(([\\s\\S]*?)\\)\\s*RETURNS`, 'i'));
  if (!match) throw new Error(`missing function definition: ${name}`);
  return match[1].split(',').map(part => part.trim()).filter(Boolean).map(part => {
    const type = part.replace(/\s+default\s+[\s\S]*$/i, '').trim().split(/\s+/).slice(1).join(' ').toLowerCase();
    return type === 'timestamptz' ? 'timestamp with time zone' : type;
  });
}

describe('selected Widget hold release manifest', () => {
  it('binds exactly the five reviewed source files in order at the historical source commit', () => {
    expect(manifest.format).toBe('NANOFLOW_SELECTED_RELEASE_V1');
    expect(manifest.releaseId).toBe('20261213-widget-hold');
    expect(manifest.targetProjectRef).toBe('fkhihclpghmmtbbywvoj');
    expect(manifest.migrations).toHaveLength(5);
    expect(manifest.migrations.map(item => item.version)).toEqual(expectedVersions);
    expect(manifest.migrations.map(item => item.order)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(manifest.migrations.map(item => item.path)).size).toBe(5);
    expect(new Set(manifest.migrations.map(item => item.name)).size).toBe(5);
    const sourceSha = manifest.sourceGitSha as string;
    for (const migration of manifest.migrations) {
      expect(migration.path).toBe(`supabase/migrations/${migration.version}_${migration.name}.sql`);
      expect(migration.sha256).toMatch(/^[A-F0-9]{64}$/);
      const historical = execFileSync('git', ['show', `${sourceSha}:${migration.path}`], { cwd: root });
      expect(createHash('sha256').update(historical).digest('hex')).toBe(migration.sha256.toLowerCase());
      const classification = guard.classifyMigration(historical.toString('utf8'));
      expect(classification.category).toBe(migration.transaction === 'explicit' ? 'explicit-transaction' : 'transaction-safe');
    }
  });

  it('keeps the source commit explicit and production proof closed', () => {
    expect(manifest.sourceGitSha).toMatch(/^[a-f0-9]{40}$/);
    const sourceSha = manifest.sourceGitSha as string;
    expect(execFileSync('git', ['cat-file', '-t', sourceSha], { cwd: root, encoding: 'utf8' }).trim()).toBe('commit');
    for (const migration of manifest.migrations) {
      const committed = execFileSync('git', ['show', `${sourceSha}:${migration.path}`], { cwd: root });
      expect(createHash('sha256').update(committed).digest('hex').toUpperCase()).toBe(migration.sha256);
    }
    expect(manifest.productionProof).toBe(false);
    expect(manifest.productionWrites).toBe(0);
    expect(manifest.execution).toEqual({
      method: 'selected-mcp-apply',
      broadDbPushAllowed: false,
      migrationRepairAllowed: false,
      requireFreshLedgerBeforeEachApply: true,
      requireReceiptAfterEachApply: true,
      recordReturnedIdentity: true,
    });
  });

  it('binds the base ledger and project identity', () => {
    expect(manifest.baseLedger.path).toBe('scripts/migration-ledger-snapshot.json');
    expect(manifest.baseLedger.rowCount).toBe(248);
    expect(manifest.baseLedger.maxVersion).toBe('20261212093854');
    expect(manifest.baseLedger.canonicalRowsSha256).toBe('75DE40B0974439A1C305F5D925B67D4A8D23EF78AA97F2B45A1FFA2D4BABFC19');
    expect(manifest.targetProjectRef).toBe(aliases.expectedProjectRef);
    expect(manifest.targetProjectRef).toBe(ledger.projectRef);
    expect(ledger.rowCount).toBe(manifest.baseLedger.rowCount);
    expect(ledger.canonicalRowsSha256).toBe(manifest.baseLedger.canonicalRowsSha256);
  });

  it('declares the five release migrations plus the retention follow-up as pending without aliasing history', () => {
    const expectedPending = [
      ...manifest.migrations.map(item => ({ version: item.version, name: item.name })),
      { version: '20261214090000', name: 'widget_receipt_retention' },
    ];
    expect(aliases.pendingLocalMigrations?.map(item => ({ version: item.version, name: item.name }))).toEqual(expectedPending);
    for (const pending of aliases.pendingLocalMigrations ?? []) expect(pending.reason.trim().length).toBeGreaterThan(0);
    expect(aliases.aliases).toHaveLength(79);
    expect(aliases.productionOnly).toHaveLength(1);
    const aliasedPairs = new Set(aliases.aliases.flatMap(entry => entry.appliedAliases.map(alias => `${alias.version}:${alias.name}`)));
    for (const migration of manifest.migrations) expect(aliasedPairs.has(`${migration.version}:${migration.name}`)).toBe(false);
  });

  it('keeps the generic guard red only for the ninety historical unapplied sources', () => {
    const now = new Date(Date.parse(ledger.capturedAtUtc) + 1000).toISOString();
    const result = guard.validate({
      root,
      manifest: path.join(root, 'scripts/migration-dry-run-manifest.json'),
      aliasManifest: path.join(root, 'scripts/migration-version-alias-manifest.json'),
      ledgerSnapshot: path.join(root, 'scripts/migration-ledger-snapshot.json'),
      currentTargetSha: ledger.sourceGitSha,
      now,
    });
    const unapplied = result.errors.filter((error: string) => error.startsWith('migration-ledger-unapplied-local-version:'));
    expect(result.errors).toEqual(unapplied);
    expect(unapplied).toHaveLength(90);
    for (const migration of manifest.migrations) {
      expect(unapplied.some((error: string) => error.includes(`${migration.version}:${migration.name}`))).toBe(false);
    }
    expect(result.report.ledgerSnapshot.rowCount).toBe(248);
  });

  it('carries pre/post assertions, Edge order and rollback boundaries', () => {
    assertAssertions(manifest.preAssertions, 'pre');
    assertAssertions(manifest.postAssertions, 'post');
    expect(manifest.preAssertions.map(item => item.id)).toEqual(expect.arrayContaining([
      'ledger-baseline', 'no-new-ledger-identities', 'register-preimage', 'summary-preimage', 'receipt-tables-absent', 'legacy-unique-constraint-present',
    ]));
    expect(manifest.postAssertions.map(item => item.id)).toEqual(expect.arrayContaining([
      'ledger-added-five', 'release-rpc-present', 'register-rpc-present', 'rotate-rpc-present', 'bootstrap-rpcs-present', 'receipt-tables-present', 'legacy-unique-constraint-absent', 'widget-row-identities-preserved',
    ]));
    expect(manifest.edge.deployAfterSql).toBe(true);
    expect(manifest.edge.deployBeforeWeb).toBe(true);
    expect(manifest.edge.functions.map(item => item.slug)).toEqual(expectedSlugs);
    for (const fn of manifest.edge.functions) expect(fn.verifyJwt).toBe(false);
    expect(manifest.edge.sharedSources).toContain('supabase/functions/_shared/widget-common.ts');
    expect(manifest.edge.rollback.length).toBeGreaterThan(0);
    expect(manifest.android.requiredAfterEdge).toBe(true);
    expect(manifest.android.rebuildFromSourceGitSha).toBe(true);
    expect(manifest.android.candidateArtifact).toContain('app-debug.apk');
    expect(manifest.rollback.map(item => item.scope)).toEqual(['sql', 'edge', 'web', 'android']);
    expect(manifest.gates.expectedGuardAfterPending).toEqual({ unappliedHistorical: 90, unappliedCurrent: 0 });
  });

  it('declares the full transitive Edge source closure and the signing-key gate', () => {
    const closure = new Set<string>();
    const queue = manifest.edge.functions.map(fn => `${fn.source}/index.ts`);
    while (queue.length > 0) {
      const file = queue.pop() as string;
      for (const spec of relativeImports(file)) {
        const resolved = resolveRelative(file, spec);
        expect(existsSync(path.join(root, resolved))).toBe(true);
        if (!closure.has(resolved)) {
          closure.add(resolved);
          queue.push(resolved);
        }
      }
    }
    expect([...closure].sort()).toEqual([...manifest.edge.sharedSources].sort());
    const secret = manifest.edge.requiredSecrets.find(item => item.name === 'WIDGET_TOKEN_SIGNING_KEY');
    expect(secret).toBeDefined();
    expect(secret?.pattern).toBe('^[0-9a-f]{64}$');
    expect(secret).not.toHaveProperty('value');
    expect(manifest.edge.postDeploySmoke.join(' ')).toContain('503 WIDGET_TOKEN_SIGNING_UNAVAILABLE');
  });

  it('blocks apply until historical released attachment rows are absent', () => {
    const assertion = manifest.preAssertions.find(item => item.id === 'attachment-restore-released-absent');
    expect(assertion).toBeDefined();
    expect(assertion?.query).toContain('attachment_restore_runs');
    expect(assertion?.query).toContain("state = 'released'");
    expect(assertion?.expect).toBe(0);
  });

  it('pins post-apply RPC assertions to the migration definitions', () => {
    const sql = manifest.migrations.map(migration => readFileSync(path.join(root, migration.path), 'utf8')).join('\n');
    const expectations: Array<{ assertionId: string; name: string; types: string[] }> = [
      { assertionId: 'release-rpc-present', name: 'release_attachment_restore_hold', types: ['uuid', 'uuid', 'text', 'text'] },
      { assertionId: 'register-rpc-present', name: 'apply_widget_register_binding', types: ['uuid', 'jsonb', 'jsonb', 'jsonb'] },
      { assertionId: 'rotate-rpc-present', name: 'apply_widget_rotate_with_receipt', types: ['uuid', 'uuid', 'text', 'integer', 'jsonb', 'jsonb', 'jsonb', 'timestamp with time zone'] },
      { assertionId: 'bootstrap-rpcs-present', name: 'inspect_widget_bootstrap_ticket', types: ['jsonb', 'uuid'] },
      { assertionId: 'bootstrap-rpcs-present', name: 'redeem_widget_bootstrap_context', types: ['jsonb', 'uuid'] },
      { assertionId: 'bootstrap-rpcs-present', name: 'apply_widget_bootstrap_ticket_binding', types: ['jsonb', 'uuid', 'jsonb', 'jsonb', 'jsonb'] },
    ];
    for (const expectation of expectations) {
      const types = ddlParamTypes(sql, expectation.name);
      expect(types).toEqual(expectation.types);
      const assertion = manifest.postAssertions.find(item => item.id === expectation.assertionId);
      expect(assertion?.query).toContain(`public.${expectation.name}(${types.join(',')})`);
    }
  });
});
