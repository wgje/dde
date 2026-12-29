import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
  expectedGitSha?: string;
  aliases: Array<{
    sourcePath?: string;
    sourceVersion?: string;
    sourceName?: string;
    sourceSha256?: string;
    sourceApplied?: boolean;
    appliedAliases: Array<{ version: string; name: string }>;
  }>;
  productionOnly?: unknown[];
  pendingLocalMigrations?: Array<{ version: string; name: string; reason: string }>;
  widgetSummaryBindingLedgerReadback?: {
    beforeRows: number;
    afterRows: number;
    ledgerContentMd5: string;
    canonicalRowsSha256: string;
    capturedAtUtc: string;
    productionWrites: number;
  };
};
type Ledger = {
  projectRef: string;
  rowCount: number;
  rows: Array<{ version: string; name: string }>;
  statementDigests?: Array<{ version: string; name: string; statement_md5: string; joined_lf_sha256: string }>;
  canonicalRowsSha256: string;
  capturedAtUtc: string;
  sourceGitSha: string;
  expectedGitSha?: string;
  sourceEvidence?: {
    previousSnapshot?: {
      sourceGitSha: string;
      capturedAtUtc: string;
      rowCount: number;
      canonicalRowsSha256: string;
      ledgerContentMd5: string;
    };
    priorRefreshSnapshot?: {
      sourceGitSha: string;
      capturedAtUtc: string;
      rowCount: number;
      canonicalRowsSha256: string;
    };
    snapshotHistory?: Array<{
      stage: string;
      sourceGitSha: string;
      capturedAtUtc: string;
      rowCount: number;
      canonicalRowsSha256: string;
      ledgerContentMd5?: string;
    }>;
    prefixRowCount?: number;
    prefixLedgerContentMd5?: string;
    ledgerContentMd5?: string;
    readbackReceipt?: string;
    executionReceipt?: { path: string; sha256: string; generatedAtUtc: string };
  };
};

const manifest = read('scripts/release-manifests/20261213-widget-hold.json') as Manifest;
const aliases = read('scripts/migration-version-alias-manifest.json') as AliasManifest;
const ledger = read('scripts/migration-ledger-snapshot.json') as Ledger;
const expectedSlugs = ['widget-bootstrap-ticket', 'widget-register', 'widget-summary', 'widget-focus-action', 'widget-black-box-action'];
const expectedVersions = ['20261213010000', '20261213020000', '20261213030000', '20261213040000', '20261213050000'];
const expectedAppliedAliases = [
  { sourceVersion: '20261213010000', version: '20261213105334', name: 'attachment_restore_hold_release' },
  { sourceVersion: '20261213020000', version: '20261213105403', name: 'widget_register_owner_history_generation' },
  { sourceVersion: '20261213030000', version: '20261213105436', name: 'widget_rotate_receipts' },
  { sourceVersion: '20261213040000', version: '20261213105504', name: 'widget_summary_dock_completion_filter' },
  { sourceVersion: '20261213050000', version: '20261213105529', name: 'widget_bootstrap_tickets' },
] as const;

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

