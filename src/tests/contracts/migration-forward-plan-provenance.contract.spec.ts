import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const root = process.cwd();
const require = createRequire(import.meta.url);
const guard = require(path.join(root, 'scripts/validate-migration-dry-run-rollback.cjs'));
const cli = require(path.join(root, 'scripts/supabase-cli.cjs'));
const read = (relative: string) => JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
// Immutable December 1 post-apply evidence is not rewritten by a later readback.
const snapshot = read('src/tests/fixtures/20261201-ledger-after-forward-plan.json');
const currentSnapshot = read('scripts/migration-ledger-snapshot.json');
const currentTarget = currentSnapshot.sourceGitSha;
const aliases = read('src/tests/fixtures/20261201-aliases-after-forward-plan.json');
const currentAliases = read('scripts/migration-version-alias-manifest.json');
const december7BeforeLedgerPath = 'src/tests/fixtures/20261207-ledger-before-selected-forward-plan.json';
const december7BeforeAliasesPath = 'src/tests/fixtures/20261207-aliases-before-selected-forward-plan.json';
const december7BeforeSnapshot = read(december7BeforeLedgerPath);
const december7BeforeAliases = read(december7BeforeAliasesPath);
const manifest = read('scripts/migration-dry-run-manifest.json');
const productionReceiptPath = 'docs/audits/2026-12-01-production-db-chain-receipt.json';
const productionReceipt = read(productionReceiptPath);
const historicalLedgerPath = 'src/tests/fixtures/20261201-ledger-before-forward-plan.json';
const historicalAliasesPath = 'src/tests/fixtures/20261201-aliases-before-forward-plan.json';
const historicalSnapshot = read(historicalLedgerPath);
const historicalAliases = read(historicalAliasesPath);
const historicalLedgerSha256 = '149c9a693310f4a657f4ad3dc05335e7be5896112615e1663215f5f967b9bf67';
const historicalAliasesSha256 = '611bb101d04fa13f69ec0f7a1caf3f1ef5633fdd2243786b6e3eb413682258ad';
const currentLedgerContentMd5 = '3e0515943142744d1ae3b1a0b091299e';

