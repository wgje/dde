import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const require = createRequire(import.meta.url);
const guard = require(path.join(root, 'scripts/validate-migration-dry-run-rollback.cjs'));
const read = (relative: string) => JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

type LedgerRow = { version: string; name: string };
type StatementDigest = {
  version: string;
  name: string;
  statement_md5: string | null;
  statement_count: number;
  joined_lf_sha256: string;
  statement_sha256s?: string[];
};
type LedgerFixture = {
  format: string;
  projectRef: string;
  sourceGitSha: string;
  expectedGitSha: string;
  capturedAtUtc: string;
  rows: LedgerRow[];
  rowCount: number;
  canonicalRowsSha256: string;
  statementDigests: StatementDigest[];
  sourceEvidence: { ledgerContentMd5: string; resultRowCount: number };
};
type AliasProvenance = {
  origin: string;
  sourceLastByte: number;
  [key: string]: unknown;
};
type AliasEntry = {
  sourcePath: string;
  sourceVersion: string;
  sourceName: string;
  sourceSha256: string;
  sourceApplied: boolean;
  appliedAliases: LedgerRow[];
  provenance?: AliasProvenance;
};
type AliasFixture = {
  expectedProjectRef: string;
  expectedGitSha: string;
  ledgerSnapshotPath: string;
  aliases: AliasEntry[];
  productionOnly?: unknown[];
  pendingLocalMigrations?: Array<LedgerRow & { reason: string }>;
  selectedDecember7ForwardDeployment?: Record<string, unknown>;
  policyInitplanForwardDeployment?: Record<string, unknown>;
};
type ReceiptMigration = {
  path: string;
  sourceVersion: string;
  sourceSha256: string;
  sourceByteLength: number;
  remoteVersion: string;
  ledgerName: string;
  remoteJoinedLfSha256: string;
  remoteByteLength: number;
  statementsMd5: string;
  statementCount: number;
  byteRelation: 'EXACT' | 'FINAL_LF_OMISSION';
  verification: 'VERIFIED' | 'PENDING';
  exactSourceBytesTransmitted: boolean;
  sourceApplied: boolean;
  provenance?: AliasProvenance;
};
type SelectedReceipt = {
  schemaVersion: number;
  projectRef: string;
  sourceGitSha: string;
  selectedProductionApplyVerified: boolean;
  productionProof: boolean;
  productionDatabaseDDLCalls: number;
  hostedLedgerAtomicity: string;
  beforeLedgerRows: number;
  afterLedgerRows: number;
  ledgerContentMd5: string;
  runtimeSmoke: string;
  genericMigrationGate: {
    before: number;
    after: number;
    stillRed: boolean;
    pendingExemptions: number;
  };
  migrations: ReceiptMigration[];
};

type SelectedMigration = {
  sourceVersion: string;
  sourceName: string;
  path: string;
  sourceSha256: string;
  sourceByteLength: number;
  remoteVersion: string;
  remoteName: string;
  remoteByteLength: number;
  byteRelation: 'EXACT' | 'FINAL_LF_OMISSION';
  remoteJoinedLfSha256: string;
};

const sourceGitSha = '300040f7fbf62358c702b382fde182a392cf9256';
const project = 'fkhihclpghmmtbbywvoj';
const finalLfVersion = '20261207090000';
const sourceSha090 = 'd75384801c21cc68224c1ad1c4e3c9e1ed08752fe691e712d4967318707e5d28';
const remoteSha090 = 'b65dd8e5942df53dc9d37e52dacee2957b07d6bb7b4e58c8cea9dc4be4bc666c';
const exactOrigin = 'DIRECT_MCP_EXACT_SOURCE_AND_LEDGER_SHA256';
const callerLfOrigin = 'CALLER_OMITTED_TRAILING_LF_VERIFIED';