function relativeImports(revision: string, file: string): string[] {
  const source = execFileSync('git', ['show', `${revision}:${file}`], { cwd: root, encoding: 'utf8' });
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
  it('binds exactly the five reviewed source files in order', () => {
    expect(manifest.format).toBe('NANOFLOW_SELECTED_RELEASE_V1');
    expect(manifest.releaseId).toBe('20261213-widget-hold');
    expect(manifest.targetProjectRef).toBe('fkhihclpghmmtbbywvoj');
    expect(manifest.migrations).toHaveLength(5);
    expect(manifest.migrations.map(item => item.version)).toEqual(expectedVersions);
    expect(manifest.migrations.map(item => item.order)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(manifest.migrations.map(item => item.path)).size).toBe(5);
    expect(new Set(manifest.migrations.map(item => item.name)).size).toBe(5);
    for (const migration of manifest.migrations) {
      expect(migration.path).toBe(`supabase/migrations/${migration.version}_${migration.name}.sql`);
      expect(migration.sha256).toMatch(/^[A-F0-9]{64}$/);
      expect(sha256(migration.path)).toBe(migration.sha256.toLowerCase());
      const classification = guard.classifyMigration(readFileSync(path.join(root, migration.path), 'utf8'));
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

  it('preserves the historical hold baseline and binds the refreshed production ledger', () => {
    expect(manifest.baseLedger.path).toBe('scripts/migration-ledger-snapshot.json');
    expect(manifest.baseLedger.rowCount).toBe(248);
    expect(manifest.baseLedger.maxVersion).toBe('20261212093854');
    expect(manifest.baseLedger.canonicalRowsSha256).toBe('75DE40B0974439A1C305F5D925B67D4A8D23EF78AA97F2B45A1FFA2D4BABFC19');
    expect(manifest.targetProjectRef).toBe(aliases.expectedProjectRef);
    expect(manifest.targetProjectRef).toBe(ledger.projectRef);
    expect(ledger.rowCount).toBe(269);
    expect(ledger.rows).toHaveLength(269);
    expect(ledger.statementDigests).toHaveLength(269);
    expect(ledger.sourceGitSha).toBe('78e9166894746619ed4548502533dd470af6bb8d');
    expect(ledger.expectedGitSha).toBe(ledger.sourceGitSha);
    expect(aliases.expectedGitSha).toBe(ledger.expectedGitSha);
    expect(ledger.canonicalRowsSha256).toBe('28E59A1767CCEC5654D125D1EC299B2AB0EB0C53E1683632FD61706DB07C19DA');
    expect(ledger.rows[253]).toEqual({ version: '20261216104035', name: 'widget_summary_binding_finalize' });
    expect(ledger.rows.at(-1)).toEqual({ version: '20261228013420', name: 'widget_operational_retention_instances' });
    expect(ledger.capturedAtUtc).toBe('2026-12-29T03:27:28.841Z');
    expect(ledger.sourceEvidence).toMatchObject({
      previousSnapshot: {
        sourceGitSha: '78e9166894746619ed4548502533dd470af6bb8d',
        capturedAtUtc: '2026-12-16T10:12:12.571219+00:00',
        rowCount: 253,
        canonicalRowsSha256: 'BB58C7F64E2B2BD12DF7234FF5D987EF7960C66C8F55BA06D51EEE11A46D2788',
        ledgerContentMd5: 'e6faeb4e757d2b54bf3c0fe52a7220d8',
      },
      prefixRowCount: 253,
      prefixLedgerContentMd5: 'e6faeb4e757d2b54bf3c0fe52a7220d8',
      ledgerContentMd5: 'f9759cbd09f29a95d18ea007f22d8ce8',
      readbackReceipt: 'docs/audits/2026-12-16-widget-summary-binding-finalize-production-receipt.json',
      executionReceipt: {
        path: 'docs/audits/2026-12-16-widget-summary-binding-finalize-production-receipt.json',
        sha256: '0b4e11adedb51e247c5578c55748833d20ef3e8081b8577c8cee91b39139a37c',
      },
    });
    expect(ledger.sourceEvidence?.snapshotHistory).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sourceGitSha: 'e294de14efe7243a94bc432c18a6c8ba536e4393',
        capturedAtUtc: '2026-12-12T11:04:42.154755Z',
        rowCount: 248,
        canonicalRowsSha256: '75DE40B0974439A1C305F5D925B67D4A8D23EF78AA97F2B45A1FFA2D4BABFC19',
        ledgerContentMd5: 'bb407013ed185e46488e69a6eedec383',
      }),
      expect.objectContaining({
        capturedAtUtc: '2026-12-16T10:12:12.571219+00:00',
        rowCount: 253,
        canonicalRowsSha256: 'BB58C7F64E2B2BD12DF7234FF5D987EF7960C66C8F55BA06D51EEE11A46D2788',
        ledgerContentMd5: 'e6faeb4e757d2b54bf3c0fe52a7220d8',
      }),
    ]));
  });

  it('maps all applied hold migrations and the server-assigned finalize identity with its historical pending source', () => {
    const pending = aliases.pendingLocalMigrations ?? [];
    expect(pending).toContainEqual({ version: '20261217040000', name: 'task_metadata_null_equivalence', reason: expect.any(String) });
    expect(aliases.aliases).toHaveLength(85);
    expect(aliases.productionOnly).toContainEqual(expect.objectContaining({ version: '20261209175430', name: '20261207211500_attachment_thumbnail_object_evidence' }));
    const aliasedPairs = new Set(aliases.aliases.flatMap(entry => entry.appliedAliases.map(alias => `${alias.version}:${alias.name}`)));
    for (const [index, migration] of manifest.migrations.entries()) {
      const expected = expectedAppliedAliases[index];
      expect(expected).toBeDefined();
      const entry = aliases.aliases.find(item => item.sourceVersion === migration.version);
      expect(entry).toMatchObject({
        sourcePath: migration.path,
        sourceVersion: migration.version,
        sourceName: migration.name,
        sourceSha256: migration.sha256,
        sourceApplied: false,
        appliedAliases: [{ version: expected?.version, name: expected?.name }],
      });
      expect(aliasedPairs.has(`${expected?.version}:${expected?.name}`)).toBe(true);
      expect(ledger.rows).toContainEqual({ version: expected?.version, name: expected?.name });
    }
    const finalize = aliases.aliases.find(item => item.sourceVersion === '20261216010000');
    expect(finalize).toEqual({
      sourcePath: 'supabase/migrations/20261216010000_widget_summary_binding_finalize.sql',
      sourceVersion: '20261216010000',
      sourceName: 'widget_summary_binding_finalize',
      sourceSha256: '40B7A77E81713DE5B1D58F1A781182AF50F8A3EAA8CBE6F1081DE817B7FDF607',
      appliedAliases: [{ version: '20261216104035', name: 'widget_summary_binding_finalize' }],
      sourceApplied: false,
    });
    expect(aliasedPairs.has('20261216104035:widget_summary_binding_finalize')).toBe(true);
    expect(aliasedPairs.has('20261216010000:widget_summary_binding_finalize')).toBe(false);
    expect(aliases.widgetSummaryBindingLedgerReadback).toMatchObject({
      beforeRows: 253,
      afterRows: 254,
      ledgerContentMd5: 'f9759cbd09f29a95d18ea007f22d8ce8',
      canonicalRowsSha256: '4816675C1B5A535658B5B4771F71E9C339C827981E605DC8061C2398C2163742',
      capturedAtUtc: '2026-12-16T10:41:44.972018+00:00',
      productionWrites: 0,
    });
  });

  it('keeps the generic guard red only for the remaining historical unapplied sources', () => {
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
    const unappliedIdentities = unapplied.map((error: string) => error.split(':').slice(1, 3).join(':'));
    const followUpIdentities = [
      '20261225130000:black_box_updated_at_write_invariant',
      '20261225140000:widget_push_token_cleanup_fence',
      '20261225150000:widget_focus_notify_semantic_change',
      '20261225160000:widget_focus_session_base_revision',
      '20261225170000:widget_focus_offline_command_revision',
      '20261225180000:widget_focus_dependency_retry',
      '20261225190000:black_box_owner_revision_delta',
      '20261226094500:widget_bootstrap_receipt_retention_schedule',
      '20261228010000:widget_operational_retention_instances',
      '20261228020000:widget_uninstall_activation_fence',
      '20261228030000:widget_gate_action_installation_fence',
      '20261228040000:widget_focus_action_installation_fence',
      '20261228050000:widget_focus_notify_expected_minutes',
      '20261228055000:widget_notify_delivery_receipt',
      '20261228060000:widget_notify_durable_outbox',
      '20261229010000:sync_task_projection_ordered_shadow_history',
    ];
    expect(unappliedIdentities).toEqual(expect.arrayContaining(followUpIdentities));
    expect(unappliedIdentities.filter((identity: string) => !followUpIdentities.includes(identity))).toHaveLength(88);
    for (const migration of manifest.migrations) {
      expect(unapplied.some((error: string) => error.includes(`${migration.version}:${migration.name}`))).toBe(false);
    }
    expect(unapplied.some((error: string) => error.includes('20261216010000:widget_summary_binding_finalize'))).toBe(false);
    expect(result.report.ledgerSnapshot.rowCount).toBe(269);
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
    const revision = manifest.sourceGitSha;
    if (!revision) throw new Error('selected release source revision is missing');
    const closure = new Set<string>();
    const queue = manifest.edge.functions.map(fn => `${fn.source}/index.ts`);
    while (queue.length > 0) {
      const file = queue.pop() as string;
      for (const spec of relativeImports(revision, file)) {
        const resolved = resolveRelative(file, spec);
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
