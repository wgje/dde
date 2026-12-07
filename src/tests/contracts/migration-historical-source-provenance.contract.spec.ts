import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const historicalLedgerPath = 'src/tests/fixtures/20261201-ledger-before-forward-plan.json';
const historicalAliasesPath = 'src/tests/fixtures/20261201-aliases-before-forward-plan.json';
const snapshot = JSON.parse(readFileSync(path.join(root, historicalLedgerPath), 'utf8'));
const aliases = JSON.parse(readFileSync(path.join(root, historicalAliasesPath), 'utf8'));
const december7BeforeLedgerPath = 'src/tests/fixtures/20261207-ledger-before-selected-forward-plan.json';
const december7BeforeSnapshot = JSON.parse(readFileSync(path.join(root, december7BeforeLedgerPath), 'utf8'));
const december1Snapshot = JSON.parse(readFileSync(path.join(root, 'src/tests/fixtures/20261201-ledger-after-forward-plan.json'), 'utf8'));
const december7BeforeAliasesPath = 'src/tests/fixtures/20261207-aliases-before-selected-forward-plan.json';
const december7BeforeAliases = JSON.parse(readFileSync(path.join(root, december7BeforeAliasesPath), 'utf8'));
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const normalizeBytes = (bytes: Buffer) => bytes.toString('utf8').replace(/\r\n/g, '\n').trim();

