import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const read = (relative: string) => JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const receiptPath = 'docs/audits/2026-12-07-policy-initplan-production-receipt.json';
const sourcePath = 'supabase/migrations/20261207120000_task_structure_manifest_policy_initplan.sql';
const ledgerPath = 'src/tests/fixtures/20261207-ledger-after-policy-initplan.json';
const aliasesPath = 'src/tests/fixtures/20261207-aliases-after-policy-initplan.json';
const receipt = read(receiptPath);
const source = readFileSync(path.join(root, sourcePath));
const ledger = read(ledgerPath);
const aliases = read(aliasesPath);

const sourceSha = '65dcf48448c3852c7307a69fd2314ba151b13e0bdb2117f86ba05ce83643c815';
const payloadSha = '1faa6ac9e5df0ebe92eb916097c53c3ee8f586a3b5bbbea528989eb6b427ce2d';
const failedSha = '670654c43e7c6da105a79871c59d1cae0b9dd6cd502125e59b523583282f8380';
const remoteVersion = '20261207024738';
const ledgerName = 'task_structure_manifest_policy_initplan';
const sourceVersion = '20261207120000';
const lf = Buffer.from([0x0a]);

function terminalLfProblem(bytes: Buffer): string | null {
  if (bytes.length === 0) return 'source-empty';
  if (bytes[bytes.length - 1] === 0x0a) return 'source-already-terminal-lf';
  return null;
}

function verifyExactPayload(sourceBytes: Buffer, payload: Buffer, expectedSha: string, expectedLength: number): string | null {
  const terminal = terminalLfProblem(sourceBytes);
  if (terminal) return terminal;
  if (payload.length !== sourceBytes.length + 1 || payload.length !== expectedLength) return 'payload-length';
  if (payload[payload.length - 1] !== 0x0a) return 'payload-terminal-lf';
  if (!payload.subarray(0, sourceBytes.length).equals(sourceBytes)) return 'payload-prefix';
  if (sha256(payload) !== expectedSha.toLowerCase()) return 'payload-sha';
  return null;
}

function verifyAppendedLf(sourceBytes: Buffer, expectedSha: string, expectedLength: number): string | null {
  return verifyExactPayload(sourceBytes, Buffer.concat([sourceBytes, lf]), expectedSha, expectedLength);
}

function verifyFinalLfOmission(bytes: Buffer, expectedSha: string): string | null {
  if (bytes.length === 0 || bytes[bytes.length - 1] !== 0x0a) return 'source-terminal-lf';
  const derived = bytes.subarray(0, bytes.length - 1);
  if (sha256(derived) !== expectedSha) return 'derived-sha';
  return null;
}

function verifySourceIdentity(candidate: { sourcePath: string; sourceSha256: string; sourceBytes: number; sourceLastByte: number }): string | null {
  if (candidate.sourcePath !== sourcePath) return 'source-path';
  if (candidate.sourceSha256.toLowerCase() !== sha256(source)) return 'source-sha';
  if (candidate.sourceBytes !== source.length) return 'source-bytes';
  if (candidate.sourceLastByte !== source[source.length - 1]) return 'source-last-byte';
  return null;
}

function identityProblems(candidateLedger: { rows: Array<{ version: string; name: string }>; statementDigests: Array<{ version: string; name: string }> }, candidateAliases: { aliases: Array<{ sourceVersion: string }> }): string[] {
  const problems: string[] = [];
  if (!candidateLedger.rows.some(row => row.version === remoteVersion && row.name === ledgerName)) problems.push('ledger-row-missing');
  if (!candidateLedger.statementDigests.some(row => row.version === remoteVersion && row.name === ledgerName)) problems.push('ledger-statement-missing');
  if (!candidateAliases.aliases.some(entry => entry.sourceVersion === sourceVersion)) problems.push('alias-missing');
  return problems;
}

function applyCountProblems(candidate: { productionDDLCalls: number; committedProductionMigrations: number; beforeLedgerRows: number; failedAttempt: { ledgerRows: number; initplanRows: number } }): string[] {
  const problems: string[] = [];
  if (candidate.productionDDLCalls !== 2) problems.push('ddl-call-count');
  if (candidate.committedProductionMigrations !== 1) problems.push('committed-count');
  if (candidate.failedAttempt.ledgerRows !== candidate.beforeLedgerRows) problems.push('failed-ledger-not-rolled-back');
  if (candidate.failedAttempt.initplanRows !== 0) problems.push('failed-row-as-success');
  return problems;
}

function ledgerRow(): { version: string; name: string } | undefined {
  return ledger.rows.find((row: { version: string; name: string }) =>
    row.version === remoteVersion && row.name === ledgerName);
}

function statement(): { joined_lf_sha256: string; statement_sha256s?: string[]; statement_count: number } | undefined {
  return ledger.statementDigests.find((row: { version: string; name: string }) =>
    row.version === remoteVersion && row.name === ledgerName);
}

function aliasEntry(): Record<string, unknown> | undefined {
  return aliases.aliases.find((entry: { sourceVersion: string }) => entry.sourceVersion === sourceVersion);
}

