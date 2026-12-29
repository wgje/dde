import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const require = createRequire(import.meta.url);
const guard = require(path.join(root, 'scripts/validate-migration-dry-run-rollback.cjs'));
const read = (relative: string) => JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
const sha256 = (relative: string) => createHash('sha256').update(readFileSync(path.join(root, relative))).digest('hex');
const gitObjectBytes = (revision: string, relative: string): Buffer =>
  execFileSync('git', ['show', `${revision}:${relative}`], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
const gitObjectSha256 = (revision: string, relative: string): string =>
  createHash('sha256').update(gitObjectBytes(revision, relative)).digest('hex');

const manifestPath = 'scripts/release-manifests/20261216-widget-summary-binding-finalize.json';
const manifest = read(manifestPath);
const ledger = read('scripts/migration-ledger-snapshot.json');
const aliases = read('scripts/migration-version-alias-manifest.json');
const dryRunManifest = read('scripts/migration-dry-run-manifest.json');
const migrationPath = 'supabase/migrations/20261216010000_widget_summary_binding_finalize.sql';
const receiptPath = 'docs/audits/2026-12-16-widget-summary-binding-finalize-production-receipt.json';
const receipt = read(receiptPath);
const frozenManifestSha256 = 'ab242e392d0d15ca7a8a2db162cd247761377e2c45bebc6e0ed80475d2134cfa';

function assertAssertion(item: Record<string, unknown>): void {
  expect(item.id).toMatch(/^[a-z0-9-]+$/);
  expect(typeof item.query === 'string' && item.query.trim().length > 0).toBe(true);
  expect(item).toHaveProperty('expect');
}

describe('widget summary binding finalize release manifest', () => {
  it('binds the reviewed migration, frozen artifacts and target identity', () => {
    expect(manifest.format).toBe('NANOFLOW_SELECTED_RELEASE_V1');
    expect(manifest.releaseId).toBe('20261216-widget-summary-binding-finalize');
    expect(manifest.targetProjectRef).toBe('fkhihclpghmmtbbywvoj');
    expect(manifest.productionProof).toBe(false);
    expect(manifest.productionWrites).toBe(0);
    expect(sha256(manifestPath)).toBe(frozenManifestSha256);
    expect(manifest.sourceGitSha).toBe('d2651474abb66eb20b3c06c89bb76f854d927256');
    expect(manifest.reviewHeadGitSha).toBe('78e9166894746619ed4548502533dd470af6bb8d');
    expect(manifest.migrations).toEqual([
      expect.objectContaining({
        order: 1,
        version: '20261216010000',
        name: 'widget_summary_binding_finalize',
        path: migrationPath,
        sha256: '40B7A77E81713DE5B1D58F1A781182AF50F8A3EAA8CBE6F1081DE817B7FDF607',
        bytes: 4435,
        transaction: 'explicit',
        versionBasis: 'source filename version; not the server-assigned ledger version',
      }),
    ]);
    expect(gitObjectSha256(manifest.reviewHeadGitSha, migrationPath)).toBe(manifest.migrations[0].sha256.toLowerCase());
    expect(gitObjectBytes(manifest.reviewHeadGitSha, migrationPath).byteLength).toBe(manifest.migrations[0].bytes);
    for (const artifact of Object.values(manifest.frozenArtifacts) as Array<{ path: string; sha256: string }>) {
      expect(gitObjectSha256(manifest.reviewHeadGitSha, artifact.path)).toBe(artifact.sha256.toLowerCase());
    }
  });

  it('binds the historical bootstrap-ticket artifact to reviewHeadGitSha object bytes', () => {
    const artifact = manifest.frozenArtifacts.edgeWidgetBootstrapTicket;
    expect(artifact.path).toBe('supabase/functions/widget-bootstrap-ticket/index.ts');
    expect(artifact.sha256.toLowerCase())
      .toBe('700253780b613d4cbcf2e96fd93b13947db68dae6e2e3238d7129d516596f9c8');
    expect(gitObjectSha256(manifest.reviewHeadGitSha, artifact.path)).toBe(artifact.sha256.toLowerCase());
  });

  it('freezes pre-apply plan hashes while binding the refreshed production ledger', () => {
    expect(manifest.baseLedger.path).toBe('scripts/migration-ledger-snapshot.json');
    expect(manifest.baseLedger.snapshotFileSha256).toBe('4C8F18BFA5ACDBB5C672D09292ED28DD38C7433A29F08A643B9862700788B71A');
    expect(manifest.baseLedger.rowCount).toBe(253);
    expect(manifest.baseLedger.maxVersion).toBe('20261213105529');
    expect(manifest.baseLedger.canonicalRowsSha256).toBe('BB58C7F64E2B2BD12DF7234FF5D987EF7960C66C8F55BA06D51EEE11A46D2788');
    expect(manifest.baseLedger.ledgerContentMd5).toBe('e6faeb4e757d2b54bf3c0fe52a7220d8');
    expect(manifest.baseLedger.capturedAtUtc).toBe('2026-12-16T10:12:12.571219+00:00');
    expect(ledger.rowCount).toBe(269);
    expect(ledger.rows).toHaveLength(269);
    expect(ledger.statementDigests).toHaveLength(269);
    expect(ledger.canonicalRowsSha256).toBe('28E59A1767CCEC5654D125D1EC299B2AB0EB0C53E1683632FD61706DB07C19DA');
    expect(ledger.capturedAtUtc).toBe('2026-12-29T03:27:28.841Z');
    expect(ledger.sourceEvidence).toMatchObject({
      previousSnapshot: {
        sourceGitSha: manifest.reviewHeadGitSha,
        capturedAtUtc: manifest.baseLedger.capturedAtUtc,
        rowCount: 253,
        canonicalRowsSha256: manifest.baseLedger.canonicalRowsSha256,
        ledgerContentMd5: manifest.baseLedger.ledgerContentMd5,
      },
      prefixRowCount: 253,
      prefixLedgerContentMd5: 'e6faeb4e757d2b54bf3c0fe52a7220d8',
      ledgerContentMd5: 'f9759cbd09f29a95d18ea007f22d8ce8',
      readbackReceipt: receiptPath,
      executionReceipt: {
        path: receiptPath,
        sha256: '0b4e11adedb51e247c5578c55748833d20ef3e8081b8577c8cee91b39139a37c',
        generatedAtUtc: '2026-12-16T10:46:12.233Z',
      },
    });
    expect(ledger.rows[252]).toEqual({ version: '20261213105529', name: 'widget_bootstrap_tickets' });
    expect(ledger.rows[253]).toEqual({ version: '20261216104035', name: 'widget_summary_binding_finalize' });
    expect(ledger.rows.at(-1)).toEqual({ version: '20261228013420', name: 'widget_operational_retention_instances' });
    expect(ledger.statementDigests?.[253]).toMatchObject({
      version: '20261216104035',
      name: 'widget_summary_binding_finalize',
      statement_md5: '8c30eda00e2bb0e5f6f349b1d5de568a',
      statement_count: 1,
      joined_lf_md5: 'e18563931d25fecfe660bd8de9e2a04f',
      joined_lf_sha256: '40b7a77e81713de5b1d58f1a781182af50f8a3eaa8cbe6f1081de817b7fdf607',
      statements_pg_array_sha256: '6f3515e967235a0dc32aff2add927b685262f6c31f91b280433e891a775340a9',
    });
    expect(aliases.expectedGitSha).toBe(manifest.reviewHeadGitSha);
    expect(aliases.pendingLocalMigrations).toContainEqual({ version: '20261217040000', name: 'task_metadata_null_equivalence', reason: expect.any(String) });
    expect(aliases.aliases).toHaveLength(85);
    expect(aliases.aliases.find((entry: { sourceVersion?: string }) => entry.sourceVersion === '20261216010000')).toEqual({
      sourcePath: migrationPath,
      sourceVersion: '20261216010000',
      sourceName: 'widget_summary_binding_finalize',
      sourceSha256: '40B7A77E81713DE5B1D58F1A781182AF50F8A3EAA8CBE6F1081DE817B7FDF607',
      appliedAliases: [{ version: '20261216104035', name: 'widget_summary_binding_finalize' }],
      sourceApplied: false,
    });
    expect(aliases.widgetHoldLedgerReadback).toMatchObject({
      afterRows: 253,
      beforeRows: 248,
      ledgerContentMd5: manifest.baseLedger.ledgerContentMd5,
      canonicalRowsSha256: manifest.baseLedger.canonicalRowsSha256,
      productionWrites: 0,
    });
    expect(aliases.widgetSummaryBindingLedgerReadback).toMatchObject({
      afterRows: 254,
      beforeRows: 253,
      ledgerContentMd5: 'f9759cbd09f29a95d18ea007f22d8ce8',
      canonicalRowsSha256: '4816675C1B5A535658B5B4771F71E9C339C827981E605DC8061C2398C2163742',
      capturedAtUtc: '2026-12-16T10:41:44.972018+00:00',
      productionWrites: 0,
      executionReceiptSha256: '0b4e11adedb51e247c5578c55748833d20ef3e8081b8577c8cee91b39139a37c',
    });
    expect(dryRunManifest.entries.filter((entry: { path: string }) => entry.path === migrationPath)).toHaveLength(1);
  });

  it('declares executable pre/post assertions and an explicit schema-cache acceptance gate', () => {
    expect(manifest.preAssertions).toHaveLength(6);
    expect(manifest.postAssertions).toHaveLength(6);
    for (const item of [...manifest.preAssertions, ...manifest.postAssertions]) assertAssertion(item);
    expect(manifest.preImage.assertionIds).toEqual(manifest.preAssertions.map((item: { id: string }) => item.id));
    expect(manifest.preAssertions.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining([
      'ledger-baseline',
      'finalize-ledger-name-absent',
      'finalize-rpc-absent',
      'widget-device-identities',
      'widget-instance-identities',
      'pgrst-ddl-watch-ready',
    ]));
    expect(manifest.postAssertions.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining([
      'ledger-added-one',
      'finalize-rpc-present',
      'finalize-rpc-authority',
      'widget-device-identities-preserved',
      'widget-instance-identities-preserved',
      'pgrst-ddl-watch-still-enabled',
    ]));
    const authority = manifest.postAssertions.find((item: { id: string }) => item.id === 'finalize-rpc-authority');
    expect(authority.query).toContain("has_function_privilege('service_role'");
    expect(authority.query).toContain("not pg_catalog.has_function_privilege('anon'");
    expect(authority.query).toContain("not pg_catalog.has_function_privilege('authenticated'");
    expect(manifest.schemaCacheAcceptance.sourceMigrationNotifyAdded).toBe(false);
    expect(manifest.schemaCacheAcceptance.officialGuidance).toBe(
      'https://supabase.com/kb/troubleshooting/refresh-postgrest-schema',
    );
    expect(manifest.schemaCacheAcceptance.postApplySteps.join(' ')).toContain("NOTIFY pgrst, 'reload schema';");
    expect(manifest.schemaCacheAcceptance.postApplySteps.join(' ')).toContain('PGRST202');
    expect(gitObjectBytes(manifest.reviewHeadGitSha, migrationPath).toString('utf8'))
      .not.toContain("NOTIFY pgrst, 'reload schema'");
  });

  it('does not invent a server ledger version from the source filename', () => {
    expect(manifest.execution).toMatchObject({
      recordReturnedIdentity: false,
      applyMigrationReturnsLedgerIdentity: false,
      applyMigrationObservedSuccessPayload: '{"success":true}',
      recordPostApplyLedgerIdentityByReadback: true,
    });
    expect(manifest.execution.identityPolicy).toContain('20261216010000');
    expect(manifest.execution.identityPolicy).toContain('server-assigned');
    const ledgerAssertion = manifest.postAssertions.find((item: { id: string }) => item.id === 'ledger-added-one');
    expect(ledgerAssertion.query).not.toMatch(/version\s*=\s*'20261216010000'/);
    expect(ledgerAssertion.query).toContain("name = 'widget_summary_binding_finalize'");
    expect(ledgerAssertion.query).toContain("version > '20261213105529'");
    expect(ledgerAssertion.query).toContain('40b7a77e81713de5b1d58f1a781182af50f8a3eaa8cbe6f1081de817b7fdf607');
    expect(manifest.postApplyIdentityAndAlias).toMatchObject({
      applyMigrationObservedResponse: {
        content: [{ type: 'text', text: '{"success":true}' }],
        returnsLedgerVersion: false,
      },
      readbackExpectation: {
        rowCount: 1,
        name: 'widget_summary_binding_finalize',
        versionPattern: '^[0-9]{14}$',
        versionGreaterThan: '20261213105529',
        statementCount: 1,
        joinedLfSha256: '40b7a77e81713de5b1d58f1a781182af50f8a3eaa8cbe6f1081de817b7fdf607',
      },
    });
    expect(manifest.postApplyIdentityAndAlias.readbackQuery).toContain("where name = 'widget_summary_binding_finalize'");
    expect(manifest.postApplyIdentityAndAlias.recordAfterReadback.snapshotUpdate).toContain('scripts/migration-ledger-snapshot.json');
    expect(manifest.postApplyIdentityAndAlias.recordAfterReadback.aliasUpdate).toContain('pendingLocalMigrations');
    expect(manifest.postApplyIdentityAndAlias.recordAfterReadback.aliasUpdate).toContain('sourceApplied=false');
    expect(manifest.postApplyIdentityAndAlias.recordAfterReadback.sourceVersionMustNotBeAssumedAsServerVersion)
      .toBe('20261216010000');
  });

  it('orders SQL, identity readback, cache verification and Edge deployment without gate bypass', () => {
    const order = manifest.edge.deploymentOrder as string[];
    expect(order.findIndex((step: string) => step.includes('apply 20261216010000'))).toBeLessThan(
      order.findIndex((step: string) => step.includes('server-assigned ledger identity')),
    );
    expect(order.findIndex((step: string) => step.includes('server-assigned ledger identity'))).toBeLessThan(
      order.findIndex((step: string) => step.includes('PostgREST schema-cache visibility')),
    );
    expect(order.findIndex((step: string) => step.includes('PostgREST schema-cache visibility'))).toBeLessThan(
      order.findIndex((step: string) => step.includes('deploy widget-summary')),
    );
    expect(order.findIndex((step: string) => step.includes('deploy widget-summary'))).toBeLessThan(
      order.findIndex((step: string) => step.includes('deploy independent widget-bootstrap-ticket')),
    );
    expect(manifest.gates.genericMigrationGuard).toMatchObject({
      command: 'npm run quality:guard:migration-dry-run',
      exitCodeNonZeroExpected: true,
      allowedErrorPrefix: 'migration-ledger-unapplied-local-version:',
      allowedHistoricalUnappliedErrors: 90,
      declaredPendingLocalMigrations: 1,
      unexpectedCurrentErrors: 0,
      unexplainedProductionRows: 0,
      staleSnapshot: false,
      freshnessOverrideAllowed: false,
    });
    expect(manifest.gates.genericMigrationGuard.command).not.toContain('--now');
    for (const command of manifest.gates.requiredGreenLocalCommands as string[]) {
      expect(command).not.toContain('--now');
    }
    const now = new Date(Date.parse(ledger.capturedAtUtc) + 1000).toISOString();
    const result = guard.validate({
      root,
      manifest: path.join(root, 'scripts/migration-dry-run-manifest.json'),
      aliasManifest: path.join(root, 'scripts/migration-version-alias-manifest.json'),
      ledgerSnapshot: path.join(root, 'scripts/migration-ledger-snapshot.json'),
      currentTargetSha: ledger.sourceGitSha,
      now,
    });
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
    const followUpErrors = result.errors.filter((error: string) =>
      followUpIdentities.includes(error.split(':').slice(1, 3).join(':')));
    expect(followUpErrors).toHaveLength(followUpIdentities.length);
    for (const identity of followUpIdentities) {
      expect(followUpErrors.some((error: string) => error.includes(identity))).toBe(true);
    }
    expect(result.errors.filter((error: string) => !followUpErrors.includes(error))).toHaveLength(88);
    expect(result.errors.every((error: string) => error.startsWith('migration-ledger-unapplied-local-version:'))).toBe(true);
    expect(result.errors.some((error: string) => error.includes('20261216010000:widget_summary_binding_finalize'))).toBe(false);
  });

  it('binds the executed identity, cache pass, Edge deployment readback, and readonly smoke', () => {
    expect(sha256(receiptPath)).toBe('0b4e11adedb51e247c5578c55748833d20ef3e8081b8577c8cee91b39139a37c');
    expect(receipt.preReleaseManifest).toMatchObject({
      path: manifestPath,
      sha256: frozenManifestSha256,
      bytes: 17477,
      frozenBeforeApply: true,
      modifiedByThisReceipt: false,
    });
    expect(receipt.migration).toMatchObject({
      sourceVersion: '20261216010000',
      serverLedgerVersion: '20261216104035',
      serverLedgerName: 'widget_summary_binding_finalize',
      statementCount: 1,
      statementsTextMd5: '8c30eda00e2bb0e5f6f349b1d5de568a',
      joinedLfMd5: 'e18563931d25fecfe660bd8de9e2a04f',
      joinedLfSha256: '40b7a77e81713de5b1d58f1a781182af50f8a3eaa8cbe6f1081de817b7fdf607',
      statementsPgArraySha256: '6f3515e967235a0dc32aff2add927b685262f6c31f91b280433e891a775340a9',
    });
    expect(receipt.ledgerReadback).toMatchObject({
      beforeRows: 253,
      afterRows: 254,
      maxVersion: '20261216104035',
      prefixLedgerContentMd5: 'e6faeb4e757d2b54bf3c0fe52a7220d8',
      ledgerContentMd5: 'f9759cbd09f29a95d18ea007f22d8ce8',
      canonicalRowsSha256: '4816675C1B5A535658B5B4771F71E9C339C827981E605DC8061C2398C2163742',
    });
    expect(receipt.rpcReadback).toMatchObject({
      owner: 'postgres',
      securityDefiner: true,
      config: ['search_path=""'],
      acl: '{postgres=X/postgres,service_role=X/postgres}',
      serviceRoleExecute: true,
      anonExecute: false,
      authenticatedExecute: false,
      definitionSha256: '3e29f4a287778fa357cf9ff2012e3e36409b50ed14d07a6cc241ab1da7bb6733',
      prosrcMd5: '4e19ac3755fc026493c03a08d2cefa28',
    });
    expect(receipt.postgrestSchemaCacheProbe).toMatchObject({
      status: 'PASS',
      httpStatus: 200,
      observedResponseStatus: 'device_mismatch',
      allRequestValuesNull: true,
      schemaCacheMissPgrst202: false,
      productionWritesByProbe: 0,
      localEvidenceSha256: '400fc8b5348a70e658ffa59f91185b1a8a6d4cfb5dbcd4df9743e33c4b5cea6a',
    });
    expect(receipt.identityPreservation).toMatchObject({
      unchanged: true,
      preApply: {
        widgetDeviceCount: 16,
        widgetDeviceIdDigest: '54099e5e805b9a3de66594db361d3547',
        widgetInstanceCount: 34,
        widgetInstanceIdDigest: '73e88d66d088ca5c89bd98ab6eeb834a',
      },
      postApplyAndProbe: {
        widgetDeviceCount: 16,
        widgetDeviceIdDigest: '54099e5e805b9a3de66594db361d3547',
        widgetInstanceCount: 34,
        widgetInstanceIdDigest: '73e88d66d088ca5c89bd98ab6eeb834a',
      },
    });
    expect(receipt.edgeStateAfterProbe).toMatchObject({
      deployedByThisReceipt: false,
      widgetSummary: { version: 20, verify_jwt: false },
      widgetBootstrapTicket: { version: 1, verify_jwt: false },
    });
    expect(receipt.edgeDeploymentReadback).toMatchObject({
      executedBy: 'root via DIRECT_MCP after cache PASS',
      localEvidenceSha256: 'd9185aa1dd7bd49f133983ed19676de04dfd08d983c47847b2e9b91e7d70d3d1',
      targetProjectRef: 'fkhihclpghmmtbbywvoj',
      sourceGitSha: '78e9166894746619ed4548502533dd470af6bb8d',
      method: 'DIRECT_MCP',
      edgeDeployments: 2,
      sourceParity: { totalFiles: 10, matchedFiles: 10, allMatched: true },
      functions: [
        {
          slug: 'widget-summary', status: 'ACTIVE', version: 21, verify_jwt: false,
          ezbr_sha256: '5b9a0332091065c083c253bab783641334949792169ac85b03dcfc048cb788e6',
          candidateRootSha256: 'ada942477c464fea2432f5a12f1e15b203edc787c775491d16b41216dae30555',
        },
        {
          slug: 'widget-bootstrap-ticket', status: 'ACTIVE', version: 2, verify_jwt: false,
          ezbr_sha256: '6496db31b901672ee15ccded7c2ab10834a3d96c40221f7a8e3e3e853a4d288f',
          candidateRootSha256: '700253780b613d4cbcf2e96fd93b13947db68dae6e2e3238d7129d516596f9c8',
        },
      ],
    });
    expect(receipt.postDeployReadOnlyHttpSmoke).toMatchObject({
      status: 'PASS',
      localEvidenceSha256: 'f8ee4777b34c7500a8ac7760204d0392aeacffc06a6748ec446acc635098653a',
      canonicalOrigin: 'https://nanoflow.pages.dev',
      credentialsUsed: false,
      productionBusinessWritesBySmoke: 0,
      authenticatedBusinessAcceptanceProven: false,
    });
    expect(receipt.postDeployReadOnlyHttpSmoke.checks).toEqual([
      expect.objectContaining({
        slug: 'widget-summary',
        options: expect.objectContaining({ httpStatus: 200, canonicalOriginEchoed: true, preflightAccepted: true }),
        missingCredentials: expect.objectContaining({ httpStatus: 401, responseCode: 'WIDGET_TOKEN_REQUIRED', rejected: true }),
        allPassed: true,
      }),
      expect.objectContaining({
        slug: 'widget-bootstrap-ticket',
        options: expect.objectContaining({ httpStatus: 200, canonicalOriginEchoed: true, preflightAccepted: true }),
        missingCredentials: expect.objectContaining({ httpStatus: 401, responseCode: 'AUTH_REQUIRED', rejected: true }),
        allPassed: true,
      }),
    ]);
    expect(receipt.postDeployDatabaseReadback).toMatchObject({
      ledgerRowCount: 254,
      ledgerMaxVersion: '20261216104035',
      widgetDeviceCount: 16,
      widgetDeviceIdDigest: '54099e5e805b9a3de66594db361d3547',
      widgetInstanceCount: 34,
      widgetInstanceIdDigest: '73e88d66d088ca5c89bd98ab6eeb834a',
      businessIdentityDigestsUnchanged: true,
    });
    expect(receipt.postDeployDatabaseReadback.rpcAclEvidence).toMatchObject({
      owner: 'postgres',
      securityDefiner: true,
      acl: '{postgres=X/postgres,service_role=X/postgres}',
      serviceRoleExecute: true,
      anonExecute: false,
      authenticatedExecute: false,
    });
    expect(receipt.productionWrites).toMatchObject({
      migrationApplications: 1,
      edgeDeployments: 2,
      webDeployments: 0,
      postgrestProbeWrites: 0,
      postDeploySmokeBusinessWrites: 0,
    });
    expect(receipt.productionProof).toBe(false);
  });

  it('binds reusable exact-hash PostgreSQL evidence and states rollback boundaries', () => {
    const dbEvidence = manifest.localEvidence.databaseBehaviorRunner;
    expect(dbEvidence).toMatchObject({
      sha256: 'D21C2C6D523A4A69494F4AD89FB7564A61E8E1A38482264DEE1232A86890ACA1',
      initSha256: '14cd519d76eeed2d66c0a7415d8953bd76d501312ec86cbfa2fd5ce28cef701a',
      expectedInitSha256: '14cd519d76eeed2d66c0a7415d8953bd76d501312ec86cbfa2fd5ce28cef701a',
      status: 'GREEN',
      targetTestSha256: 'af0da2ce3ae5910699008cde9e61084fefbe685211d5f8cfe149f4f9654cb67d',
      sandboxId: '93cf5657-de1a-4215-a1c0-ca0b46c71d2b',
    });
    expect(dbEvidence.summary).toEqual({ total: 41, passed: 41, failed: 0, timedOut: 0, aborted: 0 });
    const audit = manifest.localEvidence.twoSessionAudit;
    expect(audit).toMatchObject({
      sha256: '28CECFD77BA54EF479EE9DA0F2AF18995D8F19C90B9F928EFFD9A44AF35FE8BC',
      status: 'GREEN',
      verify: 'OK',
      migrationSha256: '40b7a77e81713de5b1d58f1a781182af50f8a3eaa8cbe6f1081de817b7fdf607',
      testSha256: 'af0da2ce3ae5910699008cde9e61084fefbe685211d5f8cfe149f4f9654cb67d',
      cleanup: 'CLEANUP_REMAINING|0',
    });
    expect(audit.scenarios).toEqual([
      'revoke', 'rotate', 'rebind', 'uninstall', 'expiry-after-lock-wait', 'finalizer-first-then-uninstall',
    ]);
    expect(manifest.rollback.map((item: { scope: string }) => item.scope)).toEqual(['sql', 'edge', 'schema-cache']);
    expect(manifest.rollback[0].policy).toContain('reviewed forward correction');
    expect(manifest.rollback[1].policy).toContain('v20');
    expect(manifest.edge.deployAfterSql).toBe(true);
    expect(manifest.historicalRedEvidence.sha256)
      .toBe('C2E8DF3E88E609D4B34CAF91C607C2E45190C4714D34F502DD1AAF3B34DDB9AE');
    expect(manifest.historicalRedEvidence.finding).toBe('migration-ledger-snapshot-stale');
  });
});