const target = 'a5cd1519280e9d1b5a6ce29578f7ff2c95029a34';
const project = 'fkhihclpghmmtbbywvoj';
const policyInitplanSource = '20261207120000:task_structure_manifest_policy_initplan';
const now = new Date(Date.parse(currentSnapshot.capturedAtUtc) + 1000).toISOString();
const beforeNow = new Date(Date.parse(december7BeforeSnapshot.capturedAtUtc) + 1000).toISOString();
const migrations = [
  ['20261201010000_graph_integrity_and_delete_baseline.sql', 'explicit-transaction', '44299f01b89352f262f77f1df9469e2ea6c831583184247117c7197e7f99d6d7'],
  ['20261201011000_sync_replay_identity_convergence.sql', 'transaction-safe', '3c4f2d4ff85d20ce1d5f9f88ef7a4d1890e971b8f5d157956a71003d5f80c40a'],
  ['20261201012000_offline_command_retryable_domain_apply.sql', 'transaction-safe', 'fce533cc880dc71296526a9d5ab432af0c0d1c5b14f2aa1496109410266ebd21'],
  ['20261201013000_attachment_cleanup_recovery.sql', 'transaction-safe', 'eb0c9d0dad43cd01b42b8e0ad6d59168737292251cc6759e52b4c398bee4d30c'],
  ['20261201014000_graph_reference_lookup_indexes.sql', 'transaction-safe', 'c8f007eb9422aa780c7e2cf23d335018bf46febc55c2ddd4040478dc3b4fe119'],
  ['20261201015000_scheduled_maintenance_acl_convergence.sql', 'transaction-safe', 'b7b6fdf5af16abe26a0a05df906ac9dca201af81427d565426dfb2752b04a020'],
  ['20261201016000_task_mutation_semantic_convergence.sql', 'transaction-safe', '6fef11701a180c03c35e8030f565e8b8126e018964777fd4a99e67742d379746'],
  ['20261201018000_connection_tombstone_insert_guard.sql', 'explicit-transaction', '8417beb5c009a319136e9d4f5f76d5ee3ec89d91a35c33906976e1d582110706'],
  ['20261201019000_bounded_maintenance_convergence.sql', 'transaction-safe', '88216ec988aa2ab9802139af6438a84dbdfe244540a9a6fe9f9345527a03547a'],
  ['20261201020000_active_project_connection_guard.sql', 'explicit-transaction', 'c72171625e983233b955fbe8320e6cbf23d0526df8ea334f2ca2d9d746f35a75'],
  ['20261201021000_widget_notify_bounded_devices_rpc.sql', 'transaction-safe', '2f38a9a192e63c78c30ca12ccbff56dbef244ee36226ac8f8403227d24e48bf7'],
  ['20261201022000_trigger_helper_acl_convergence.sql', 'transaction-safe', '646b08268f549a38eb7809f0aaf531c75d87b66e46dfa3cb6d1529fc22ee7392'],
  ['20261201023000_task_active_project_guard.sql', 'transaction-safe', '6ee7d4e4350b9b1732b55779bb3d3f5c24f9581c42669698cdcfec570903764c'],
  ['20261201024000_read_surface_acl_convergence.sql', 'transaction-safe', '10d45d38faa6e26e546b64d8afae8c8dad045c37bcf60391a4b23b542a0687cf'],
  ['20261201025000_task_content_type_guard.sql', 'transaction-safe', '033c002e2935810e3cc9669b0d7be015f819e548f88f29cdc5dcbc678fcca718'],
  ['20261201026000_exact_duplicate_index_retirement.sql', 'transaction-safe', 'ecfaa6d062315bb3590066fa6ada070bf0b68f0a4b6ba69e2a98a27f5222f947'],
  ['20261201027000_vault_helper_owner_only.sql', 'transaction-safe', 'c846a3435b872ba73ed777ac3895cb59097337b132f5e72a6568792c904bf24f'],
  ['20261201028000_blackbox_owner_lifecycle_policy.sql', 'transaction-safe', '1e41bd4e2b43ae17f764ce0e9929ba7bab1d1501726ee4c91e20c4e94252cbd1'],
  ['20261201029000_internal_rpc_acl_retirement.sql', 'transaction-safe', '79ef4cd50df20348712370a6a380b827e7cf2128a83322af3ff07efa59785286'],
  ['20261201030000_cleanup_dispatch_correlation.sql', 'transaction-safe', 'd9aa85c5e54b7a4a498079ac25aca96efa71a85d17c855b473f24bffcbe68a66'],
  ['20261201031000_cas_soft_delete_convergence.sql', 'transaction-safe', '1443f868bde461b4b25ee97fa48e23533a6daf6cfc5933183adb2444760252c6'],
] as const;

