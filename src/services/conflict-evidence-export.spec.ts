import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { ConflictRecord } from './conflict-storage.helpers';
import type { Project } from '../models';
import type { ConflictResolutionFailureView } from './project-operation-conflict.types';
import {
  buildConflictEvidenceExport,
  canonicalizeJson,
  computeConflictEvidenceBodyDigest,
  canonicalizeJsonWithLegacyLocaleKeys,
  verifyLegacyConflictEvidenceBodyDigest,
  CONFLICT_EVIDENCE_CANONICALIZATION,
  CONFLICT_EVIDENCE_CANONICALIZATION_V1,
  createConflictRecordFullFingerprint,
  sanitizeConflictEvidence,
  sha256Hex,
  toConflictEvidenceSources,
  utf8ByteLength,
  CONFLICT_EVIDENCE_MAX_DEPTH,
  type ConflictEvidenceExportBody,
  type ConflictEvidenceExportV1,
} from './conflict-evidence-export';

/** Signed body of a downloaded artifact (everything except `integrity`). */
function emittedBodyOf(pkg: ConflictEvidenceExportV1): ConflictEvidenceExportBody {
  const { integrity: _integrity, ...body } = pkg;
  return body;
}
const nodeDigest = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(createHash('sha256').update(Buffer.from(bytes)).digest());

function project(id: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: `项目 ${id}`,
    tasks: [{
      id: `task-${id}-a`, title: '任务 A', content: '内容 A', stage: null, parentId: null,
      order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1',
      createdDate: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    }],
    connections: [{
      id: 'conn-1', source: 'task-1', target: 'task-2', title: '本地连接',
      description: 'local', createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z', identityVersion: 1,
    }],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    version: 3,
    ...overrides,
  } as Project;
}

function remoteProject(): Project {
  return project('proj-1', {
    name: '项目 proj-1 云端',
    connections: [{
      id: 'conn-2', source: 'task-1', target: 'task-2', title: '云端连接',
      description: 'remote', createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-05T00:00:00.000Z', identityVersion: 1, deletedAt: null,
    }],
    updatedAt: '2026-01-05T00:00:00.000Z',
    version: 7,
  } as unknown as Partial<Project>);
}

function conflictRecord(overrides: Partial<ConflictRecord> = {}): ConflictRecord {
  return {
    projectId: 'proj-1',
    ownerUserId: 'owner-a',
    localProject: project('proj-1'),
    remoteProject: remoteProject(),
    remoteSnapshotFresh: true,
    conflictedAt: '2026-01-06T00:00:00.000Z',
    localVersion: 3,
    remoteVersion: 7,
    reason: 'version_mismatch',
    conflictedFields: ['connections'],
    pendingTaskDeleteIds: ['task-9'],
    pendingTaskDeleteBaseUpdatedAtMap: { 'task-9': '2026-01-03T00:00:00.000Z', 'task-8': null },
    operationConflicts: [{
      entityType: 'connection', entityId: 'conn-1', operationId: 'op-1',
      localEntity: { id: 'conn-1', source: 'task-1', target: 'task-2' },
      message: '连接身份冲突', conflictedAt: '2026-01-06T00:00:00.000Z', reason: 'identity-conflict',
    }],
    deferredOperationConflicts: [],
    deferredConflictSnapshots: [],
    historicalConflictSnapshots: [{ conflictedAt: '2026-01-04T00:00:00.000Z', localProject: project('proj-1'), localVersion: 1 }],
    historicalOperationConflicts: [],
    retiredLocalHandoffs: [{
      ownerUserId: 'owner-a', projectId: 'proj-1', actionId: 'act-1', operationId: 'op-1',
      payloadDigest: 'sha256:aa', conflictFingerprint: 'fp-1', reservationId: 'res-1',
    }],
    acknowledged: false,
    unknownVendorField: { keep: 'this' },
    ...overrides,
  } as ConflictRecord;
}

const BASE_INPUT = {
  projectId: 'proj-1',
  ownerUserId: 'owner-a',
  authFenceDigest: 'sha256:fence',
  sessionGeneration: 4,
  exportedAt: '2026-01-07T00:00:00.000Z',
};