const selected: SelectedMigration[] = [
  {
    sourceVersion: '20261206040000',
    sourceName: 'offline_task_delete_domain_receipts',
    path: 'supabase/migrations/20261206040000_offline_task_delete_domain_receipts.sql',
    sourceSha256: '35466ab779c26048da21c40e2d20000e1b7b0ca34b5e19257f0cd78364dfaf48',
    sourceByteLength: 6413,
    remoteVersion: '20261207012745',
    remoteName: 'offline_task_delete_domain_receipts',
    remoteByteLength: 6413,
    byteRelation: 'EXACT',
    remoteJoinedLfSha256: '35466ab779c26048da21c40e2d20000e1b7b0ca34b5e19257f0cd78364dfaf48',
  },
  {
    sourceVersion: '20261206050000',
    sourceName: 'task_delete_replay_boundary',
    path: 'supabase/migrations/20261206050000_task_delete_replay_boundary.sql',
    sourceSha256: '25708a4da33d424acbf677c6cb83f69ad64278d7c91cd308bb3d91398c78f422',
    sourceByteLength: 11056,
    remoteVersion: '20261207013010',
    remoteName: 'task_delete_replay_boundary',
    remoteByteLength: 11056,
    byteRelation: 'EXACT',
    remoteJoinedLfSha256: '25708a4da33d424acbf677c6cb83f69ad64278d7c91cd308bb3d91398c78f422',
  },
  {
    sourceVersion: '20261206070000',
    sourceName: 'task_structure_revision',
    path: 'supabase/migrations/20261206070000_task_structure_revision.sql',
    sourceSha256: 'a3653399632c58516602e7c369599d43a3153e721876c51acd10882f9f72ca95',
    sourceByteLength: 3962,
    remoteVersion: '20261207013055',
    remoteName: 'task_structure_revision',
    remoteByteLength: 3962,
    byteRelation: 'EXACT',
    remoteJoinedLfSha256: 'a3653399632c58516602e7c369599d43a3153e721876c51acd10882f9f72ca95',
  },
  {
    sourceVersion: finalLfVersion,
    sourceName: 'connection_identity_version',
    path: 'supabase/migrations/20261207090000_connection_identity_version.sql',
    sourceSha256: sourceSha090,
    sourceByteLength: 25481,
    remoteVersion: '20261207013447',
    remoteName: 'connection_identity_version',
    remoteByteLength: 25480,
    byteRelation: 'FINAL_LF_OMISSION',
    remoteJoinedLfSha256: remoteSha090,
  },
  {
    sourceVersion: '20261207110000',
    sourceName: 'task_structure_keep_children_manifest',
    path: 'supabase/migrations/20261207110000_task_structure_keep_children_manifest.sql',
    sourceSha256: 'aa5baaf0168c355e2545ba3805be26d5201098934eccd5be1d29364e562238e0',
    sourceByteLength: 66618,
    remoteVersion: '20261207014340',
    remoteName: 'task_structure_keep_children_manifest',
    remoteByteLength: 66618,
    byteRelation: 'EXACT',
    remoteJoinedLfSha256: 'aa5baaf0168c355e2545ba3805be26d5201098934eccd5be1d29364e562238e0',
  },
];

const receipt = read('docs/audits/2026-12-07-selected-production-receipt.json') as SelectedReceipt;
const beforeLedger = read('src/tests/fixtures/20261207-ledger-before-selected-forward-plan.json') as LedgerFixture;
const beforeAliases = read('src/tests/fixtures/20261207-aliases-before-selected-forward-plan.json') as AliasFixture;
const afterLedger = read('src/tests/fixtures/20261207-ledger-after-selected-forward-plan.json') as LedgerFixture;
const afterAliases = read('src/tests/fixtures/20261207-aliases-after-selected-forward-plan.json') as AliasFixture;
const policyLedger = read('src/tests/fixtures/20261207-ledger-after-policy-initplan.json') as LedgerFixture;
const policyAliases = read('src/tests/fixtures/20261207-aliases-after-policy-initplan.json') as AliasFixture;
const currentLedger = read('scripts/migration-ledger-snapshot.json') as LedgerFixture;
const currentAliases = read('scripts/migration-version-alias-manifest.json') as AliasFixture;

function sourceFor(migration: SelectedMigration): Buffer {
  return readFileSync(path.join(root, migration.path));
}

function verifyExactBytes(source: Buffer, remoteSha256: string, remoteByteLength: number): string | null {
  if (source.length !== remoteByteLength) return 'source-length';
  if (sha256(source) !== remoteSha256.toLowerCase()) return 'source-sha';
  return null;
}

function verifyFinalLfOmission(source: Buffer, remoteSha256: string, remoteByteLength: number): string | null {
  if (source.length !== remoteByteLength + 1) return 'source-length';
  if (source[source.length - 1] !== 0x0a) return 'source-terminal-lf';
  const derived = source.subarray(0, source.length - 1);
  if (derived.length !== remoteByteLength) return 'derived-length';
  if (sha256(derived) !== remoteSha256.toLowerCase()) return 'derived-sha';
  return null;
}