// Actual official apply/readback identities, not planned source versions.
const verifiedApplications = [
  ['20261201010000_graph_integrity_and_delete_baseline.sql', '20261201060503', '2a79faa9b5ee8bf61cf62dddf81d139a'],
  ['20261201011000_sync_replay_identity_convergence.sql', '20261201060519', '95613b8d000fa5add1282e27c5f29ab7'],
  ['20261201012000_offline_command_retryable_domain_apply.sql', '20261201060534', 'b66688b4547ae92c3cfdc96e6ba26bb4'],
  ['20261201013000_attachment_cleanup_recovery.sql', '20261201060549', '8aaea40a306a50c28b3322583b7f1568'],
  ['20261201014000_graph_reference_lookup_indexes.sql', '20261201060603', '7e5a8bde7c8a2d1637df2b24dbe68e53'],
  ['20261201015000_scheduled_maintenance_acl_convergence.sql', '20261201060618', 'a0407de23c49221137d3bfc58f2d1f8f'],
  ['20261201016000_task_mutation_semantic_convergence.sql', '20261201060633', '812efb3fea833ba57ce06593eeed0c1b'],
  ['20261201018000_connection_tombstone_insert_guard.sql', '20261201060649', 'fcaa5d54790f27ba7bcaa51803ef25ac'],
  ['20261201019000_bounded_maintenance_convergence.sql', '20261201060706', 'd5b1c40c960e74df393681fb93ea3ad4'],
  ['20261201020000_active_project_connection_guard.sql', '20261201060721', 'e4e362b3ebf6d5d6f9b210364f76c3e6'],
  ['20261201021000_widget_notify_bounded_devices_rpc.sql', '20261201060736', '2d7e040749219287978db028671cd370'],
  ['20261201022000_trigger_helper_acl_convergence.sql', '20261201060753', '08e6a3841c36e905faf9bd120c80c099'],
  ['20261201023000_task_active_project_guard.sql', '20261201060808', '5b4fa81714f5694e8c864e2fd4a1c435'],
  ['20261201024000_read_surface_acl_convergence.sql', '20261201060824', '83008dd865925b8669cd4efe60144165'],
  ['20261201025000_task_content_type_guard.sql', '20261201060839', '841e4f51cc0d376aa778a2a35b488b28'],
  ['20261201026000_exact_duplicate_index_retirement.sql', '20261201060855', '3cfb524d4d3c0480b227ffc464bd5021'],
  ['20261201027000_vault_helper_owner_only.sql', '20261201060911', '7ee06d8521745b9846c268c084743299'],
  ['20261201028000_blackbox_owner_lifecycle_policy.sql', '20261201060926', '789b3630eb16e654c72c06a14f0ca1d4'],
  ['20261201029000_internal_rpc_acl_retirement.sql', '20261201060941', '225d5b9d2672e540c849fc8f60ee6a2b'],
  ['20261201030000_cleanup_dispatch_correlation.sql', '20261201060956', '1bb27faf745150eec56ce5e74ab44c5c'],
  ['20261201031000_cas_soft_delete_convergence.sql', '20261201061013', '490268b3a55d12427e78bf08133e1780'],
] as const;

function validate() {
  return guard.validate({ root, manifest: path.join(root, 'scripts/migration-dry-run-manifest.json'),
    aliasManifest: path.join(root, 'scripts/migration-version-alias-manifest.json'),
    ledgerSnapshot: path.join(root, 'scripts/migration-ledger-snapshot.json'), currentTargetSha: currentTarget, now });
}

function validateBeforeSelected() {
  return guard.validate({ root, manifest: path.join(root, 'scripts/migration-dry-run-manifest.json'),
    aliasManifest: path.join(root, december7BeforeAliasesPath),
    ledgerSnapshot: path.join(root, december7BeforeLedgerPath), currentTargetSha: currentTarget, now: beforeNow });
}