/** Exact restored remote source is provenance, not permission to replay history. */
describe('exact historical migration source restoration', () => {
  it('binds historical claims to the immutable pre-apply snapshot and alias bytes', () => {
    expect(hash(readFileSync(path.join(root, historicalLedgerPath))))
      .toBe('149c9a693310f4a657f4ad3dc05335e7be5896112615e1663215f5f967b9bf67');
    expect(hash(readFileSync(path.join(root, historicalAliasesPath))))
      .toBe('611bb101d04fa13f69ec0f7a1caf3f1ef5633fdd2243786b6e3eb413682258ad');
    expect(snapshot.rowCount).toBe(197);
    expect(snapshot.sourceEvidence.ledgerContentMd5).toBe('8588c4935013db77e91683062b1c3228');
  });

  it('preserves December 1 statements separately from the attested December 7 readback', () => {
    expect(december1Snapshot.rowCount).toBe(218);
    expect(december1Snapshot.statementDigests).toHaveLength(218);
    expect(december1Snapshot.sourceEvidence.ledgerContentMd5).toBe('3e0515943142744d1ae3b1a0b091299e');
    expect(december7BeforeSnapshot.rowCount).toBe(219);
    expect(december7BeforeSnapshot.statementDigests).toHaveLength(219);
    expect(december7BeforeSnapshot.sourceEvidence.ledgerContentMd5).toBe('0c457de21d935aef8354882a3c8b4a10');
    for (const row of december1Snapshot.rows) expect(december7BeforeSnapshot.rows).toContainEqual(row);
    for (const row of december1Snapshot.statementDigests) expect(december7BeforeSnapshot.statementDigests).toContainEqual(row);
    for (const old of snapshot.rows) expect(december7BeforeSnapshot.rows).toContainEqual(old);
    for (const old of snapshot.statementDigests) expect(december7BeforeSnapshot.statementDigests).toContainEqual(old);
    expect(december7BeforeSnapshot.sourceEvidence.restoredHistoricalSources).toEqual(snapshot.sourceEvidence.restoredHistoricalSources);
    expect(december7BeforeSnapshot.sourceEvidence.canonicalNameConflictResolutions).toEqual(snapshot.sourceEvidence.canonicalNameConflictResolutions);
    expect(december7BeforeAliases.retiredAliasDeclarations).toEqual(aliases.retiredAliasDeclarations);
    for (const row of aliases.retiredAliasDeclarations) {
      expect(december7BeforeAliases.aliases.some((entry: { sourceVersion: string }) => entry.sourceVersion === row.declaration.sourceVersion)).toBe(false);
    }
    const receipt = JSON.parse(readFileSync(path.join(root, 'docs/audits/2026-12-01-production-db-chain-receipt.json'), 'utf8'));
    expect(receipt.migrations).toHaveLength(december1Snapshot.rowCount - snapshot.rowCount);
    for (const row of receipt.migrations) {
      expect(row.state).toBe('verified');
      expect(hash(readFileSync(path.join(root, row.path)))).toBe(row.sourceSha256);
      expect(december7BeforeSnapshot.rows).toContainEqual({ version: row.remoteVersion, name: row.ledgerName });
      expect(december7BeforeSnapshot.statementDigests).toContainEqual(expect.objectContaining({
        version: row.remoteVersion, name: row.ledgerName, statement_count: 1,
        statement_sha256s: [row.sourceSha256], joined_lf_sha256: row.sourceSha256, statement_md5: row.statementsMd5,
      }));
    }
  });

  it('preserves 73 original statement byte sequences without duplicate active versions', () => {
    const restored = snapshot.sourceEvidence.restoredHistoricalSources;
    expect(restored).toHaveLength(73);
    expect(restored.filter((row: { active: boolean }) => row.active)).toHaveLength(73);
    expect(restored.filter((row: { active: boolean }) => !row.active)).toHaveLength(0);
    for (const row of restored) {
      const bytes = readFileSync(path.join(root, row.path));
      expect(hash(bytes), row.path).toBe(row.sha256);
      const ledger = snapshot.statementDigests.find((entry: { version: string; name: string }) => entry.version === row.version && entry.name === row.name);
      expect(ledger?.statement_count, row.path).toBe(1);
      expect(ledger?.joined_lf_sha256, row.path).toBe(row.sha256);
      expect(ledger?.statement_sha256s, row.path).toEqual([row.sha256]);
      expect(path.basename(row.path)).toBe(`${row.version}_${row.name}.sql`);
    }
    const active = readdirSync(path.join(root, 'supabase/migrations')).filter(name => /^\d{14}_.+\.sql$/.test(name));
    const counts = new Map<string, number>();
    for (const name of active) counts.set(name.slice(0, 14), (counts.get(name.slice(0, 14)) ?? 0) + 1);
    expect([...counts].filter(([, count]) => count > 1)).toEqual([]);
  });

  it('preserves superseded canonical bytes while activating the exact remote identities', () => {
    expect(snapshot.sourceEvidence.canonicalNameConflictResolutions).toHaveLength(2);
    for (const record of snapshot.sourceEvidence.canonicalNameConflictResolutions) {
      expect(hash(readFileSync(path.join(root, record.canonicalArchivePath)))).toBe(record.canonicalSha256);
      expect(hash(readFileSync(path.join(root, record.activeExactRemotePath)))).toBe(record.exactRemoteSha256);
      expect(record.terminalProof).toBe('two-name-conflicts-terminal-supersession-proof.json');
      expect(readdirSync(path.join(root, 'supabase/migrations'))).not.toContain(path.basename(record.canonicalOldPath));
    }
  });

  it('retains all 197 statement identities and never promotes no-op/subset records to executed sources', () => {
    expect(snapshot.statementDigests).toHaveLength(197);
    expect(snapshot.sourceEvidence.rawStatementsExportSha256)
      .toBe('e315cb8252bbc089d098f9ad7a6c6d2e24ac98fbeabb049177497d2b91d218d0');
    const retired = aliases.retiredAliasDeclarations;
    expect(retired).toHaveLength(10);
    for (const row of retired) {
      expect(aliases.aliases.some((entry: { sourceVersion: string }) => entry.sourceVersion === row.declaration.sourceVersion)).toBe(false);
      for (const applied of row.declaration.appliedAliases) {
        expect(snapshot.rows).toContainEqual(applied);
        const raw = readFileSync(path.join(root, 'supabase/migrations', `${applied.version}_${applied.name}.sql`));
        const evidence = snapshot.statementDigests.find((entry: { version: string }) => entry.version === applied.version);
        expect(hash(raw)).toBe(evidence.joined_lf_sha256);
      }
    }
    const noops = retired.filter((row: { declaration: { appliedAliases: Array<{ version: string; name: string }> } }) =>
      row.declaration.appliedAliases.every(pair => normalizeBytes(readFileSync(path.join(root, 'supabase/migrations', `${pair.version}_${pair.name}.sql`))).toLowerCase() === 'select 1;'));
    expect(noops).toHaveLength(6);
  });

  it.each(['20260509145500', '20260518162000', '20260521090000', '20260531124000', '20260531125000', '20260531130000'])(
    'adds source %s only on complete byte equivalence', version => {
      const entry = aliases.aliases.find((row: { sourceVersion: string }) => row.sourceVersion === version);
      expect(entry).toBeDefined();
      expect(entry.appliedAliases).toHaveLength(1);
      const pair = entry.appliedAliases[0];
      const source = readFileSync(path.join(root, entry.sourcePath));
      const exact = readFileSync(path.join(root, 'supabase/migrations', `${pair.version}_${pair.name}.sql`));
      expect(hash(source).toUpperCase()).toBe(entry.sourceSha256);
      expect(normalizeBytes(source)).toBe(normalizeBytes(exact));
    },
  );
});