function isAllowedOrigin(origin: unknown): boolean {
  return origin === exactOrigin || origin === callerLfOrigin || origin === 'UNVERIFIED';
}

function isFinalLfExceptionVersion(version: string): boolean {
  return version === finalLfVersion;
}

describe('selected December 7 production migration provenance', () => {
  it('binds the receipt to exact source/project/ledger metadata and the still-red generic gate', () => {
    expect(receipt.schemaVersion).toBe(1);
    expect(receipt.projectRef).toBe(project);
    expect(receipt.sourceGitSha).toBe(sourceGitSha);
    expect(receipt.selectedProductionApplyVerified).toBe(true);
    expect(receipt.productionProof).toBe(false);
    expect(receipt.productionDatabaseDDLCalls).toBe(5);
    expect(receipt.hostedLedgerAtomicity).toBe('UNVERIFIED');
    expect(receipt.beforeLedgerRows).toBe(219);
    expect(receipt.afterLedgerRows).toBe(224);
    expect(receipt.ledgerContentMd5).toBe('62699bff018aa17387b5d963a6c0ebaf');
    expect(receipt.runtimeSmoke).toBe('NOT_RUN');
    expect(receipt.migrations).toHaveLength(5);
    expect(receipt.genericMigrationGate).toEqual({
      before: 107,
      after: 102,
      stillRed: true,
      pendingExemptions: 0,
    });
  });

  it('binds immutable before219, after224 and the current ledger as an exact 224 prefix', () => {
    expect(beforeLedger.rowCount).toBe(219);
    expect(beforeLedger.rows).toHaveLength(219);
    expect(beforeLedger.statementDigests).toHaveLength(219);
    expect(beforeLedger.sourceGitSha).toBe('1b188d2e6d84f40e1849353e0348f0c5b9364129');
    expect(beforeLedger.expectedGitSha).toBe(beforeLedger.sourceGitSha);
    expect(beforeLedger.sourceEvidence.ledgerContentMd5).toBe('0c457de21d935aef8354882a3c8b4a10');
    expect(beforeLedger.canonicalRowsSha256).toBe('87CCBC50B428403A8887ED434145A7745594DFECE6532147014D0AD4BE2B1CD6');
    expect(beforeAliases.aliases).toHaveLength(55);

    expect(afterLedger.rowCount).toBe(224);
    expect(afterLedger.rows).toHaveLength(224);
    expect(afterLedger.statementDigests).toHaveLength(224);
    expect(afterLedger.sourceGitSha).toBe(sourceGitSha);
    expect(afterLedger.expectedGitSha).toBe(sourceGitSha);
    expect(afterLedger.sourceEvidence.ledgerContentMd5).toBe('62699bff018aa17387b5d963a6c0ebaf');
    expect(afterLedger.canonicalRowsSha256).toBe('30DC09C4FF82712FFAEF9D149A53D952F37C97EC61EA940DE13DB7C59ECD0635');
    expect(guard.canonicalRowsSha256(afterLedger.rows)).toBe(afterLedger.canonicalRowsSha256);
    for (const row of beforeLedger.rows) expect(afterLedger.rows).toContainEqual(row);
    for (const row of beforeLedger.statementDigests) expect(afterLedger.statementDigests).toContainEqual(row);

    expect(policyLedger.rowCount).toBe(225);
    expect(policyLedger.rows).toHaveLength(225);
    expect(policyLedger.statementDigests).toHaveLength(225);
    expect(policyLedger.sourceGitSha).toBe('d1dd17d457d76015e4c01481a321aa31fd99ff61');
    expect(policyLedger.sourceEvidence.ledgerContentMd5).toBe('06af86065aee8b3abafae01a236ede9c');
    expect(policyLedger.canonicalRowsSha256).toBe('DCF7FAB1DA11A94220C4D5D6547C4FF89EF910E3494F4FDAF3423D5435303272');
    expect(guard.canonicalRowsSha256(policyLedger.rows)).toBe(policyLedger.canonicalRowsSha256);
    expect(policyLedger.rows.slice(0, afterLedger.rowCount)).toEqual(afterLedger.rows);
    expect(policyLedger.statementDigests.slice(0, afterLedger.rowCount)).toEqual(afterLedger.statementDigests);

    expect(currentLedger.rows).toHaveLength(currentLedger.rowCount);
    expect(currentLedger.statementDigests).toHaveLength(currentLedger.rowCount);
    expect(currentLedger.rows.slice(0, policyLedger.rowCount)).toEqual(policyLedger.rows);
    expect(currentLedger.statementDigests.slice(0, policyLedger.rowCount)).toEqual(policyLedger.statementDigests);
    expect(guard.canonicalRowsSha256(currentLedger.rows)).toBe(currentLedger.canonicalRowsSha256);
    for (const entry of beforeAliases.aliases) expect(currentAliases.aliases).toContainEqual(entry);
  });

  it('binds each recovered December 10 alias to its local source bytes and production digest', () => {
    const expectedVersions = [
      '20261209174344', '20261209180414', '20261209180644',
      '20261209181547', '20261209183649', '20261210014438',
    ];
    const policyTargets = new Set(
      policyAliases.aliases.flatMap(entry => entry.appliedAliases.map(alias => alias.version)),
    );
    // Select the historical cohort by its exact applied target versions. Slicing the manifest
    // tail would let later aliases whose versions sort before 20261210014438 pollute this set.
    const recovered = expectedVersions.map(version => {
      const entries = currentAliases.aliases.filter(entry =>
        entry.appliedAliases.some(alias => alias.version === version),
      );
      expect(entries).toHaveLength(1);
      expect(policyTargets.has(version)).toBe(false);
      return entries[0];
    });
    const laterTargets = currentAliases.aliases
      .slice(policyAliases.aliases.length)
      .flatMap(entry => entry.appliedAliases.map(alias => alias.version))
      .filter(version => !expectedVersions.includes(version));
    expect(laterTargets.length).toBeGreaterThan(0);
    expect(recovered.flatMap(entry => entry.appliedAliases.map(row => row.version))).toEqual(expectedVersions);

    const digests = new Map(currentLedger.statementDigests.map(digest => [digest.version, digest]));
    for (const entry of recovered) {
      expect(entry.sourceApplied).toBe(false);
      expect(entry.appliedAliases).toHaveLength(1);
      const original = readFileSync(path.join(root, entry.sourcePath));
      expect(sha256(original).toUpperCase()).toBe(entry.sourceSha256);
      const [alias] = entry.appliedAliases;
      const omitsFinalLf = ['20261209174344', '20261209180414'].includes(alias.version);
      if (omitsFinalLf) expect(original.at(-1)).toBe(10);
      expect(digests.get(alias.version)).toMatchObject({
        name: alias.name,
        joined_lf_sha256: sha256(omitsFinalLf ? original.subarray(0, -1) : original).toLowerCase(),
      });
    }
  });

  it('registers exactly the real selected remote identities as aliases without claiming sourceApplied', () => {
    expect(afterAliases.aliases).toHaveLength(60);
    expect(policyAliases.aliases).toHaveLength(61);
    expect(policyAliases.aliases.slice(0, afterAliases.aliases.length)).toEqual(afterAliases.aliases);
    expect(policyAliases.expectedGitSha).toBe('d1dd17d457d76015e4c01481a321aa31fd99ff61');
    expect(policyAliases.policyInitplanForwardDeployment).toEqual({
      evidence: 'docs/audits/2026-12-07-policy-initplan-production-receipt.json',
      sourceGitSha: 'd1dd17d457d76015e4c01481a321aa31fd99ff61',
      selectedSources: 1,
      exactSourceByteMatches: 0,
      singleTerminalLfAdditions: 1,
      baselineRows: 224,
      afterRows: 225,
      ledgerContentMd5: '06af86065aee8b3abafae01a236ede9c',
    });
    expect(currentAliases.aliases.slice(0, policyAliases.aliases.length)).toEqual(policyAliases.aliases);
    expect(currentAliases.expectedGitSha).toBe(currentLedger.expectedGitSha);
    expect(currentAliases.productionOnly).toEqual([
      expect.objectContaining({
        version: '20261209175430',
        name: '20261207211500_attachment_thumbnail_object_evidence',
        reason: expect.stringContaining('exact repair is separately recorded at 20261209181547'),
      }),
    ]);
    expect(currentAliases.aliases.flatMap(entry => entry.appliedAliases).some(row => row.version === '20261209175430')).toBe(false);
    const selectedIds = new Set(selected.map(migration => `${migration.sourceVersion}:${migration.sourceName}`));
    const hostedRows = new Set(currentLedger.rows.map(row => `${row.version}:${row.name}`));
    const pending = currentAliases.pendingLocalMigrations ?? [];
    expect(pending.filter(row => selectedIds.has(`${row.version}:${row.name}`))).toEqual([]);
    for (const row of pending) {
      expect(row.reason.trim()).not.toBe('');
      expect(hostedRows.has(`${row.version}:${row.name}`)).toBe(false);
      expect(sha256(readFileSync(path.join(root, `supabase/migrations/${row.version}_${row.name}.sql`))))
        .toMatch(/^[a-f0-9]{64}$/);
    }
    expect(currentAliases.selectedDecember7ForwardDeployment).toMatchObject({
      sourceGitSha,
      evidence: 'docs/audits/2026-12-07-selected-production-receipt.json',
      selectedSources: 5,
      exactSourceByteMatches: 4,
      singleTerminalLfOmissions: 1,
      baselineRows: 219,
      afterRows: 224,
      ledgerContentMd5: '62699bff018aa17387b5d963a6c0ebaf',
    });

    for (const migration of selected) {
      const matches = currentAliases.aliases.filter(entry => entry.sourceVersion === migration.sourceVersion);
      expect(matches).toHaveLength(1);
      const entry = matches[0];
      expect(entry).toMatchObject({
        sourcePath: migration.path,
        sourceVersion: migration.sourceVersion,
        sourceName: migration.sourceName,
        sourceSha256: migration.sourceSha256.toUpperCase(),
        sourceApplied: false,
      });
      expect(entry.appliedAliases).toEqual([
        { version: migration.remoteVersion, name: migration.remoteName },
      ]);
      if (migration.byteRelation === 'EXACT') {
        expect(entry.provenance).toBeUndefined();
      } else {
        expect(entry.provenance).toMatchObject({
          kind: 'FINAL_LF_OMISSION',
          remoteJoinedLfSha256: remoteSha090.toUpperCase(),
          remoteByteLength: 25480,
          sourceByteLength: 25481,
          sourceLastByte: 10,
          origin: callerLfOrigin,
          evidence: 'docs/audits/2026-12-07-selected-production-receipt.json',
        });
        expect(isAllowedOrigin(entry.provenance?.origin)).toBe(true);
      }
    }
  });

  it('binds every receipt migration to one ledger row and one exact statement digest', () => {
    for (const migration of selected) {
      const entry = receipt.migrations.find(row => row.sourceVersion === migration.sourceVersion);
      expect(entry).toBeDefined();
      if (!entry) throw new Error('Missing receipt entry for ' + migration.sourceVersion);
      expect(entry).toMatchObject({
        path: migration.path,
        sourceVersion: migration.sourceVersion,
        sourceSha256: migration.sourceSha256.toLowerCase(),
        sourceByteLength: migration.sourceByteLength,
        remoteVersion: migration.remoteVersion,
        ledgerName: migration.remoteName,
        remoteJoinedLfSha256: migration.remoteJoinedLfSha256.toLowerCase(),
        remoteByteLength: migration.remoteByteLength,
        statementCount: 1,
        byteRelation: migration.byteRelation,
        verification: 'VERIFIED',
        exactSourceBytesTransmitted: migration.byteRelation === 'EXACT',
        sourceApplied: false,
      });
      expect(entry.statementsMd5).toMatch(/^[a-f0-9]{32}$/);
      expect(afterLedger.rows).toContainEqual({ version: migration.remoteVersion, name: migration.remoteName });
      const statement = afterLedger.statementDigests.find(row =>
        row.version === migration.remoteVersion && row.name === migration.remoteName);
      expect(statement).toBeDefined();
      expect(statement).toMatchObject({
        version: migration.remoteVersion,
        name: migration.remoteName,
        statement_count: 1,
        joined_lf_sha256: migration.remoteJoinedLfSha256.toLowerCase(),
        statement_sha256s: [migration.remoteJoinedLfSha256.toLowerCase()],
      });
      if (migration.byteRelation === 'EXACT') {
        expect(entry.provenance?.origin).toBe(exactOrigin);
      } else {
        expect(entry.provenance).toMatchObject({
          origin: callerLfOrigin,
          sourceLastByte: 10,
          actualQuerySha256: remoteSha090,
          actualQueryByteLength: 25480,
          actualQueryLastByte: 59,
          hostToolItem: 'chatcmpl-tool-881790d6dc628947',
          hostToolOrdinal: 308,
          hostToolTimestamp: '2026-12-07T01:34:47.355Z',
          platformTrimClaim: 'RETRACTED',
        });
      }
    }
  });

  it('requires exact source bytes for the four ordinary selected migrations', () => {
    for (const migration of selected.filter(row => row.byteRelation === 'EXACT')) {
      const source = sourceFor(migration);
      expect(source.length).toBe(migration.sourceByteLength);
      expect(sha256(source)).toBe(migration.sourceSha256);
      expect(source[source.length - 1]).toBe(0x0a);
      expect(verifyExactBytes(source, migration.remoteJoinedLfSha256, migration.remoteByteLength)).toBeNull();
    }
  });

  it('proves the unique 090 caller final-LF omission without trim normalization', () => {
    const migration = selected.find(row => row.sourceVersion === finalLfVersion);
    expect(migration).toBeDefined();
    if (!migration) throw new Error('Missing 090 selected migration');
    const source = sourceFor(migration);
    const derived = source.subarray(0, source.length - 1);
    expect(source.length).toBe(25481);
    expect(source[source.length - 1]).toBe(0x0a);
    expect(source[source.length - 2]).toBe(0x3b);
    expect(derived.length).toBe(25480);
    expect(derived[derived.length - 1]).toBe(0x3b);
    expect(sha256(source)).toBe(sourceSha090);
    expect(sha256(derived)).toBe(remoteSha090);
    expect(verifyFinalLfOmission(source, remoteSha090, 25480)).toBeNull();
    expect(isFinalLfExceptionVersion(finalLfVersion)).toBe(true);
  });

  it('rejects full exact classification for 090', () => {
    const migration = selected.find(row => row.sourceVersion === finalLfVersion);
    if (!migration) throw new Error('Missing 090 selected migration');
    expect(verifyExactBytes(sourceFor(migration), remoteSha090, 25480)).toBe('source-length');
  });

  it('rejects a source whose final byte is not the single terminal LF', () => {
    const migration = selected.find(row => row.sourceVersion === finalLfVersion);
    if (!migration) throw new Error('Missing 090 selected migration');
    const changed = Buffer.from(sourceFor(migration));
    changed[changed.length - 1] = 0x20;
    expect(verifyFinalLfOmission(changed, remoteSha090, 25480)).toBe('source-terminal-lf');
  });

  it('rejects two terminal LF bytes and two-byte truncation', () => {
    const migration = selected.find(row => row.sourceVersion === finalLfVersion);
    if (!migration) throw new Error('Missing 090 selected migration');
    const source = sourceFor(migration);
    expect(verifyFinalLfOmission(Buffer.concat([source, Buffer.from([0x0a])]), remoteSha090, 25480))
      .toBe('source-length');
    expect(verifyFinalLfOmission(source.subarray(0, source.length - 2), remoteSha090, 25480))
      .toBe('source-length');
  });

  it('rejects a one-byte body change even when the terminal LF is unchanged', () => {
    const migration = selected.find(row => row.sourceVersion === finalLfVersion);
    if (!migration) throw new Error('Missing 090 selected migration');
    const changed = Buffer.from(sourceFor(migration));
    changed[100] ^= 0xff;
    expect(verifyFinalLfOmission(changed, remoteSha090, 25480)).toBe('derived-sha');
  });

  it('rejects the final-LF exception for every non-090 selected source', () => {
    for (const migration of selected.filter(row => row.sourceVersion !== finalLfVersion)) {
      expect(isFinalLfExceptionVersion(migration.sourceVersion)).toBe(false);
      expect(verifyFinalLfOmission(sourceFor(migration), migration.sourceSha256, migration.sourceByteLength))
        .not.toBeNull();
    }
  });

  it('rejects unsupported origin labels and keeps 090 source and remote identities separate', () => {
    expect(isAllowedOrigin(exactOrigin)).toBe(true);
    expect(isAllowedOrigin(callerLfOrigin)).toBe(true);
    expect(isAllowedOrigin('UNVERIFIED')).toBe(true);
    expect(isAllowedOrigin('PLATFORM_TRIM')).toBe(false);
    const special = currentAliases.aliases.find(entry => entry.sourceVersion === finalLfVersion);
    expect(special?.sourceSha256.toLowerCase()).toBe(sourceSha090);
    expect(special?.appliedAliases).toHaveLength(1);
    expect(special?.sourceSha256.toLowerCase()).not.toBe(remoteSha090);
  });
});