describe('2026-12-01 migration forward-plan provenance', () => {
  it('preserves the immutable named pre-apply 197-row snapshot and old aliases', () => {
    expect(createHash('sha256').update(readFileSync(path.join(root, historicalLedgerPath))).digest('hex')).toBe(historicalLedgerSha256);
    expect(createHash('sha256').update(readFileSync(path.join(root, historicalAliasesPath))).digest('hex')).toBe(historicalAliasesSha256);
    expect(historicalSnapshot.sourceGitSha).toBe(target);
    expect(historicalSnapshot.expectedGitSha).toBe(target);
    expect(historicalSnapshot.projectRef).toBe(project);
    expect(historicalSnapshot.rows).toHaveLength(197);
    expect(historicalSnapshot.statementDigests).toHaveLength(197);
    expect(guard.canonicalRowsSha256(historicalSnapshot.rows)).toBe(historicalSnapshot.canonicalRowsSha256);
    const lines = historicalSnapshot.statementDigests.map((row: { version: string; name: string; statement_md5: string | null }) =>
      `${row.version}:${row.name}:${row.statement_md5 ?? '<null>'}`).join('\n');
    expect(createHash('md5').update(lines).digest('hex')).toBe('8588c4935013db77e91683062b1c3228');
    expect(historicalSnapshot.sourceEvidence.ledgerContentMd5).toBe('8588c4935013db77e91683062b1c3228');
    expect(historicalSnapshot.sourceEvidence.captureMethod).toMatch(/checksum-attested.*direct MCP/);
    expect(historicalSnapshot.maxAgeSeconds).toBe(86400);
    expect(historicalAliases.aliases).toHaveLength(33);
    expect(historicalAliases.retiredAliasDeclarations).toHaveLength(10);
    expect(createHash('sha256').update(JSON.stringify(historicalAliases.aliases)).digest('hex'))
      .toBe('4d77b2ae57f66b8d2704876878b6f26690b2760492d00a8dc74ee2410a8a0c99');
  });

  it('binds the post-apply 218-row snapshot to the actual MCP checksum without rewriting historical evidence', () => {
    expect(snapshot.sourceGitSha).toBe(target);
    expect(snapshot.expectedGitSha).toBe(target);
    expect(aliases.expectedGitSha).toBe(target);
    expect(snapshot.projectRef).toBe(project);
    expect(aliases.expectedProjectRef).toBe(project);
    expect(snapshot.rowCount).toBe(218);
    expect(snapshot.rows).toHaveLength(218);
    expect(snapshot.statementDigests).toHaveLength(218);
    expect(guard.canonicalRowsSha256(snapshot.rows)).toBe(snapshot.canonicalRowsSha256);
    expect(snapshot.canonicalRowsSha256).toBe('3A07A5C194FC6D3DF80368C8543A67ADC4AFFF6009D50BF49944FCC7ABFFCF70');
    expect(snapshot.capturedAtUtc).toBe('2026-12-01T06:13:14.736254Z');
    expect(snapshot.rows.map((row: { version: string }) => row.version).sort().at(-1)).toBe('20261201061013');
    const lines = snapshot.statementDigests.map((row: { version: string; name: string; statement_md5: string | null }) =>
      `${row.version}:${row.name}:${row.statement_md5 ?? '<null>'}`).join('\n');
    expect(createHash('md5').update(lines).digest('hex')).toBe(currentLedgerContentMd5);
    expect(snapshot.sourceEvidence.ledgerContentMd5).toBe(currentLedgerContentMd5);
    expect(snapshot.sourceEvidence.tool).toBe('mcp__supabase.execute_sql');
    expect(snapshot.sourceEvidence.queryId).toBe('direct-mcp-db-chain-forward21-20261201-readback');
    expect(snapshot.sourceEvidence.captureMethod).toMatch(/independently checksum-attested by fresh direct MCP/);
    expect(snapshot.sourceEvidence.resultRowCount).toBe(218);
    expect(snapshot.maxAgeSeconds).toBe(86400);
    for (const old of historicalSnapshot.rows) expect(snapshot.rows).toContainEqual(old);
    for (const old of historicalSnapshot.statementDigests) expect(snapshot.statementDigests).toContainEqual(old);
  });

  it('binds the production receipt to exact official source bytes and the same attestation', () => {
    expect(productionReceipt.projectRef).toBe(project);
    expect(productionReceipt.sourceBaselineGitSha).toBe(target);
    expect(productionReceipt.directMcpAttestation).toEqual({
      capturedAtUtc: snapshot.capturedAtUtc, beforeLedgerRows: historicalSnapshot.rowCount,
      afterLedgerRows: snapshot.rowCount, maxVersion: '20261201061013', ledgerContentMd5: currentLedgerContentMd5,
    });
    expect(productionReceipt.migrations).toHaveLength(migrations.length);
    expect(productionReceipt.actualCatalogCounts).toEqual({
      publicFunctions: 125, publicTables: 42, publicViews: 4, publicUserTriggers: 44, indexes: 142, policies: 74,
    });
    expect(productionReceipt.productionBusinessWritesByTask).toBe(0);
    expect(productionReceipt.productionAuthUserMutationsByTask).toBe(0);
    expect(productionReceipt.productionStorageObjectMutationsByTask).toBe(0);
    expect(aliases.forwardDeployment).toMatchObject({
      verifiedAtUtc: snapshot.capturedAtUtc, evidence: productionReceiptPath,
      selectedSources: migrations.length, exactServerStatementByteMatches: migrations.length,
      ledgerContentMd5: currentLedgerContentMd5, beforeRows: historicalSnapshot.rowCount,
      afterRows: snapshot.rowCount, preForwardFixture: historicalAliasesPath,
    });
  });

  it.each(migrations)('classifies %s without granting transaction-safe exceptions', (name, category) => {
    const relative = `supabase/migrations/${name}`;
    expect(guard.classifyMigration(readFileSync(path.join(root, relative), 'utf8')).category).toBe(category);
    const entries = manifest.entries.filter((entry: { path: string }) => entry.path === relative);
    if (category === 'transaction-safe') expect(entries).toEqual([]);
    else expect(entries).toEqual([expect.objectContaining({ category, requiresDataSafetyExport: true })]);
  });

  it('binds every selected forward file to its exact bytes in the review plan', () => {
    const selected = readdirSync(path.join(root, 'supabase/migrations'))
      .filter(name => /^20261201\d{6}_.*\.sql$/.test(name)).sort();
    expect(migrations).toHaveLength(21);
    expect(selected).toEqual(migrations.map(([name]) => name).sort());
    const plan = readFileSync(path.join(root, 'docs/audits/2026-12-01-migration-forward-plan.md'), 'utf8');
    for (const [name, category] of migrations) {
      const digest = createHash('sha256').update(readFileSync(path.join(root, 'supabase/migrations', name))).digest('hex');
      expect(plan).toContain(`| \`${name}\` | \`${digest}\` | \`${category}\` |`);
    }
  });

  it('preserves all 21 root-reviewed forward hashes independently of the plan text', () => {
    for (const [name, , digest] of migrations) {
      expect(createHash('sha256').update(readFileSync(path.join(root, 'supabase/migrations', name))).digest('hex')).toBe(digest);
    }
  });

  it('keeps the pre-apply candidate absence scoped to its immutable historical fixture', () => {
    expect(historicalSnapshot.rowCount).toBe(197);
    for (const [name] of migrations) {
      expect(historicalSnapshot.rows.some((row: { version: string }) => row.version === name.slice(0, 14))).toBe(false);
    }
  });

  it.each(migrations)('binds applied %s through its exact source alias and one official statement', (name, _category, digest) => {
    const relative = `supabase/migrations/${name}`;
    const sourceVersion = name.slice(0, 14);
    const sourceName = name.slice(15, -4);
    const entries = aliases.aliases.filter((entry: { sourcePath: string }) => entry.sourcePath === relative);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry).toMatchObject({ sourcePath: relative, sourceVersion, sourceName, sourceApplied: false });
    expect(entry.sourceSha256.toLowerCase()).toBe(digest);
    expect(entry.appliedAliases).toHaveLength(1);
    const applied = entry.appliedAliases[0];
    const verified = verifiedApplications.find(([source]) => source === name);
    expect(verified).toBeDefined();
    if (!verified) throw new Error(`Missing verified application for ${name}`);
    expect(applied).toEqual({ version: verified[1], name: sourceName });
    expect(applied.version).not.toBe(sourceVersion);
    const plan = readFileSync(path.join(root, 'docs/audits/2026-12-01-migration-forward-plan.md'), 'utf8');
    expect(plan).toContain(`| \`${name}\` | \`${verified[1]}\` | \`${verified[2]}\` |`);
    expect(snapshot.rows).toContainEqual({ version: applied.version, name: applied.name });
    const evidence = snapshot.statementDigests.filter((row: { version: string; name: string }) =>
      row.version === applied.version && row.name === applied.name);
    expect(evidence).toHaveLength(1);
    expect(evidence[0].statement_count).toBe(1);
    expect(evidence[0].statement_md5).toBe(verified[2]);
    expect(evidence[0].statement_sha256s).toEqual([digest]);
    expect(evidence[0].joined_lf_sha256).toBe(digest);
    const verifiedReceipt = productionReceipt.migrations.filter((row: { path: string }) => row.path === relative);
    expect(verifiedReceipt).toEqual([expect.objectContaining({
      path: relative, sourceSha256: digest, ledgerName: sourceName, remoteVersion: verified[1],
      statementsMd5: verified[2], ledgerSourceSha256: digest, state: 'verified',
    })]);
  });

  it('keeps the historical alias ledger and December 1 pending baseline red without current-snapshot drift', () => {
    expect(aliases.aliases).toHaveLength(historicalAliases.aliases.length + migrations.length);
    for (const old of historicalAliases.aliases) expect(aliases.aliases).toContainEqual(old);
    expect(aliases.retiredAliasDeclarations).toEqual(historicalAliases.retiredAliasDeclarations);
    expect(aliases.productionOnly ?? []).toEqual([]);
    expect(aliases.pendingLocalMigrations ?? []).toEqual([]);
    const result = validateBeforeSelected();
    expect(result.errors.filter((error: string) => error.startsWith('migration-ledger-unexplained-production-row:'))).toEqual([]);
    const pending = result.errors.filter((error: string) => error.startsWith('migration-ledger-unapplied-local-version:'));
    // Historical witness: 107 pre-existing unapplied sources plus the new relation-kind migration.
    // The later 120 apply must not rewrite this frozen fixture: 120 itself remains pending there.
    expect(pending.filter((error: string) => !error.includes(policyInitplanSource)).length).toBeGreaterThanOrEqual(108);
    expect(pending.filter((error: string) => error.includes(policyInitplanSource))).toHaveLength(1);
    expect(result.errors).toEqual(pending);
    const pendingSources = [
      '20261206040000:offline_task_delete_domain_receipts',
      '20261206050000:task_delete_replay_boundary',
      '20261206070000:task_structure_revision',
      '20261207090000:connection_identity_version',
      '20261207110000:task_structure_keep_children_manifest',
      '20261211001935:connection_relation_kind',
    ];
    for (const source of pendingSources) {
      expect(pending.filter((error: string) => error.includes(source))).toHaveLength(1);
    }
    for (const [name] of migrations) {
      expect(pending.some((error: string) => error.includes(`${name.slice(0, 14)}:${name.slice(15, -4)}`))).toBe(false);
    }
    expect(result.report.ledgerSnapshot.rowCount).toBe(december7BeforeSnapshot.rowCount);
  });

  it('requires exact archive bytes and a matching statement digest for observed production-only rows', () => {
    const entry = currentAliases.productionOnly.find((candidate: { version: string }) =>
      candidate.version === '20261217132257');
    expect(entry).toBeDefined();
    const identity = { version: entry.version, name: entry.name };
    const rows = currentSnapshot.rows.some((row: { version: string; name: string }) => row.version === identity.version && row.name === identity.name)
      ? currentSnapshot.rows
      : [...currentSnapshot.rows, identity];
    const archiveRoot = mkdtempSync(path.join(tmpdir(), 'nanoflow-ledger-archive-'));
    const fixturePath = path.join(archiveRoot, 'ledger.json');
    const aliasesPath = path.join(archiveRoot, 'aliases.json');
    const validateFixture = (statementSha256: string, archivePath = entry.archivePath) => {
      writeFileSync(fixturePath, JSON.stringify({
        ...currentSnapshot,
        rows,
        rowCount: rows.length,
        canonicalRowsSha256: guard.canonicalRowsSha256(rows),
        sourceEvidence: { ...currentSnapshot.sourceEvidence, resultRowCount: rows.length },
        statementDigests: [ ...currentSnapshot.statementDigests.filter((digest: { version: string; name: string }) => digest.version !== identity.version || digest.name !== identity.name), {
          ...identity, statement_count: 1, joined_lf_sha256: statementSha256,
        }],
      }));
      writeFileSync(aliasesPath, JSON.stringify({
        ...currentAliases,
        productionOnly: currentAliases.productionOnly.map((candidate: { version: string }) =>
          candidate.version === identity.version ? { ...entry, archivePath } : candidate),
      }));
      return guard.validate({
        root, manifest: path.join(root, 'scripts/migration-dry-run-manifest.json'),
        aliasManifest: aliasesPath, ledgerSnapshot: fixturePath, currentTargetSha: currentTarget, now,
      }).errors as string[];
    };

    try {
      const pair = identity.version + ':' + identity.name;
      expect(validateFixture(entry.statementSha256).filter(error => error.includes(pair))).toEqual([]);
      expect(validateFixture('0'.repeat(64))).toContain('migration-ledger-archive-statement-mismatch:' + pair);
      expect(validateFixture(entry.statementSha256, 'supabase/migrations/archive/missing.sql'))
        .toContain('migration-ledger-archive-unavailable:' + pair);
      expect(validateFixture(entry.statementSha256, 'supabase/migrations/archive/../../../../outside.sql'))
        .toContain('migration-ledger-archive-declaration-invalid:' + pair);
    } finally {
      unlinkSync(fixturePath);
      unlinkSync(aliasesPath);
      rmdirSync(archiveRoot);
    }
  });

  it('keeps the current generic report red only for locally unapplied sources', () => {
    const result = validate();
    expect(result.errors.filter((error: string) => error.startsWith('migration-ledger-unexplained-production-row:'))).toEqual([]);
    const pending = result.errors.filter((error: string) => error.startsWith('migration-ledger-unapplied-local-version:'));
    expect(pending.length).toBeGreaterThan(0);
    expect(result.errors).toEqual(pending);
    expect(result.report.ledgerSnapshot.rowCount).toBe(currentSnapshot.rowCount);
  });

  it('binds the Widget register readback to the canonical rows and migration source bytes', () => {
    const receipt = read('docs/audits/2026-12-11-production-ledger-widget-register-readback.json');
    expect(receipt).toMatchObject({ projectRef: project, beforeRows: 240, afterRows: 246, productionWrites: 0 });
    expect(receipt.sources).toHaveLength(receipt.afterRows - receipt.beforeRows);
    for (const entry of receipt.sources as Array<{
      sourcePath: string;
      sourceSha256: string;
      comparison: string;
      digest: { version: string; name: string; joined_lf_sha256: string; source_bytes: number };
    }>) {
      const { version, name } = entry.digest;
      expect(currentSnapshot.rows).toContainEqual({ version, name });
      expect(currentSnapshot.statementDigests).toContainEqual(entry.digest);
      const source = readFileSync(path.join(root, entry.sourcePath));
      expect(createHash('sha256').update(source).digest('hex')).toBe(entry.sourceSha256);
      let stored = source;
      if (entry.comparison === 'SINGLE_TERMINAL_LF_OMISSION') {
        expect(source.at(-1)).toBe(10);
        stored = source.subarray(0, -1);
      } else {
        expect(entry.comparison).toBe('EXACT_BYTES');
      }
      expect(stored.length).toBe(entry.digest.source_bytes);
      expect(createHash('sha256').update(stored).digest('hex')).toBe(entry.digest.joined_lf_sha256);
      expect(currentAliases.aliases).toContainEqual(expect.objectContaining({
        sourcePath: entry.sourcePath,
        appliedAliases: expect.arrayContaining([{ version, name }]),
      }));
    }
  });

  it.each([false, true])('keeps the real current guard ahead of CLI process startup (dryRun=%s)', dryRun => {
    const invoke = vi.fn(() => { throw new Error('remote CLI must not start'); });
    const args = ['db', 'push', '--linked', ...(dryRun ? ['--dry-run'] : [])];
    const result = cli.executeCli(args, { root,
      env: { SUPABASE_PROJECT_REF: project, NANOFLOW_PUSH_TARGET_SHA: currentTarget,
        NANOFLOW_CURRENT_TARGET_SHA: currentTarget, NANOFLOW_PREFLIGHT_NOW_UTC: now },
      readLinkedProjectRef: () => project, logError: vi.fn(), invokeCliCommand: invoke });
    expect(result.spawned).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('still rejects stale/future evidence and a different project before execution', () => {
    const source = path.join(root, december7BeforeLedgerPath);
    const expired = new Date(Date.parse(december7BeforeSnapshot.capturedAtUtc) + december7BeforeSnapshot.maxAgeSeconds * 1000 + 1).toISOString();
    expect(() => guard.loadLedgerSnapshot(source, root, project, december7BeforeSnapshot.sourceGitSha, expired)).toThrow('migration-ledger-snapshot-stale');
    expect(() => guard.loadLedgerSnapshot(source, root, project, december7BeforeSnapshot.sourceGitSha, new Date(Date.parse(december7BeforeSnapshot.capturedAtUtc) - 1).toISOString()))
      .toThrow('migration-ledger-snapshot-captured-in-future');
    expect(() => guard.loadLedgerSnapshot(source, root, 'aaaaaaaaaaaaaaaaaaaa', december7BeforeSnapshot.sourceGitSha, beforeNow))
      .toThrow('migration-ledger-snapshot-project-mismatch');
  });
});


describe('December 7 direct-MCP production ledger readback (read only, immutable before fixture)', () => {
  const receipt = read('docs/audits/2026-12-07-production-ledger-readonly-receipt.json');
  it('preserves the complete immutable 218-row and alias witnesses in the before fixture', () => {
    expect(createHash('sha256').update(readFileSync(path.join(root, receipt.historicalLedgerFixture))).digest('hex'))
      .toBe('8693b8e7cae6109bbd439e2300a582ac81e866ad90229df2e0f0bf75c0c7cefb');
    expect(createHash('sha256').update(readFileSync(path.join(root, receipt.historicalAliasesFixture))).digest('hex'))
      .toBe('2afddee9afcc892faca3e84876b2920efb10ae248f91f89ca0f7a8078fbdba4d');
    for (const row of snapshot.rows) expect(december7BeforeSnapshot.rows).toContainEqual(row);
    for (const row of snapshot.statementDigests) expect(december7BeforeSnapshot.statementDigests).toContainEqual(row);
    for (const entry of aliases.aliases) expect(december7BeforeAliases.aliases).toContainEqual(entry);
    expect(december7BeforeAliases.forwardDeployment).toEqual(aliases.forwardDeployment);
  });
  it('binds the newly observed real alias to exact independently read SQL bytes', () => {
    const sha = createHash('sha256').update(readFileSync(path.join(root, receipt.sourcePath))).digest('hex');
    expect(sha).toBe('bd38c8e98d78d2f66f5c966208f8c4c5c7ea3598fd6e5e36978a8ff6d41e9615');
    expect(receipt.newRows).toEqual([expect.objectContaining({ version: '20261205045825',
      name: 'routine_completion_event_identity_guard', statement_count: 1,
      statement_md5: 'cf7e29966ed0cae0cce8022ef23c5d0f', joined_lf_sha256: sha })]);
    expect(december7BeforeAliases.aliases).toHaveLength(55);
    expect(december7BeforeAliases.aliases).toContainEqual({ sourcePath: receipt.sourcePath,
      sourceVersion: '20261205032000', sourceName: 'routine_completion_event_identity_guard',
      sourceSha256: sha.toUpperCase(), sourceApplied: false,
      appliedAliases: [{ version: '20261205045825', name: 'routine_completion_event_identity_guard' }] });
  });
  it('does not turn fresh metadata readback into authorization, deployment or business writes', () => {
    expect(december7BeforeSnapshot.sourceGitSha).toBe('1b188d2e6d84f40e1849353e0348f0c5b9364129');
    expect(december7BeforeAliases.expectedGitSha).toBe(december7BeforeSnapshot.sourceGitSha);
    expect(december7BeforeSnapshot.capturedAtUtc).toBe('2026-12-06T19:08:51.041014+00:00');
    expect(december7BeforeSnapshot.rowCount).toBe(219);
    expect(december7BeforeSnapshot.rows).toHaveLength(219);
    expect(december7BeforeSnapshot.statementDigests).toHaveLength(219);
    expect(guard.canonicalRowsSha256(december7BeforeSnapshot.rows)).toBe(december7BeforeSnapshot.canonicalRowsSha256);
    const lines = december7BeforeSnapshot.statementDigests.map((row: { version: string; name: string; statement_md5: string | null }) =>
      `${row.version}:${row.name}:${row.statement_md5 ?? '<null>'}`).join('\n');
    expect(createHash('md5').update(lines).digest('hex')).toBe('0c457de21d935aef8354882a3c8b4a10');
    expect(december7BeforeSnapshot.sourceEvidence.ledgerContentMd5).toBe(receipt.ledgerContentMd5);
    expect(receipt.historicalContentMd5).toBe(currentLedgerContentMd5);
    expect(receipt.productionWrites).toBe(0);
    expect(receipt.productionProof).toBe(false);
  });
});
