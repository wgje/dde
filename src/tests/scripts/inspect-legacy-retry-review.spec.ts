import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function inspectLegacyRetryReviewBackup(backup: unknown, owner: string, { details = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dde-review-inspector-')); directories.push(directory);
  const input = join(directory, 'safety-package.json');
  writeFileSync(input, JSON.stringify(backup));
  const args = ['--experimental-strip-types', resolve('scripts/inspect-legacy-retry-review.mjs'), '--input', input, '--owner', owner];
  if (details) args.push('--details');
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}
function seal<T extends { checksum: string }>(backup: T): T {
  backup.checksum = createHash('sha256').update(JSON.stringify({ ...backup, checksum: '' })).digest('hex');
  return backup;
}
function fixture() {
  return seal({ version: '2.0.0', payloadVersion: '2.0.0', type: 'full', checksum: '',
    coverage: { includesProjectData: true, includesCloudUserState: false, includesLocalState: true },
    projects: [{ id: 'p', userId: 'owner' }],
    tasks: [{ id: 'task', projectId: 'p', content: 'private business content', createdAt: '2026-12-01T00:00:00Z' }],
    localState: { legacyRetryReview: [{ ownerUserId: 'owner', reason: 'private failure content', quarantinedAt: '2026-12-01',
      item: { id: 'q', operationId: 'op', sourceUserId: 'owner', type: 'task', operation: 'upsert', projectId: 'p',
        data: { id: 'task', content: 'private business content', createdDate: '2026-12-01T00:00:00Z' } } }] } });
}

describe('offline legacy review inspector', () => {
  it('checks exact checksum, groups original identities, retains source, and never authorizes replay', () => {
    const backup = fixture();
    const before = JSON.stringify(backup);
    const report = inspectLegacyRetryReviewBackup(backup, 'owner', { details: true });
    expect(report).toMatchObject({ mode: 'inspect-only', checksumValid: true, remoteState: 'UNVERIFIED', replayAuthorized: false,
      counts: { entities: 1, evidenceVersions: 1, missingWriteIntent: 1, missingBaseline: 1, 'local-equal-observed-fields': 1 },
      groups: [{ entityId: 'task', versions: [{ queueId: 'q', operationId: 'op' }] }] });
    expect(JSON.stringify(backup)).toBe(before);
    expect(JSON.stringify(report)).not.toContain('private');
  });

  it('reports missing, different and uncomparable local observations separately', () => {
    const different = fixture(); different.tasks[0].content = 'other';
    expect(inspectLegacyRetryReviewBackup(seal(different), 'owner').counts['local-different']).toBe(1);
    const missing = fixture(); missing.tasks = [];
    expect(inspectLegacyRetryReviewBackup(seal(missing), 'owner').counts['local-missing']).toBe(1);
    const unknown = fixture(); delete (unknown.tasks[0] as { createdAt?: string }).createdAt;
    expect(inspectLegacyRetryReviewBackup(seal(unknown), 'owner').counts.unknown).toBe(1);
  });

  it('rejects tampering, unsupported formats, wrong owner, ambiguous rows and hidden operation aliases', () => {
    const tampered = fixture(); tampered.tasks[0].content = 'tampered';
    expect(() => inspectLegacyRetryReviewBackup(tampered, 'owner')).toThrow(/INSPECTION_REJECTED/);
    expect(() => inspectLegacyRetryReviewBackup(fixture(), 'foreign')).toThrow(/INSPECTION_REJECTED/);
    const unsupported = fixture(); unsupported.version = '1';
    expect(() => inspectLegacyRetryReviewBackup(seal(unsupported), 'owner')).toThrow(/INSPECTION_REJECTED/);
    const duplicate = fixture(); duplicate.tasks.push(duplicate.tasks[0]);
    expect(() => inspectLegacyRetryReviewBackup(seal(duplicate), 'owner')).toThrow(/INSPECTION_REJECTED/);
    const alias = fixture();
    const base = alias.localState.legacyRetryReview[0];
    Object.assign(base, { retainedVersions: [{ ...base, item: { ...base.item, data: { ...base.item.data, id: 'another' } } }] });
    expect(() => inspectLegacyRetryReviewBackup(seal(alias), 'owner')).toThrow(/INSPECTION_REJECTED/);
  });

  it('does not treat unknown project scope or missing coverage as an empty successful archive', () => {
    const unknown = fixture(); unknown.localState.legacyRetryReview[0].item.projectId = 'absent';
    expect(inspectLegacyRetryReviewBackup(seal(unknown), 'owner').counts.unknown).toBe(1);
    const absent = fixture(); delete (absent.localState as { legacyRetryReview?: unknown }).legacyRetryReview;
    expect(() => inspectLegacyRetryReviewBackup(seal(absent), 'owner')).toThrow(/INSPECTION_REJECTED/);
  });

  it('counts all retained versions without dropping repeated evidence or exposing business fields', () => {
    const backup = fixture();
    const base = backup.localState.legacyRetryReview[0];
    const older = { ...base, item: { ...base.item, operationId: 'older-operation',
      data: { ...base.item.data, content: 'older private content' } } };
    Object.assign(base, { retainedVersions: [older, older] });
    const report = inspectLegacyRetryReviewBackup(seal(backup), 'owner', { details: true });
    expect(report.counts).toMatchObject({ envelopes: 1, evidenceVersions: 3, entities: 1,
      'local-equal-observed-fields': 1, 'local-different': 2 });
    expect(report.groups[0].versions.map((entry: { operationId: string }) => entry.operationId))
      .toEqual(['op', 'older-operation', 'older-operation']);
    expect(JSON.stringify(report)).not.toContain('private');
  });

  it('does not claim complete history for missing, empty or populated retained evidence', () => {
    const missing = fixture();
    const empty = fixture();
    Object.assign(empty.localState.legacyRetryReview[0], { retainedVersions: [] });
    const populated = fixture();
    const original = populated.localState.legacyRetryReview[0];
    Object.assign(original, { retainedVersions: [{ ...original, item: { ...original.item, operationId: 'older' } }] });
    for (const [backup, retainedEvidenceVersions] of [[missing, 0], [empty, 0], [populated, 1]] as const) {
      const report = inspectLegacyRetryReviewBackup(seal(backup), 'owner');
      expect(report.historyCompleteness).toBe('UNVERIFIED');
      expect(report.counts.retainedEvidenceVersions).toBe(retainedEvidenceVersions);
      expect(report.replayAuthorized).toBe(false);
    }
  });

  it('rejects a backup that does not declare complete local-state coverage', () => {
    for (const coverage of [undefined, { includesProjectData: true, includesCloudUserState: false, includesLocalState: false },
      { includesProjectData: false, includesCloudUserState: false, includesLocalState: true }]) {
      const backup = fixture() as unknown as Record<string, unknown>;
      if (coverage === undefined) delete backup.coverage;
      else backup.coverage = coverage;
      expect(() => inspectLegacyRetryReviewBackup(seal(backup as { checksum: string }), 'owner'))
        .toThrow(/INSPECTION_REJECTED/);
    }
  });

  it('accepts retained later evidence under the original queue ID without treating it as empty', () => {
    const backup = fixture();
    const base = backup.localState.legacyRetryReview[0];
    Object.assign(base, { retainedVersions: [{ ...base, item: { ...base.item, operationId: 'later-op',
      data: { ...base.item.data, id: 'another-task' } } }] });
    const report = inspectLegacyRetryReviewBackup(seal(backup), 'owner');
    expect(report.counts).toMatchObject({ envelopes: 1, evidenceVersions: 2, retainedEvidenceVersions: 1, entities: 2 });
    expect(report.historyCompleteness).toBe('UNVERIFIED');
  });

  it('rejects mismatched entity project ownership even with a valid checksum', () => {
    const backup = fixture();
    backup.projects.push({ id: 'other', userId: 'owner' });
    backup.tasks[0].projectId = 'other';
    expect(() => inspectLegacyRetryReviewBackup(seal(backup), 'owner')).toThrow(/INSPECTION_REJECTED/);
  });

  it('runs the real CLI with no mutation or payload leakage and fails closed without an explicit owner', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dde-review-inspector-')); directories.push(directory);
    const input = join(directory, 'safety-package.json');
    const bytes = JSON.stringify(fixture()); writeFileSync(input, bytes);
    const script = resolve('scripts/inspect-legacy-retry-review.mjs');
    const result = spawnSync(process.execPath, ['--experimental-strip-types', script, '--input', input, '--owner', 'owner'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.groups).toBeUndefined();
    expect(result.stdout).not.toContain('private');
    expect(report.sourceFileSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(readFileSync(input, 'utf8')).toBe(bytes);
    const rejected = spawnSync(process.execPath, ['--experimental-strip-types', script, '--input', input], { encoding: 'utf8' });
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('INSPECTION_REJECTED');
    expect(rejected.stderr).not.toContain(input);
    expect(readFileSync(input, 'utf8')).toBe(bytes);
  });
});