describe('conflict-evidence-export', () => {
  it('preserves both legacy-v1 relations with all fields and no inferred semantics', async () => {
    const record = conflictRecord();
    const sources = toConflictEvidenceSources({ indexedDb: record, fallback: null });
    const pkg = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources, mergeFailure: null },
      { digestBytes: nodeDigest },
    );

    const json = JSON.stringify(pkg);
    expect(json).toContain('conn-1');
    expect(json).toContain('conn-2');
    expect(pkg.originals.localProject?.connections?.[0]).toMatchObject({
      id: 'conn-1', title: '本地连接', identityVersion: 1,
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    expect(pkg.originals.remoteProject?.connections?.[0]).toMatchObject({
      id: 'conn-2', title: '云端连接', identityVersion: 1, deletedAt: null,
      updatedAt: '2026-01-05T00:00:00.000Z',
    });
    expect(pkg.sources.indexedDb?.record).toMatchObject({ unknownVendorField: { keep: 'this' } });
    expect(pkg.evidence.historicalConflictSnapshots).toHaveLength(1);
    expect(pkg.evidence.retiredLocalHandoffs).toHaveLength(1);
    expect(pkg.evidence.pendingTaskDeleteBaseUpdatedAtMap).toEqual({
      'task-9': '2026-01-03T00:00:00.000Z', 'task-8': null,
    });
    expect(pkg.semantics).toEqual({
      relationTypeInferred: false, identityVersionUpgraded: false, originalDeleted: false,
      conflictRetired: false, conflictAdvanced: false, cloudWriteAttempted: false,
    });
    expect(pkg.restorable).toBe(false);
    expect(pkg.conflict.storageAmbiguous).toBe(false);
    expect(pkg.conflict.source).toBe('indexedDB');
  });

  it('keeps both distinct sources instead of merging them', async () => {
    const indexed = conflictRecord();
    const fallback = conflictRecord({ localVersion: 4, acknowledged: true });
    const sources = toConflictEvidenceSources({ indexedDb: indexed, fallback });
    const pkg = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources, mergeFailure: null },
      { digestBytes: nodeDigest },
    );

    expect(pkg.conflict.source).toBe('both');
    expect(pkg.conflict.storageAmbiguous).toBe(true);
    expect(pkg.sources.indexedDb?.record.localVersion).toBe(3);
    expect(pkg.sources.fallback?.record.localVersion).toBe(4);
  });

  it('binds the full record: handoff, deferred and acknowledged changes alter the fingerprint', () => {
    const base = createConflictRecordFullFingerprint(conflictRecord());
    expect(createConflictRecordFullFingerprint(conflictRecord({ acknowledged: true }))).not.toBe(base);
    expect(createConflictRecordFullFingerprint(conflictRecord({
      deferredConflictSnapshots: [{ conflictedAt: '2026-01-05T00:00:00.000Z', localProject: project('proj-1'), localVersion: 2 }],
    }))).not.toBe(base);
    expect(createConflictRecordFullFingerprint(conflictRecord({
      localHandoff: {
        ownerUserId: 'owner-a', projectId: 'proj-1', actionId: 'act-2', operationId: 'op-2',
        payloadDigest: 'sha256:bb', conflictFingerprint: 'fp-2', state: 'required',
        reservationId: null, reservedAt: null, transitionedAt: '2026-01-06T00:00:00.000Z',
      },
    } as unknown as Partial<ConflictRecord>))).not.toBe(base);
    expect(createConflictRecordFullFingerprint(conflictRecord({ unknownVendorField: { keep: 'other' } } as unknown as Partial<ConflictRecord>)))
      .not.toBe(base);
  });

  it('is deterministic and changes when a neutral property changes', async () => {
    const sources = toConflictEvidenceSources({ indexedDb: conflictRecord(), fallback: null });
    const first = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources, mergeFailure: null }, { digestBytes: nodeDigest });
    const second = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources, mergeFailure: null }, { digestBytes: nodeDigest });
    expect(second.integrity.canonicalSha256).toBe(first.integrity.canonicalSha256);
    expect(second.integrity.canonicalByteLength).toBe(first.integrity.canonicalByteLength);

    const changedSources = toConflictEvidenceSources({
      indexedDb: conflictRecord({ reason: 'concurrent_edit' }), fallback: null,
    });
    const changed = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources: changedSources, mergeFailure: null }, { digestBytes: nodeDigest });
    expect(changed.integrity.canonicalSha256).not.toBe(first.integrity.canonicalSha256);
  });

  it('records anomalies and folds their metadata into the digest', async () => {
    const withAnomaly = conflictRecord({
      localProject: { ...project('proj-1'), extraAnomaly: Number.NaN } as unknown as Project,
    } as unknown as Partial<ConflictRecord>);
    const anomalous = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources: toConflictEvidenceSources({ indexedDb: withAnomaly, fallback: null }), mergeFailure: null },
      { digestBytes: nodeDigest },
    );
    expect(anomalous.integrity.rawEncoding.anomalyCount).toBeGreaterThan(0);
    expect(anomalous.integrity.rawEncoding.anomalies.some(a => a.type === 'nan')).toBe(true);

    const clean = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources: toConflictEvidenceSources({ indexedDb: conflictRecord(), fallback: null }), mergeFailure: null },
      { digestBytes: nodeDigest },
    );
    expect(anomalous.integrity.canonicalSha256).not.toBe(clean.integrity.canonicalSha256);
  });

  it('measures canonicalByteLength in UTF-8 bytes, not JS code units', async () => {
    const record = conflictRecord();
    const pkg = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources: toConflictEvidenceSources({ indexedDb: record, fallback: null }), mergeFailure: null },
      { digestBytes: nodeDigest },
    );
    const canonicalText = canonicalizeJson({
      schemaVersion: pkg.schemaVersion,
      exportKind: pkg.exportKind,
      restorable: pkg.restorable,
      exportedAt: pkg.exportedAt,
      owner: pkg.owner,
      conflict: pkg.conflict,
      sources: pkg.sources,
      originals: pkg.originals,
      evidence: pkg.evidence,
      mergeFailure: pkg.mergeFailure,
      semantics: pkg.semantics,
      rawEncoding: pkg.integrity.rawEncoding,
    });
    expect(pkg.integrity.canonicalByteLength).toBe(Buffer.byteLength(canonicalText, 'utf8'));
    expect(pkg.integrity.canonicalByteLength).toBeGreaterThan(canonicalText.length);
  });

  it('fails closed past the 100-level depth limit without changing the global default', () => {
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < CONFLICT_EVIDENCE_MAX_DEPTH + 5; i += 1) {
      deep.next = {};
      deep = deep.next as Record<string, unknown>;
    }
    expect(() => sanitizeConflictEvidence(root))
      .toThrowError(new RegExp(`${CONFLICT_EVIDENCE_MAX_DEPTH}`));
  });

  it('records present-but-undefined keys as anomalies instead of silently dropping them', () => {
    const withUndefined = conflictRecord({ deferredConflictSnapshots: undefined } as never);
    const absent = conflictRecord();
    expect('deferredConflictSnapshots' in withUndefined).toBe(true);

    const sanitized = sanitizeConflictEvidence(withUndefined);
    expect(sanitized.encoding.anomalyCount).toBeGreaterThan(0);
    expect(sanitized.encoding.anomalies.some(a => a.type === 'undefined')).toBe(true);
    // present-undefined must not collide with absent
    expect(createConflictRecordFullFingerprint(withUndefined))
      .not.toBe(createConflictRecordFullFingerprint(absent));
  });

  it('binds deferred/handoff/acknowledged evidence presence in the full fingerprint', () => {
    const base = conflictRecord();
    const baseFingerprint = createConflictRecordFullFingerprint(base);
    expect(createConflictRecordFullFingerprint({ ...base, localHandoff: undefined } as never))
      .not.toBe(baseFingerprint);
    expect(createConflictRecordFullFingerprint({ ...base, deferredOperationConflicts: undefined } as never))
      .not.toBe(baseFingerprint);
    expect(createConflictRecordFullFingerprint({ ...base, historicalOperationConflicts: [] } as never))
      .toBe(baseFingerprint);
  });

  it('emits the same sanitized bytes it digested, even for bigint/date/undefined/sparse/non-finite', async () => {
    const record = conflictRecord({
      localProject: {
        ...project('proj-1'),
        bigintField: BigInt(7),
        nanField: Number.NaN,
        infField: Number.POSITIVE_INFINITY,
        dateField: new Date('2026-01-02T03:04:05.000Z'),
        undefField: undefined,
        sparse: (() => { const arr = new Array(3); arr[0] = 'a'; arr[2] = 'c'; return arr; })(),
      } as unknown as Project,
    } as never);
    const pkg = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources: toConflictEvidenceSources({ indexedDb: record, fallback: null }), mergeFailure: null },
      { digestBytes: nodeDigest },
    );

    // Downloading must not throw on leftovers from the caller's record.
    const downloaded = JSON.stringify(pkg, null, 2);
    expect(downloaded.length).toBeGreaterThan(0);
    expect(pkg.integrity.rawEncoding.anomalyCount).toBeGreaterThanOrEqual(4);

    // Recompute the digest from exactly the canonical body of the emitted package.
    const { integrity, ...emittedBody } = pkg;
    const recomputed = await sha256Hex(canonicalizeJson(emittedBody), nodeDigest);
    expect(recomputed).toBe(integrity.canonicalSha256);
    expect(utf8ByteLength(canonicalizeJson(emittedBody))).toBe(integrity.canonicalByteLength);
    // The digest body is exactly what a verifier can rebuild from the download.
    expect(JSON.parse(downloaded).integrity.canonicalSha256).toBe(integrity.canonicalSha256);
  });

  it('does not change emitted values or digest when the caller mutates the record after the call starts', async () => {
    const record = conflictRecord();
    const sources = toConflictEvidenceSources({ indexedDb: record, fallback: null });
    const pending = buildConflictEvidenceExport(
      { ...BASE_INPUT, sources, mergeFailure: null },
      { digestBytes: async bytes => { await Promise.resolve(); return nodeDigest(bytes); } },
    );
    // Mutate the caller-owned objects while the digest is pending.
    record.localProject.name = 'mutated-during-digest';
    sources.indexedDb!.record.localProject.name = 'mutated-source-during-digest';
    const pkg = await pending;

    expect(pkg.originals.localProject?.name).not.toBe('mutated-during-digest');
    const { integrity, ...emittedBody } = pkg;
    expect(await sha256Hex(canonicalizeJson(emittedBody), nodeDigest))
      .toBe(integrity.canonicalSha256);
  });

  it('redacts the memory-only authFence and volatile session material from the artifact', async () => {
    const failure = {
      schemaVersion: 1, code: 'CONNECTION_MERGE_BLOCKED', failureKind: 'strict-connection-merge-blocked',
      projectId: 'proj-1', action: 'merge', ownerUserId: 'owner-a', sessionGeneration: 4,
      authFence: 'SECRET-FENCE-VALUE',
      conflictFullFingerprint: 'fp', createdAt: '2026-01-07T00:00:00.000Z', message: 'blocked',
      issues: [{ code: 'X', nested: { keep: true } }], originalEvidenceRetained: true,
      actions: ['retry-remote', 'use-local', 'use-remote', 'export-conflict-evidence'],
    } as unknown as ConflictResolutionFailureView;
    const pkg = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources: toConflictEvidenceSources({ indexedDb: conflictRecord(), fallback: null }), mergeFailure: failure },
      { digestBytes: nodeDigest },
    );

    const text = JSON.stringify(pkg);
    expect(text).not.toContain('SECRET-FENCE-VALUE');
    expect(text).not.toContain('"authFence"');
    expect(pkg.mergeFailure).not.toHaveProperty('authFence');
    expect(pkg.mergeFailure).not.toHaveProperty('sessionGeneration');
    // The allowlist keeps the audit-relevant fields, including nested issues.
    expect(pkg.mergeFailure).toMatchObject({
      code: 'CONNECTION_MERGE_BLOCKED', failureKind: 'strict-connection-merge-blocked',
      projectId: 'proj-1', action: 'merge', ownerUserId: 'owner-a', conflictFullFingerprint: 'fp',
      message: 'blocked', originalEvidenceRetained: true,
      issues: [{ code: 'X', nested: { keep: true } }],
      actions: ['retry-remote', 'use-local', 'use-remote', 'export-conflict-evidence'],
    });
    const { integrity, ...emittedBody } = pkg;
    expect(await sha256Hex(canonicalizeJson(emittedBody), nodeDigest)).toBe(integrity.canonicalSha256);
  });

  it('derives anomalies from the encoded artifact instead of a caller-supplied list', async () => {
    const raw = conflictRecord({
      localProject: { ...project('proj-1'), nanField: Number.NaN } as unknown as Project,
    } as unknown as Partial<ConflictRecord>);
    const staleSources = {
      indexedDb: { source: 'indexedDB' as const, record: raw, fullFingerprint: 'stale-fp', anomalies: [] },
      fallback: null,
    };
    const pkg = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources: staleSources, mergeFailure: null },
      { digestBytes: nodeDigest },
    );

    // The artifact really contains a null placeholder for the NaN...
    expect(JSON.parse(JSON.stringify(pkg)).sources.indexedDb.record.localProject.nanField).toBeNull();
    // ...so the audit metadata must report it, both globally and per source.
    expect(pkg.integrity.rawEncoding.anomalyCount).toBeGreaterThan(0);
    expect(pkg.rawEncoding.anomalyCount).toBe(pkg.integrity.rawEncoding.anomalies.length);
    expect(pkg.integrity.rawEncoding.anomalies.some(a =>
      a.type === 'nan' && a.path[0] === 'sources' && a.path[1] === 'indexedDb' && a.path[2] === 'record')).toBe(true);
    expect(pkg.sources.indexedDb?.anomalies).toContainEqual(expect.objectContaining({ type: 'nan' }));
    expect(pkg.sources.indexedDb?.anomalies.every(a => a.path[0] !== 'sources')).toBe(true);
  });

  it('declares the locale-independent algorithm id and keeps v1 as legacy-only', async () => {
    expect(CONFLICT_EVIDENCE_CANONICALIZATION).toBe('json-stable-key-sort-v1-utf16');
    expect(CONFLICT_EVIDENCE_CANONICALIZATION_V1).toBe('json-stable-key-sort-v1');

    const pkg = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources: toConflictEvidenceSources({ indexedDb: conflictRecord(), fallback: null }), mergeFailure: null },
      { digestBytes: nodeDigest },
    );
    expect(pkg.integrity.canonicalization).toBe('json-stable-key-sort-v1-utf16');
    // schemaVersion is unchanged: only the algorithm discriminator moves.
    expect(pkg.schemaVersion).toBe('1.0.0');
  });

  it('sorts keys by UTF-16 code units, not host locale (Danish aa/å and case)', () => {
    const collator = new Intl.Collator('da-DK');
    const original = String.prototype.localeCompare;
    String.prototype.localeCompare = function (this: string, that: string) {
      return collator.compare(String(this), String(that));
    } as typeof String.prototype.localeCompare;
    try {
      // da-DK sorts aa after z and A before a; UTF-16 must not follow it.
      expect(canonicalizeJson({ 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa': 1, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb': 2 }))
        .toBe('{"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa":1,"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb":2}');
      expect(canonicalizeJson({ a: 1, A: 2 })).toBe('{"A":2,"a":1}');
      expect(canonicalizeJson({ z: 1, 'å': 2 })).toBe('{"z":1,"å":2}');
    } finally {
      String.prototype.localeCompare = original;
    }
  });

  it('produces ONE digest across host locales for Unicode and aa-UUID keys (real build->JSON->digest)', async () => {
    const record = conflictRecord({
      unknownVendorField: { 'Ä': 'upper', 'ä': 'lower', 'z': 1, 'I': 2, 'ı': 3, 'i': 4, 'İ': 5 },
      pendingTaskDeleteBaseUpdatedAtMap: {
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa': null,
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb': '2026-01-01T00:00:00.000Z',
        'AA000000-0000-4000-8000-000000000000': '2026-01-02T00:00:00.000Z',
      },
    } as unknown as Partial<ConflictRecord>);
    const locales = ['en-US', 'zh-CN', 'sv-SE', 'tr-TR', 'da-DK', 'da-NO', 'ja-JP'];
    const digests = new Set<string>();
    const canonicalTexts = new Set<string>();
    for (const locale of locales) {
      const collator = new Intl.Collator(locale);
      const original = String.prototype.localeCompare;
      String.prototype.localeCompare = function (this: string, that: string) {
        return collator.compare(String(this), String(that));
      } as typeof String.prototype.localeCompare;
      try {
        const pkg = await buildConflictEvidenceExport(
          { ...BASE_INPUT, sources: toConflictEvidenceSources({ indexedDb: record, fallback: null }), mergeFailure: null },
          { digestBytes: nodeDigest },
        );
        // Round-trip exactly like a downloaded artifact.
        const downloaded = JSON.parse(JSON.stringify(pkg)) as ConflictEvidenceExportV1;
        const { integrity, ...body } = downloaded;
        const recomputed = await computeConflictEvidenceBodyDigest(body, nodeDigest);
        expect(recomputed.canonicalSha256).toBe(integrity.canonicalSha256);
        expect(recomputed.canonicalByteLength).toBe(integrity.canonicalByteLength);
        digests.add(integrity.canonicalSha256);
        canonicalTexts.add(canonicalizeJson(emittedBodyOf(downloaded)));
      } finally {
        String.prototype.localeCompare = original;
      }
    }
    expect(digests.size).toBe(1);
    expect(canonicalTexts.size).toBe(1);
  }, 30000);

  it('never guesses a legacy v1 artifact: result is UNVERIFIED_ORIGIN_LOCALE', async () => {
    const pkg = await buildConflictEvidenceExport(
      { ...BASE_INPUT, sources: toConflictEvidenceSources({ indexedDb: conflictRecord(), fallback: null }), mergeFailure: null },
      { digestBytes: nodeDigest },
    );
    const { integrity, ...body } = pkg;
    const expected = { canonicalSha256: integrity.canonicalSha256, canonicalByteLength: integrity.canonicalByteLength };

    // Same bytes as a current artifact -> a locale-dependent v1 recompute may or may not match,
    // but the verdict must never be a plain pass.
    const verdict = await verifyLegacyConflictEvidenceBodyDigest(body, expected, nodeDigest);
    expect(verdict.status).toBe('UNVERIFIED_ORIGIN_LOCALE');
    expect(typeof verdict.matchedUnderCurrentLocale).toBe('boolean');

    // A v1 canonical text is still produced for historical artifacts, and it can differ
    // from the current UTF-16 text (proof the two algorithms are distinct).
    const legacyText = canonicalizeJsonWithLegacyLocaleKeys({ exportKind: 'x', exportedAt: 'y' });
    expect(legacyText).toBe('{"exportedAt":"y","exportKind":"x"}');
    expect(canonicalizeJson({ exportKind: 'x', exportedAt: 'y' }))
      .toBe('{"exportKind":"x","exportedAt":"y"}');
  });

  it('legacy v1 verification keeps locale key order at every nesting depth', () => {
    const collator = new Intl.Collator('da-DK');
    const original = String.prototype.localeCompare;
    String.prototype.localeCompare = function (this: string, that: string) {
      return collator.compare(String(this), String(that));
    } as typeof String.prototype.localeCompare;
    try {
      // da-DK collates "aa" after z; a nested object must not silently fall back to UTF-16.
      const nested = {
        outer: {
          'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa': 1,
          'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb': 2,
        },
      };
      expect(canonicalizeJsonWithLegacyLocaleKeys(nested))
        .toBe('{"outer":{"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb":2,"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa":1}}');
      expect(canonicalizeJson(nested))
        .toBe('{"outer":{"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa":1,"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb":2}}');
    } finally {
      String.prototype.localeCompare = original;
    }
  });

});