describe('policy initplan production provenance (120)', () => {
  it('binds the real receipt to the exact source and successful payload', () => {
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      projectRef: 'fkhihclpghmmtbbywvoj',
      sourceGitSha: 'd1dd17d457d76015e4c01481a321aa31fd99ff61',
      status: 'APPLIED_READBACK_VERIFIED_APP_RELEASE_STILL_HOLD',
      productionProof: false,
      productionDDLCalls: 2,
      committedProductionMigrations: 1,
      beforeLedgerRows: 224,
      afterLedgerRows: 225,
      sourcePath,
      sourceVersion,
      sourceSha256: sourceSha,
      sourceBytes: 6040,
      sourceLastByte: 59,
      remoteVersion,
      ledgerName,
      remoteSha256: payloadSha,
      remoteBytes: 6041,
      remoteLastByte: 10,
      statementCount: 1,
      byteRelation: 'SINGLE_TERMINAL_LF_ADDITION',
      exactSourceBytesTransmitted: false,
      ledgerContentMd5: '06af86065aee8b3abafae01a236ede9c',
      hostedLedgerAtomicity: 'UNVERIFIED',
      runtimeSmoke: 'NOT_RUN',
      genericHistoricalPending: 102,
      productionBusinessWrites: 0,
      productionAuthWrites: 0,
    });
    expect(source.length).toBe(6040);
    expect(source[source.length - 1]).toBe(59);
    expect(sha256(source)).toBe(sourceSha);
    expect(verifyExactPayload(source, Buffer.concat([source, lf]), payloadSha, 6041)).toBeNull();
    expect(verifySourceIdentity(receipt)).toBeNull();
  });

  it('binds the actual ledger row, statement digest and 61st alias to that payload', () => {
    expect(ledger.rowCount).toBe(225);
    expect(ledger.rows).toHaveLength(225);
    expect(ledger.statementDigests).toHaveLength(225);
    expect(ledger.sourceGitSha).toBe(receipt.sourceGitSha);
    expect(ledger.sourceEvidence.ledgerContentMd5).toBe(receipt.ledgerContentMd5);
    expect(ledgerRow()).toEqual({ version: remoteVersion, name: ledgerName });
    expect(statement()).toMatchObject({
      statement_count: 1,
      joined_lf_sha256: payloadSha,
      statement_sha256s: [payloadSha],
    });
    expect(aliases.aliases).toHaveLength(61);
    expect(aliases.expectedGitSha).toBe(receipt.sourceGitSha);
    expect(aliasEntry()).toMatchObject({
      sourcePath,
      sourceVersion,
      sourceName: ledgerName,
      sourceSha256: sourceSha.toUpperCase(),
      sourceApplied: false,
      appliedAliases: [{ version: remoteVersion, name: ledgerName }],
      provenance: {
        kind: 'SINGLE_TERMINAL_LF_ADDITION',
        remoteJoinedLfSha256: payloadSha.toUpperCase(),
        remoteByteLength: 6041,
        sourceByteLength: 6040,
        sourceLastByte: 59,
        origin: 'CALLER_APPENDED_TRAILING_LF_VERIFIED',
        evidence: receiptPath,
      },
    });
    expect(aliases.policyInitplanForwardDeployment).toEqual({
      evidence: receiptPath,
      sourceGitSha: receipt.sourceGitSha,
      selectedSources: 1,
      exactSourceByteMatches: 0,
      singleTerminalLfAdditions: 1,
      baselineRows: 224,
      afterRows: 225,
      ledgerContentMd5: receipt.ledgerContentMd5,
    });
  });

  it('records the failed caller transcription as rolled back, not committed or successful', () => {
    const failed = receipt.failedAttempt;
    expect(failed).toMatchObject({
      errorCode: '42703',
      origin: 'CALLER_TRANSCRIPTION_ERROR',
      queryBytes: 6037,
      querySha256: failedSha,
      sourceRemoval: { offset: 4863, length: 4, ascii: '.pol' },
      alsoAppendedLf: true,
      ledgerRows: 224,
      initplanRows: 0,
      oldPolicyImagesUnchanged: true,
      correctedOnlyAfterReadback: true,
    });
    const failedPayload = Buffer.concat([
      source.subarray(0, failed.sourceRemoval.offset),
      source.subarray(failed.sourceRemoval.offset + failed.sourceRemoval.length),
      lf,
    ]);
    expect(failedPayload.length).toBe(failed.queryBytes);
    expect(sha256(failedPayload)).toBe(failed.querySha256);
    expect(verifyExactPayload(source, failedPayload, payloadSha, 6041)).toBe('payload-length');
    expect(failedPayload.equals(Buffer.concat([source, lf]))).toBe(false);
    expect(applyCountProblems(receipt)).toEqual([]);
  });

  it('binds the observed row count delta to the 224-row baseline and one commit', () => {
    expect(receipt.afterLedgerRows - receipt.beforeLedgerRows).toBe(1);
    expect(receipt.failedAttempt.ledgerRows).toBe(receipt.beforeLedgerRows);
  });
});

describe('120 terminal-LF addition rejects every nearby transformation', () => {
  it('rejects a source already ending in LF', () => {
    expect(verifyAppendedLf(Buffer.concat([source, lf]), payloadSha, 6041))
      .toBe('source-already-terminal-lf');
  });

  it('rejects a missing appended LF and a second appended LF', () => {
    expect(verifyExactPayload(source, source, payloadSha, 6041)).toBe('payload-length');
    expect(verifyExactPayload(source, Buffer.concat([source, lf, lf]), payloadSha, 6041))
      .toBe('payload-length');
  });

  it('rejects a body byte change that still has one appended LF', () => {
    const changed = Buffer.from(source);
    changed[100] ^= 0xff;
    expect(verifyExactPayload(source, Buffer.concat([changed, lf]), payloadSha, 6041)).toBe('payload-prefix');
  });

  it('rejects a wrong source length or payload length', () => {
    const short = source.subarray(0, source.length - 1);
    expect(verifyAppendedLf(short, payloadSha, 6041)).toBe('payload-length');
    expect(verifyAppendedLf(source, payloadSha, 6042)).toBe('payload-length');
  });

  it('rejects a wrong source path or hash identity', () => {
    const wrongPath = clone(receipt);
    wrongPath.sourcePath = 'supabase/migrations/20261207110000_task_structure_keep_children_manifest.sql';
    expect(verifySourceIdentity(wrongPath)).toBe('source-path');
    const wrongHash = clone(receipt);
    wrongHash.sourceSha256 = '0'.repeat(64);
    expect(verifySourceIdentity(wrongHash)).toBe('source-sha');
  });

  it('rejects the failed .pol-deletion payload as the successful payload', () => {
    const failed = receipt.failedAttempt;
    const wrong = Buffer.concat([
      source.subarray(0, failed.sourceRemoval.offset),
      source.subarray(failed.sourceRemoval.offset + failed.sourceRemoval.length),
      lf,
    ]);
    expect(verifyExactPayload(source, wrong, payloadSha, 6041)).toBe('payload-length');
    expect(wrong.subarray(0, 4863).equals(source.subarray(0, 4863))).toBe(true);
    expect(wrong.subarray(4863, 4863 + 4).toString()).not.toBe('.pol');
  });

  it('does not apply the 090 final-LF omission exception to 120', () => {
    expect(verifyFinalLfOmission(source, sourceSha)).toBe('source-terminal-lf');
    const withLf = Buffer.concat([source, lf]);
    expect(verifyFinalLfOmission(withLf, payloadSha)).toBe('derived-sha');
    const special090 = aliases.aliases.find((entry: { sourceVersion: string }) => entry.sourceVersion === '20261207090000');
    expect(special090?.provenance?.kind).toBe('FINAL_LF_OMISSION');
    expect(aliasEntry()?.provenance).not.toEqual(special090?.provenance);
  });

  it('rejects treating the failed attempt as committed or as a second successful call', () => {
    const countedTwice = clone(receipt);
    countedTwice.committedProductionMigrations = 2;
    expect(applyCountProblems(countedTwice)).toContain('committed-count');
    const notRolledBack = clone(receipt);
    notRolledBack.failedAttempt.ledgerRows = receipt.afterLedgerRows;
    notRolledBack.failedAttempt.initplanRows = 1;
    expect(applyCountProblems(notRolledBack)).toEqual(expect.arrayContaining(['failed-ledger-not-rolled-back', 'failed-row-as-success']));
  });

  it('rejects a missing 120 ledger row, statement or alias', () => {
    const missingLedger = clone(ledger);
    missingLedger.rows = missingLedger.rows.filter((row: { version: string }) => row.version !== remoteVersion);
    const missingStatements = clone(missingLedger);
    missingStatements.statementDigests = missingStatements.statementDigests.filter((row: { version: string }) => row.version !== remoteVersion);
    const missingAliases = clone(aliases);
    missingAliases.aliases = missingAliases.aliases.filter((entry: { sourceVersion: string }) => entry.sourceVersion !== sourceVersion);
    expect(identityProblems(ledger, aliases)).toEqual([]);
    expect(identityProblems(missingLedger, aliases)).toContain('ledger-row-missing');
    expect(identityProblems(missingStatements, aliases)).toContain('ledger-statement-missing');
    expect(identityProblems(ledger, missingAliases)).toContain('alias-missing');
  });

  it('rejects a generic trim/normalization rule that would accept both LF directions', () => {
    const changed = Buffer.from(source);
    changed[100] ^= 0xff;
    const normalized = Buffer.from(`${changed.toString('utf8').trim()}\n`);
    expect(normalized.equals(Buffer.concat([source, lf]))).toBe(false);
    expect(verifyExactPayload(source, normalized, payloadSha, 6041)).not.toBeNull();
    expect(verifyFinalLfOmission(source, sourceSha)).toBe('source-terminal-lf');
  });
});
