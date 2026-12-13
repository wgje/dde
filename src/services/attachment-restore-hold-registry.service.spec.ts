import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_NAME,
  type AttachmentRestoreHoldRegistryRecord,
} from './attachment-restore-hold-registry.types';
import {
  AttachmentRestoreHoldRegistryConflictError,
  AttachmentRestoreHoldRegistryIntegrityError,
  AttachmentRestoreHoldRegistryService,
} from './attachment-restore-hold-registry.service';

const OWNER = 'owner-1';
const FENCE = 'fence-1';
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

function clock(): () => string {
  let tick = Date.parse('2026-12-13T00:00:00.000Z');
  return () => new Date(tick++).toISOString();
}

async function deleteRegistryDb(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('delete blocked'));
  });
}

async function putRaw(key: string, raw: unknown): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('holds', 'readwrite');
      transaction.objectStore('holds').put(raw);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

async function putRawMany(rows: readonly unknown[]): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('holds', 'readwrite');
      const store = transaction.objectStore('holds');
      for (const row of rows) store.put(row);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

function validRecord(index: number): AttachmentRestoreHoldRegistryRecord {
  const runId = `run-bulk-${String(index).padStart(4, '0')}`;
  const createdAt = new Date(Date.parse('2026-12-13T00:00:00.000Z') + index).toISOString();
  return {
    schemaVersion: 1,
    key: `${OWNER}:${runId}`,
    ownerUserId: OWNER,
    runId,
    actionQueueRestoreRunId: `queue-${runId}`,
    sourceKind: 'local-file',
    sourceChecksum: `sha256:${'1'.repeat(64)}`,
    phase: 'held',
    origin: 'live',
    expectedDigest: DIGEST_A,
    observedDigest: DIGEST_A,
    objectCount: 2,
    missingCount: 0,
    completedBatches: 1,
    totalBatches: 1,
    failedBatchIndex: null,
    createdAt,
    updatedAt: createdAt,
    lastObservedAt: createdAt,
    lastError: null,
    release: null,
    abandonEvidence: null,
    serverState: 'holding',
    conflict: null,
    conflicts: [],
    history: [{ at: createdAt, phase: 'held', code: 'acquire-held' }],
    revision: 1,
  };
}

function beginInput(runId: string, ownerUserId = OWNER): Parameters<AttachmentRestoreHoldRegistryService['begin']>[0] {
  return {
    ownerUserId, runId, actionQueueRestoreRunId: `queue-${runId}`,
    sourceKind: 'local-file', sourceChecksum: `sha256:${'1'.repeat(64)}`, authFence: FENCE,
  };
}

function heldResult(runId: string, digest = DIGEST_A): Parameters<AttachmentRestoreHoldRegistryService['recordAcquire']>[0]['result'] {
  return { kind: 'held', runId, payloadDigest: digest, objectCount: 2, missingCount: 0, batchCount: 1 };
}

describe('AttachmentRestoreHoldRegistryService', () => {
  let services: AttachmentRestoreHoldRegistryService[] = [];

  const makeService = (): AttachmentRestoreHoldRegistryService => {
    const service = new AttachmentRestoreHoldRegistryService();
    service.setClockForTests(clock());
    services.push(service);
    return service;
  };

  beforeEach(async () => {
    localStorage.clear();
    await deleteRegistryDb();
  });

  afterEach(async () => {
    for (const service of services) await service.closeForTests();
    services = [];
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('persists a held run across close and reopen without losing digest evidence', async () => {
    const service = makeService();
    await service.begin(beginInput('run-persist'));
    await service.recordAcquire({ ownerUserId: OWNER, runId: 'run-persist', authFence: FENCE, result: heldResult('run-persist') });
    await service.closeForTests();

    const reopened = makeService();
    const record = await reopened.find(OWNER, 'run-persist');
    expect(record).toMatchObject({
      phase: 'held', expectedDigest: DIGEST_A, observedDigest: DIGEST_A,
      objectCount: 2, origin: 'live', serverState: 'holding',
    });
    expect(record?.history.map(entry => entry.code)).toEqual(['begin', 'acquire-held']);
  });

  it('isolates owners in reads, lists, and transitions', async () => {
    const service = makeService();
    await service.begin(beginInput('run-a', 'owner-a'));
    await service.begin(beginInput('run-b', 'owner-b'));
    expect(await service.find('owner-a', 'run-b')).toBeNull();
    expect((await service.list('owner-a')).records.map(record => record.runId)).toEqual(['run-a']);
    expect((await service.list('owner-b')).records.map(record => record.runId)).toEqual(['run-b']);
    await expect(service.recordAcquire({
      ownerUserId: 'owner-a', runId: 'run-b', authFence: FENCE, result: heldResult('run-b'),
    })).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
  });

  it('keeps both digests when the same run reports a conflicting hold', async () => {
    const service = makeService();
    await service.begin(beginInput('run-conflict'));
    await service.recordAcquire({ ownerUserId: OWNER, runId: 'run-conflict', authFence: FENCE, result: heldResult('run-conflict') });
    const record = await service.recordAcquire({
      ownerUserId: OWNER, runId: 'run-conflict', authFence: FENCE, result: heldResult('run-conflict', DIGEST_B),
    });
    expect(record.phase).toBe('conflict');
    expect(record.expectedDigest).toBe(DIGEST_A);
    expect(record.observedDigest).toBe(DIGEST_B);
    expect(record.conflicts).toHaveLength(1);
    expect(record.conflicts[0]).toMatchObject({ reason: 'digest-mismatch', digest: DIGEST_B });
  });

  it('serializes concurrent revision CAS so only one transition wins', async () => {
    const service = makeService();
    await service.begin(beginInput('run-cas'));
    await service.recordAcquire({ ownerUserId: OWNER, runId: 'run-cas', authFence: FENCE, result: heldResult('run-cas') });
    const results = await Promise.allSettled([
      service.markRestoreRunning(OWNER, 'run-cas', FENCE, 1),
      service.recordRestoreOutcome({ ownerUserId: OWNER, runId: 'run-cas', authFence: FENCE, outcome: 'restored-local', expectedRevision: 1 }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const record = await service.find(OWNER, 'run-cas');
    expect(record?.revision).toBe(2);
  });

  it('does not turn an unknown acquire into abandoned after reopen', async () => {
    const service = makeService();
    await service.begin(beginInput('run-unknown'));
    const unknown = await service.recordAcquire({
      ownerUserId: OWNER, runId: 'run-unknown', authFence: FENCE,
      result: { kind: 'unknown', runId: 'run-unknown', reason: 'timeout', completedBatches: 0, totalBatches: 1, failedBatchIndex: 0 },
    });
    expect(unknown.phase).toBe('unconfirmed');
    await service.closeForTests();
    const reopened = makeService();
    const record = await reopened.find(OWNER, 'run-unknown');
    expect(record?.phase).toBe('unconfirmed');
    expect(record?.abandonEvidence).toBeNull();
    expect(record?.release).toBeNull();
  });

  it('requires local completion before a published release and records the server receipt', async () => {
    const service = makeService();
    await service.begin(beginInput('run-release'));
    await service.recordAcquire({ ownerUserId: OWNER, runId: 'run-release', authFence: FENCE, result: heldResult('run-release') });
    await service.markRestoreRunning(OWNER, 'run-release', FENCE, 1);
    await expect(service.recordRelease({
      ownerUserId: OWNER, runId: 'run-release', authFence: FENCE, mode: 'published',
      result: { kind: 'released', runId: 'run-release', payloadDigest: DIGEST_A, objectCount: 2, releasedAt: '2026-12-13T00:00:10.000Z', mode: 'published' },
    })).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    await service.recordRestoreOutcome({ ownerUserId: OWNER, runId: 'run-release', authFence: FENCE, outcome: 'restored-local', expectedRevision: 2 });
    const record = await service.recordRelease({
      ownerUserId: OWNER, runId: 'run-release', authFence: FENCE, mode: 'published',
      result: { kind: 'released', runId: 'run-release', payloadDigest: DIGEST_A, objectCount: 2, releasedAt: '2026-12-13T00:00:10.000Z', mode: 'published' },
      expectedRevision: 3,
    });
    expect(record).toMatchObject({ phase: 'released', serverState: 'released' });
    expect(record.release).toMatchObject({ mode: 'published', result: 'released', releasedAt: '2026-12-13T00:00:10.000Z' });
  });

  it('cannot manufacture local completion through a not-ready release', async () => {
    const service = makeService();
    const runId = 'run-not-ready-bypass';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    await expect(service.recordRelease({
      ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      result: { kind: 'not-ready', runId, unreferencedCount: 1 },
    })).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    expect((await service.find(OWNER, runId))?.phase).toBe('held');
  });

  it('keeps a terminal release stable under duplicate receipts and delayed failures', async () => {
    const service = makeService();
    const runId = 'run-terminal';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    const result = { kind: 'released' as const, runId, payloadDigest: DIGEST_A, objectCount: 2,
      releasedAt: '2026-12-13T00:00:10.000Z', mode: 'published' as const };
    const released = await service.recordRelease({ ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published', result });
    expect(await service.recordRelease({ ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      result: { ...result, kind: 'already-released' } })).toEqual(released);
    await expect(service.recordRelease({ ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      result: { kind: 'unknown', runId, reason: 'late timeout', mayHaveCommitted: true },
    })).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    await expect(service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE,
      outcome: 'never-started' })).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    expect(await service.find(OWNER, runId)).toEqual(released);
  });

  it('persists a digest and revision fenced manual release intent before transport', async () => {
    const service = makeService();
    const runId = 'run-intent';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    await expect(service.prepareRelease({ ownerUserId: OWNER, runId, authFence: FENCE,
      mode: 'published', expectedDigest: DIGEST_A, expectedRevision: 1,
    })).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    const restored = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    await expect(service.prepareRelease({ ownerUserId: OWNER, runId, authFence: FENCE,
      mode: 'published', expectedDigest: DIGEST_B, expectedRevision: restored.revision,
    })).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    const intent = await service.prepareRelease({ ownerUserId: OWNER, runId, authFence: FENCE,
      mode: 'published', expectedDigest: DIGEST_A, expectedRevision: restored.revision });
    expect(intent.phase).toBe('release-pending');
    expect(intent.history.at(-1)?.code).toBe('release-requested-published');
    await service.closeForTests();
    expect(await makeService().find(OWNER, runId)).toEqual(intent);
    await expect(service.prepareRelease({ ownerUserId: OWNER, runId, authFence: FENCE,
      mode: 'published', expectedDigest: DIGEST_A, expectedRevision: restored.revision,
    })).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
  });

  it('keeps terminal release evidence immutable against late acquire results', async () => {
    const service = makeService();
    const runId = 'run-terminal-acquire';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    const released = await service.recordRelease({
      ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      result: { kind: 'released', runId, payloadDigest: DIGEST_A, objectCount: 2, releasedAt: '2026-12-13T00:00:10.000Z', mode: 'published' },
    });
    expect(await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) })).toEqual(released);
    await expect(service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId, DIGEST_B) }))
      .rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    await expect(service.recordAcquire({
      ownerUserId: OWNER, runId, authFence: FENCE,
      result: { kind: 'unknown', runId, reason: 'late', completedBatches: 0, totalBatches: 1, failedBatchIndex: 0 },
    })).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    await expect(service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: { kind: 'not-required' } }))
      .rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    expect(await service.find(OWNER, runId)).toEqual(released);
  });

  it('preserves terminal phase when imported evidence conflicts', async () => {
    const source = makeService();
    const runId = 'run-import-terminal';
    await source.begin(beginInput(runId));
    await source.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    await source.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    await source.recordRelease({
      ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      result: { kind: 'released', runId, payloadDigest: DIGEST_A, objectCount: 2, releasedAt: '2026-12-13T00:00:10.000Z', mode: 'published' },
    });
    const snapshot = await source.exportSnapshot(OWNER);
    await source.closeForTests();
    await deleteRegistryDb();

    const target = makeService();
    await target.begin(beginInput(runId));
    await target.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    await target.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    const released = await target.recordRelease({
      ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      result: { kind: 'released', runId, payloadDigest: DIGEST_A, objectCount: 2, releasedAt: '2026-12-13T00:00:10.000Z', mode: 'published' },
    });
    const conflicting = { ...snapshot.records[0], expectedDigest: DIGEST_B, observedDigest: DIGEST_B };
    const result = await target.importEvidence({ ...snapshot, records: [conflicting] }, OWNER);
    expect(result.conflicts).toBe(1);
    const record = await target.find(OWNER, runId);
    expect(record?.phase).toBe('released');
    expect(record?.serverState).toBe('released');
    expect(record?.expectedDigest).toBe(DIGEST_A);
    expect(record?.conflicts.some(item => item.reason === 'import-conflict')).toBe(true);
    expect(record).not.toEqual(released);
  });

  it('retains malformed rows outside owner indexes without leaking another owner', async () => {
    const service = makeService();
    await service.begin(beginInput('run-good'));
    const missingCreatedAt = { key: `${OWNER}:run-missing-created`, ownerUserId: OWNER, runId: 'run-missing-created' };
    const foreign = { key: `${OWNER}:run-foreign`, ownerUserId: 'owner-2', runId: 'run-foreign' };
    await putRaw(missingCreatedAt.key, missingCreatedAt);
    await putRaw(foreign.key, foreign);

    const snapshot = await service.exportSnapshot(OWNER);
    expect(snapshot.malformed.map(entry => entry.key)).toContain(missingCreatedAt.key);
    expect(snapshot.malformed.find(entry => entry.key === foreign.key)).toEqual({
      key: foreign.key, raw: null, reason: 'owner-mismatch',
    });
    expect(JSON.stringify(snapshot)).not.toContain('owner-2');
    expect((await service.list(OWNER)).malformed.map(entry => entry.key)).toContain(missingCreatedAt.key);
  });

  it('does not downgrade review phases through non-terminal release results', async () => {
    const service = makeService();
    const runId = 'run-review-release';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    await service.prepareRelease({
      ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      expectedDigest: DIGEST_A, expectedRevision: 2,
    });
    await service.recordRelease({
      ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      result: { kind: 'unknown', runId, reason: 'timeout', mayHaveCommitted: true },
    });
    expect((await service.find(OWNER, runId))?.phase).toBe('needs-review');

    const notReady = await service.recordRelease({
      ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      result: { kind: 'not-ready', runId, unreferencedCount: 1 },
    });
    expect(notReady.phase).toBe('needs-review');
    const stale = await service.recordRelease({
      ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      result: { kind: 'stale', runId, reason: 'digest', payloadDigest: DIGEST_B, expectedDigest: DIGEST_A },
    });
    expect(stale.phase).toBe('needs-review');
  });

  it('paginates consistently with the sort key', async () => {
    const service = makeService();
    await service.begin(beginInput('run-b'));
    await service.begin(beginInput('run-a'));
    const first = await service.list(OWNER, { limit: 1 });
    expect(first.records.map(record => record.runId)).toEqual(['run-b']);
    const second = await service.list(OWNER, { limit: 1, cursor: first.nextCursor });
    expect(second.records.map(record => record.runId)).toEqual(['run-a']);
    expect(second.nextCursor).toBeNull();
  });

  it('reconciles an empty registry without mistaking completion for a stuck cursor', async () => {
    await expect(makeService().reconcileLocal(OWNER)).resolves.toEqual({
      active: 0, restoredLocal: 0, unconfirmed: 0, conflicts: 0, malformed: 0, needsReview: 0, imported: 0,
    });
  });

  it('preserves invalid imported records as read-only evidence beside valid records', async () => {
    const source = makeService();
    await source.begin(beginInput('run-valid-import'));
    const snapshot = await source.exportSnapshot(OWNER);
    const broken = { key: `${OWNER}:run-invalid-import`, ownerUserId: OWNER, runId: 'run-invalid-import' };
    const result = await source.importEvidence({ ...snapshot, records: [...snapshot.records, broken] }, OWNER);
    expect(result.rejected).toBe(1);
    const exported = await source.exportSnapshot(OWNER);
    expect(exported.malformed.some(item => JSON.stringify(item.raw) === JSON.stringify(broken))).toBe(true);
    expect(exported.records).toHaveLength(1);
  });

  it('uses the same ordering for equal-time mixed-case IDs and page cursors', async () => {
    const service = makeService();
    await service.begin(beginInput('seed-order'));
    await putRawMany(['Z', 'a', 'B'].map((suffix, index) => ({
      ...validRecord(index), runId: suffix, key: `${OWNER}:${suffix}`, createdAt: '2026-12-13T00:00:00.000Z',
    })));
    const expected = (await service.exportSnapshot(OWNER)).records.map(record => record.runId);
    const actual: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await service.list(OWNER, { limit: 1, cursor });
      actual.push(...page.records.map(record => record.runId));
      cursor = page.nextCursor;
    } while (cursor !== null && actual.length <= expected.length + 1);
    expect(actual).toEqual(expected);
  });

  it('counts every page during local reconciliation', async () => {
    const service = makeService();
    await service.begin(beginInput('run-seed'));
    await putRawMany(Array.from({ length: 1001 }, (_, index) => validRecord(index)));
    const read = vi.spyOn(service as unknown as { readOwnerEntries(owner: string): Promise<unknown[]> }, 'readOwnerEntries');
    const result = await service.reconcileLocal(OWNER);
    expect(result.active).toBe(1002);
    expect(read).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('upgrades an existing version-1 database without losing held records', async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('holds', { keyPath: 'key' });
        store.createIndex('by_owner_phase', ['ownerUserId', 'phase']);
        store.createIndex('by_owner_created', ['ownerUserId', 'createdAt']);
      };
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
    await putRawMany([validRecord(0)]);

    const service = makeService();
    expect((await service.find(OWNER, 'run-bulk-0000'))?.phase).toBe('held');
    expect((await service.exportSnapshot(OWNER)).records).toHaveLength(1);
  });

  it('persists imported malformed evidence read-only and re-exports it', async () => {
    const source = makeService();
    await source.begin(beginInput('run-imp'));
    const bad = { key: `${OWNER}:run-bad`, ownerUserId: OWNER, runId: 'run-bad' };
    await putRaw(bad.key, bad);
    const snapshot = await source.exportSnapshot(OWNER);
    expect(snapshot.malformed.some(entry => entry.key === bad.key)).toBe(true);
    await source.closeForTests();
    await deleteRegistryDb();

    const target = makeService();
    const result = await target.importEvidence(snapshot, OWNER);
    expect(result.rejected).toBe(1);
    expect(result.imported).toBe(1);
    const exported = await target.exportSnapshot(OWNER);
    expect(exported.records.every(record => record.origin === 'imported')).toBe(true);
    expect(exported.malformed.some(entry => entry.key === bad.key && entry.raw !== null)).toBe(true);
  });

  it('retains malformed raw records and exports them for diagnosis without overwriting', async () => {
    const service = makeService();
    await service.begin(beginInput('run-good'));
    const malformed = { key: `${OWNER}:run-bad`, ownerUserId: OWNER, runId: 'run-bad', createdAt: '2026-12-13T00:00:00.000Z' };
    await putRaw(`${OWNER}:run-bad`, malformed);
    await expect(service.find(OWNER, 'run-bad')).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryIntegrityError);
    expect(await service.readRaw(OWNER, 'run-bad')).toEqual(malformed);
    const snapshot = await service.exportSnapshot(OWNER);
    expect(snapshot.malformed).toEqual([{ key: `${OWNER}:run-bad`, raw: malformed }]);
    expect(await service.readRaw(OWNER, 'run-bad')).toEqual(malformed);
  });

  it('retains every unresolved record without a twenty-record cap', async () => {
    const service = makeService();
    for (let index = 0; index < 25; index += 1) {
      await service.begin(beginInput(`run-${index}`));
    }
    const listed = await service.list(OWNER, { limit: 1000 });
    expect(listed.records).toHaveLength(25);
    expect(listed.nextCursor).toBeNull();
  });

  it('imports evidence as read-only and never grants it release authority', async () => {
    const source = makeService();
    await source.begin(beginInput('run-import'));
    await source.recordAcquire({ ownerUserId: OWNER, runId: 'run-import', authFence: FENCE, result: heldResult('run-import') });
    const snapshot = await source.exportSnapshot(OWNER);
    await source.closeForTests();
    await deleteRegistryDb();

    const target = makeService();
    await expect(target.importEvidence(snapshot, OWNER)).resolves.toEqual({ imported: 1, rejected: 0, conflicts: 0 });
    const record = await target.find(OWNER, 'run-import');
    expect(record).toMatchObject({ phase: 'imported-unverified', origin: 'imported' });
    await expect(target.markRestoreRunning(OWNER, 'run-import', FENCE)).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
  });

  it('preserves same-run different-digest imported evidence as a conflict', async () => {
    const source = makeService();
    await source.begin(beginInput('run-import-conflict'));
    await source.recordAcquire({ ownerUserId: OWNER, runId: 'run-import-conflict', authFence: FENCE, result: heldResult('run-import-conflict') });
    const snapshot = await source.exportSnapshot(OWNER);
    await source.closeForTests();
    await deleteRegistryDb();

    const target = makeService();
    await target.importEvidence(snapshot, OWNER);
    const conflictingRecord = { ...snapshot.records[0], expectedDigest: DIGEST_B, observedDigest: DIGEST_B };
    const result = await target.importEvidence({ ...snapshot, records: [conflictingRecord] }, OWNER);
    expect(result).toEqual({ imported: 0, rejected: 0, conflicts: 1 });
    const record = await target.find(OWNER, 'run-import-conflict');
    expect(record).toMatchObject({ phase: 'conflict', expectedDigest: DIGEST_A, observedDigest: DIGEST_B });
    expect(record?.conflicts[0]).toMatchObject({ reason: 'import-conflict', digest: DIGEST_B });
  });

  it('migrates legacy unconfirmed runs without deleting their raw localStorage evidence', async () => {
    const key = `nanoflow:attachment-restore-hold-runs:${OWNER}`;
    const raw = JSON.stringify([{ runId: 'legacy-run', reason: 'transport-failed', recordedAt: '2026-12-12T00:00:00.000Z' }]);
    localStorage.setItem(key, raw);
    const service = makeService();
    await expect(service.migrateLegacyUnconfirmed(OWNER)).resolves.toEqual({ migrated: 1, skipped: 0, rejected: 0 });
    expect(localStorage.getItem(key)).toBe(raw);
    const record = await service.find(OWNER, 'legacy-run');
    expect(record).toMatchObject({ phase: 'unconfirmed', expectedDigest: null, origin: 'live' });
    expect(record?.lastError?.code).toBe('legacy-unconfirmed');
  });

  it('does not downgrade held evidence when a later acquire is unknown', async () => {
    const service = makeService();
    await service.begin(beginInput('run-preserve-held'));
    await service.recordAcquire({ ownerUserId: OWNER, runId: 'run-preserve-held', authFence: FENCE, result: heldResult('run-preserve-held') });
    const record = await service.recordAcquire({
      ownerUserId: OWNER, runId: 'run-preserve-held', authFence: FENCE,
      result: { kind: 'unknown', runId: 'run-preserve-held', reason: 'retry-timeout', completedBatches: 1, totalBatches: 1, failedBatchIndex: null },
    });
    expect(record).toMatchObject({ phase: 'held', expectedDigest: DIGEST_A, lastError: { code: 'acquire-unknown' } });
  });

  it('records stale and missing server results without adopting a digest or abandoning the hold', async () => {
    const service = makeService();
    await service.begin(beginInput('run-stale'));
    await service.recordAcquire({ ownerUserId: OWNER, runId: 'run-stale', authFence: FENCE, result: heldResult('run-stale') });
    await service.markRestoreRunning(OWNER, 'run-stale', FENCE, 1);
    await service.recordRestoreOutcome({ ownerUserId: OWNER, runId: 'run-stale', authFence: FENCE, outcome: 'restored-local', expectedRevision: 2 });
    const stale = await service.recordRelease({
      ownerUserId: OWNER, runId: 'run-stale', authFence: FENCE, mode: 'published', expectedRevision: 3,
      result: { kind: 'stale', runId: 'run-stale', reason: 'digest changed', payloadDigest: DIGEST_B, expectedDigest: DIGEST_A },
    });
    expect(stale).toMatchObject({ phase: 'stale', expectedDigest: DIGEST_A, observedDigest: DIGEST_B, abandonEvidence: null });

    await service.begin(beginInput('run-missing'));
    await service.recordAcquire({ ownerUserId: OWNER, runId: 'run-missing', authFence: FENCE, result: heldResult('run-missing') });
    await service.markRestoreRunning(OWNER, 'run-missing', FENCE, 1);
    await service.recordRestoreOutcome({ ownerUserId: OWNER, runId: 'run-missing', authFence: FENCE, outcome: 'restored-local', expectedRevision: 2 });
    const missing = await service.recordRelease({
      ownerUserId: OWNER, runId: 'run-missing', authFence: FENCE, mode: 'published', expectedRevision: 3,
      result: { kind: 'missing', runId: 'run-missing' },
    });
    expect(missing).toMatchObject({ phase: 'server-missing', serverState: 'missing', abandonEvidence: null });
  });
  it('treats a repeated restored-local outcome as idempotent', async () => {
    const service = makeService();
    const runId = 'run-repeat-restored';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    const restored = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    const repeated = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    expect(repeated).toEqual(restored);
    expect(repeated.history.filter(entry => entry.code === 'restore-completed')).toHaveLength(1);
  });

  it('keeps a repeated rollback receipt idempotent before manual release', async () => {
    const service = makeService();
    const runId = 'run-repeat-rollback';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    const rolledBack = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId,
      authFence: FENCE, outcome: 'rolled-back' });
    await expect(service.recordRestoreOutcome({ ownerUserId: OWNER, runId,
      authFence: FENCE, outcome: 'rolled-back' })).resolves.toEqual(rolledBack);
    expect((await service.find(OWNER, runId))?.conflicts).toEqual([]);
  });

  it('refuses a late rolled-back outcome after local completion and keeps the restored phase', async () => {
    const service = makeService();
    const runId = 'run-late-rollback';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    const restored = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    await expect(service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'rolled-back' }))
      .rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    const record = await service.find(OWNER, runId);
    expect(record).toMatchObject({ phase: 'restored-local', abandonEvidence: null, expectedDigest: DIGEST_A });
    expect(record?.history.map(entry => entry.code)).toEqual(restored.history.map(entry => entry.code));
    expect(record?.conflicts.some(item => item.reason === 'late-outcome')).toBe(true);
  });

  it('refuses a late never-started outcome after local completion', async () => {
    const service = makeService();
    const runId = 'run-late-never-started';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    await expect(service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'never-started' }))
      .rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    expect(await service.find(OWNER, runId)).toMatchObject({ phase: 'restored-local', abandonEvidence: null });
  });

  it('keeps restored-local when a late held acquire reports another digest', async () => {
    const service = makeService();
    const runId = 'run-late-acquire';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    const record = await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId, DIGEST_B) });
    expect(record).toMatchObject({ phase: 'restored-local', expectedDigest: DIGEST_A, observedDigest: DIGEST_A });
    expect(record.conflicts.some(item => item.reason === 'digest-mismatch' && item.digest === DIGEST_B)).toBe(true);
  });

  it('keeps release-pending when a late held acquire arrives', async () => {
    const service = makeService();
    const runId = 'run-late-release-pending';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    const restored = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    await service.prepareRelease({ ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published', expectedDigest: DIGEST_A, expectedRevision: restored.revision });
    const record = await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId, DIGEST_B) });
    expect(record.phase).toBe('release-pending');
    expect(record.expectedDigest).toBe(DIGEST_A);
  });

  it('still records rollback evidence for a held or acquiring run', async () => {
    const service = makeService();
    await service.begin(beginInput('run-rollback-held'));
    await service.recordAcquire({ ownerUserId: OWNER, runId: 'run-rollback-held', authFence: FENCE, result: heldResult('run-rollback-held') });
    expect(await service.recordRestoreOutcome({ ownerUserId: OWNER, runId: 'run-rollback-held', authFence: FENCE, outcome: 'rolled-back' }))
      .toMatchObject({ phase: 'abandon-pending', abandonEvidence: 'rollback-complete' });
    await service.begin(beginInput('run-rollback-acquiring'));
    expect(await service.recordRestoreOutcome({ ownerUserId: OWNER, runId: 'run-rollback-acquiring', authFence: FENCE, outcome: 'rolled-back' }))
      .toMatchObject({ phase: 'abandon-pending', abandonEvidence: 'rollback-complete' });
  });

  it('keeps a restored-local run when a late ownership-lost outcome arrives', async () => {
    const service = makeService();
    const runId = 'run-late-ownership';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    await expect(service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'ownership-lost' }))
      .rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    expect(await service.find(OWNER, runId)).toMatchObject({ phase: 'restored-local', abandonEvidence: null });
  });

  it('does not let imported evidence rewrite a live phase or digest', async () => {
    const service = makeService();
    const runId = 'run-import-live';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    const candidate = { ...validRecord(0), runId, key: `${OWNER}:${runId}`, expectedDigest: DIGEST_B, observedDigest: DIGEST_B };
    const snapshot = { schemaVersion: 1, format: 'ATTACHMENT_RESTORE_HOLD_REGISTRY_V1', ownerUserId: OWNER,
      exportedAt: '2026-12-13T00:00:00.000Z', records: [candidate], malformed: [] };
    const result = await service.importEvidence(snapshot, OWNER);
    expect(result.conflicts).toBe(1);
    const record = await service.find(OWNER, runId);
    expect(record).toMatchObject({ phase: 'held', expectedDigest: DIGEST_A, observedDigest: DIGEST_A, abandonEvidence: null });
    expect(record?.conflicts.some(item => item.reason === 'import-conflict')).toBe(true);
  });

  it('does not let a same-digest import grant abandon authority', async () => {
    const service = makeService();
    const runId = 'run-import-same-digest';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    const candidate = { ...validRecord(0), runId, key: `${OWNER}:${runId}`, phase: 'abandon-pending', abandonEvidence: 'rollback-complete' };
    const snapshot = { schemaVersion: 1, format: 'ATTACHMENT_RESTORE_HOLD_REGISTRY_V1', ownerUserId: OWNER,
      exportedAt: '2026-12-13T00:00:00.000Z', records: [candidate], malformed: [] };
    const result = await service.importEvidence(snapshot, OWNER);
    expect(result.conflicts).toBe(1);
    expect(await service.find(OWNER, runId)).toMatchObject({ phase: 'held', abandonEvidence: null });
  });

  it('preserves an owner-safe malformed snapshot before refusing to continue', async () => {
    const service = makeService();
    const malformed = { ownerUserId: OWNER, records: 'not-an-array' };
    await expect(service.importEvidence(malformed, OWNER)).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryIntegrityError);
    const exported = await service.exportSnapshot(OWNER);
    expect(exported.malformed.some(item => JSON.stringify(item.raw) === JSON.stringify(malformed))).toBe(true);
  });

  it('refuses a foreign snapshot without persisting its bytes', async () => {
    const service = makeService();
    const foreign = { schemaVersion: 1, format: 'ATTACHMENT_RESTORE_HOLD_REGISTRY_V1', ownerUserId: 'owner-2',
      exportedAt: '2026-12-13T00:00:00.000Z', records: [], malformed: [] };
    await expect(service.importEvidence(foreign, OWNER)).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);
    expect(JSON.stringify(await service.exportSnapshot(OWNER))).not.toContain('owner-2');
  });

  it('counts review and imported phases in the local summary', async () => {
    const service = makeService();
    const runId = 'run-review-count';
    await service.begin(beginInput(runId));
    await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
    const restored = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE, outcome: 'restored-local' });
    await service.prepareRelease({ ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published', expectedDigest: DIGEST_A, expectedRevision: restored.revision });
    await service.recordRelease({ ownerUserId: OWNER, runId, authFence: FENCE, mode: 'published',
      result: { kind: 'unknown', runId, reason: 'timeout', mayHaveCommitted: true } });
    const imported = { ...validRecord(1), runId: 'run-imported-count', key: `${OWNER}:run-imported-count`, phase: 'imported-unverified', origin: 'imported' };
    await putRaw(imported.key, imported);
    const result = await service.reconcileLocal(OWNER);
    expect(result.needsReview).toBe(1);
    expect(result.imported).toBe(1);
  });

  it('rejects rather than pretending success when IndexedDB cannot open', async () => {
    const service = makeService();
    vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new Error('quota exhausted'); });
    await expect(service.begin(beginInput('run-storage-failure'))).rejects.toThrow('quota exhausted');
    await expect(service.find(OWNER, 'run-storage-failure')).rejects.toThrow('quota exhausted');
  });

  describe('manual server receipt reconciliation', () => {
    async function seedNeedsReview(
      service: AttachmentRestoreHoldRegistryService,
      runId: string,
      mode: 'published' | 'abandoned' | 'settled' = 'published',
    ): Promise<AttachmentRestoreHoldRegistryRecord> {
      await service.begin(beginInput(runId));
      await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
      await service.markRestoreRunning(OWNER, runId, FENCE);
      await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE,
        outcome: mode === 'abandoned' ? 'rolled-back' : 'restored-local' });
      const beforeIntent = await service.find(OWNER, runId);
      const intent = await service.prepareRelease({ ownerUserId: OWNER, runId, authFence: FENCE, mode,
        expectedDigest: DIGEST_A, expectedRevision: beforeIntent!.revision });
      return await service.recordRelease({ ownerUserId: OWNER, runId, authFence: FENCE, mode,
        expectedRevision: intent.revision,
        result: { kind: 'unknown', runId, reason: 'transport-failed', mayHaveCommitted: true } });
    }

    function terminalReceipt(runId: string, overrides: Record<string, unknown> = {}) {
      return {
        kind: 'released' as const, runId, payloadDigest: DIGEST_A, objectCount: 2,
        releasedAt: '2026-12-13T01:00:00.000Z', mode: 'published' as const, ...overrides,
      };
    }

    it('settles needs-review from a confirmed terminal receipt without adopting a new digest', async () => {
      const service = makeService();
      const runId = 'run-server-receipt';
      const stuck = await seedNeedsReview(service, runId);
      expect(stuck).toMatchObject({ phase: 'needs-review', expectedDigest: DIGEST_A, objectCount: 2 });

      const settled = await service.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: stuck.revision,
        expectedDigest: DIGEST_A, mode: 'published', result: terminalReceipt(runId),
      });

      expect(settled).toMatchObject({
        phase: 'released', serverState: 'released', expectedDigest: DIGEST_A, observedDigest: DIGEST_A,
        objectCount: 2, lastError: null,
        release: { mode: 'published', result: 'released', releasedAt: '2026-12-13T01:00:00.000Z', objectCount: 2 },
      });
      expect(settled.history.map(entry => entry.code)).toEqual(
        expect.arrayContaining(['release-requested-published', 'release-published']));
      expect(settled.revision).toBe(stuck.revision + 1);
    });

    it('settles a not-ready pending release only against its current intent', async () => {
      const service = makeService();
      const runId = 'run-server-receipt-pending';
      const reviewed = await seedNeedsReview(service, runId);
      const pending = { ...reviewed, phase: 'release-pending' as const,
        release: { ...reviewed.release!, result: 'not-ready' as const } };
      await putRaw(pending.key, pending);

      await expect(service.reconcileServerRelease({ ownerUserId: OWNER, runId, authFence: FENCE,
        expectedRevision: pending.revision, expectedDigest: DIGEST_A, mode: 'published',
        result: terminalReceipt(runId),
      })).resolves.toMatchObject({ phase: 'released', serverState: 'released' });
    });

    it('refuses an old matching history entry when the current release mode differs', async () => {
      const service = makeService();
      const runId = 'run-server-receipt-old-mode';
      const reviewed = await seedNeedsReview(service, runId);
      const changed = { ...reviewed, release: { ...reviewed.release!, mode: 'settled' as const } };
      await putRaw(changed.key, changed);

      await expect(service.reconcileServerRelease({ ownerUserId: OWNER, runId, authFence: FENCE,
        expectedRevision: changed.revision, expectedDigest: DIGEST_A, mode: 'published',
        result: terminalReceipt(runId),
      })).rejects.toThrow(/current release intent/i);
      expect(await service.find(OWNER, runId)).toEqual(changed);
    });

    it('refuses readback when the latest release result is no longer uncertain', async () => {
      const service = makeService();
      const runId = 'run-server-receipt-unauthorized';
      const reviewed = await seedNeedsReview(service, runId);
      const changed = { ...reviewed, release: { ...reviewed.release!, result: 'unauthorized' as const } };
      await putRaw(changed.key, changed);
      await expect(service.reconcileServerRelease({ ownerUserId: OWNER, runId, authFence: FENCE,
        expectedRevision: changed.revision, expectedDigest: DIGEST_A, mode: 'published',
        result: terminalReceipt(runId),
      })).rejects.toThrow(/current release intent/i);
    });

    it('rejects a server receipt that does not match the original digest', async () => {
      const service = makeService();
      const runId = 'run-server-receipt-digest';
      const stuck = await seedNeedsReview(service, runId);

      await expect(service.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: stuck.revision,
        expectedDigest: DIGEST_A, mode: 'published', result: terminalReceipt(runId, { payloadDigest: DIGEST_B }),
      })).rejects.toBeInstanceOf(AttachmentRestoreHoldRegistryConflictError);

      expect(await service.find(OWNER, runId)).toMatchObject({
        phase: 'needs-review', expectedDigest: DIGEST_A, observedDigest: DIGEST_A,
      });
    });

    it('rejects a confirmed receipt when no durable release intent exists', async () => {
      const service = makeService();
      const runId = 'run-server-receipt-no-intent';
      await service.begin(beginInput(runId));
      await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
      const lost = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE,
        outcome: 'ownership-lost' });
      expect(lost.phase).toBe('needs-review');

      await expect(service.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: lost.revision,
        expectedDigest: DIGEST_A, mode: 'published', result: terminalReceipt(runId),
      })).rejects.toThrow(/durable release intent/i);
      expect(await service.find(OWNER, runId)).toMatchObject({ phase: 'needs-review' });
    });

    it('rejects stale and server-missing review phases', async () => {
      const service = makeService();
      const runId = 'run-server-receipt-stale';
      await service.begin(beginInput(runId));
      await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
      const restored = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId, authFence: FENCE,
        outcome: 'restored-local' });
      const intent = await service.prepareRelease({ ownerUserId: OWNER, runId, authFence: FENCE,
        mode: 'published', expectedDigest: DIGEST_A, expectedRevision: restored.revision });
      const stale = await service.recordRelease({ ownerUserId: OWNER, runId, authFence: FENCE,
        mode: 'published', expectedRevision: intent.revision,
        result: { kind: 'stale', runId, reason: 'digest-changed', payloadDigest: DIGEST_B, expectedDigest: DIGEST_A } });
      expect(stale.phase).toBe('stale');

      await expect(service.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: stale.revision,
        expectedDigest: DIGEST_A, mode: 'published', result: terminalReceipt(runId),
      })).rejects.toThrow(/stale or missing/i);
      expect(await service.find(OWNER, runId)).toMatchObject({ phase: 'stale', observedDigest: DIGEST_B });

      const missingRun = 'run-server-receipt-missing';
      await service.begin(beginInput(missingRun));
      await service.recordAcquire({ ownerUserId: OWNER, runId: missingRun, authFence: FENCE,
        result: heldResult(missingRun) });
      const missingRestored = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId: missingRun,
        authFence: FENCE, outcome: 'restored-local' });
      const missingIntent = await service.prepareRelease({ ownerUserId: OWNER, runId: missingRun,
        authFence: FENCE, mode: 'published', expectedDigest: DIGEST_A,
        expectedRevision: missingRestored.revision });
      const missing = await service.recordRelease({ ownerUserId: OWNER, runId: missingRun,
        authFence: FENCE, mode: 'published', expectedRevision: missingIntent.revision,
        result: { kind: 'missing', runId: missingRun } });
      expect(missing.phase).toBe('server-missing');
      await expect(service.reconcileServerRelease({
        ownerUserId: OWNER, runId: missingRun, authFence: FENCE, expectedRevision: missing.revision,
        expectedDigest: DIGEST_A, mode: 'published', result: terminalReceipt(missingRun),
      })).rejects.toThrow(/stale or missing/i);
    });

    it('rejects settlement when the original digest is missing', async () => {
      const service = makeService();
      const runId = 'run-server-receipt-null-digest';
      await service.begin(beginInput(runId));
      await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE,
        result: { kind: 'unknown', runId, reason: 'transport-failed',
          completedBatches: 0, totalBatches: 1, failedBatchIndex: 0 } });
      const lost = await service.recordRestoreOutcome({ ownerUserId: OWNER, runId,
        authFence: FENCE, outcome: 'ownership-lost' });
      expect(lost).toMatchObject({ phase: 'needs-review', expectedDigest: null });

      await expect(service.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: lost.revision,
        expectedDigest: DIGEST_A, mode: 'published', result: terminalReceipt(runId),
      })).rejects.toThrow(/original digest/i);
      expect(await service.find(OWNER, runId)).toMatchObject({ phase: 'needs-review', expectedDigest: null });
    });

    it('rejects a server receipt whose object count changed', async () => {
      const service = makeService();
      const runId = 'run-server-receipt-count';
      const stuck = await seedNeedsReview(service, runId);

      await expect(service.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: stuck.revision,
        expectedDigest: DIGEST_A, mode: 'published', result: terminalReceipt(runId, { objectCount: 3 }),
      })).rejects.toThrow(/object count/i);
    });

    it('rejects imported evidence as release authority', async () => {
      const source = makeService();
      const runId = 'run-server-receipt-imported';
      await source.begin(beginInput(runId));
      await source.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
      const snapshot = await source.exportSnapshot(OWNER);
      await source.closeForTests();
      await deleteRegistryDb();

      const target = makeService();
      await target.importEvidence(snapshot, OWNER);
      const imported = await target.find(OWNER, runId);
      await expect(target.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: imported!.revision,
        expectedDigest: DIGEST_A, mode: 'published', result: terminalReceipt(runId),
      })).rejects.toThrow(/imported evidence is read-only/i);
      expect(await target.find(OWNER, runId)).toMatchObject({ phase: 'imported-unverified', origin: 'imported' });
    });

    it('is idempotent for the same terminal receipt and refuses a different one', async () => {
      const service = makeService();
      const runId = 'run-server-receipt-idempotent';
      const stuck = await seedNeedsReview(service, runId);
      const receipt = terminalReceipt(runId);
      const settled = await service.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: stuck.revision,
        expectedDigest: DIGEST_A, mode: 'published', result: receipt,
      });

      await expect(service.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: settled.revision,
        expectedDigest: DIGEST_A, mode: 'published', result: receipt,
      })).resolves.toEqual(settled);

      await expect(service.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: settled.revision,
        expectedDigest: DIGEST_A, mode: 'published',
        result: terminalReceipt(runId, { releasedAt: '2026-12-13T02:00:00.000Z' }),
      })).rejects.toThrow(/terminal release receipt cannot be replaced/i);
    });

    it('settles abandoned needs-review only with recorded rollback evidence', async () => {
      const service = makeService();
      const runId = 'run-server-receipt-abandoned';
      const stuck = await seedNeedsReview(service, runId, 'abandoned');
      expect(stuck).toMatchObject({ phase: 'needs-review', abandonEvidence: 'rollback-complete' });

      const settled = await service.reconcileServerRelease({
        ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: stuck.revision,
        expectedDigest: DIGEST_A, mode: 'abandoned',
        result: terminalReceipt(runId, { mode: 'abandoned' }),
      });
      expect(settled).toMatchObject({ phase: 'abandoned', serverState: 'released',
        release: { mode: 'abandoned', evidenceKind: 'rollback-complete' } });
    });

    it('rearms only the same uncertain abandon intent after matching holding readback', async () => {
      const service = makeService();
      const runId = 'run-rearm-abandon';
      const stuck = await seedNeedsReview(service, runId, 'abandoned');
      const input = { ownerUserId: OWNER, runId, authFence: FENCE, expectedRevision: stuck.revision,
        expectedDigest: DIGEST_A, mode: 'abandoned' as const,
        observed: { state: 'holding' as const, runId, payloadDigest: DIGEST_A, objectCount: 2 } };
      await expect(service.rearmReleaseAfterHolding({ ...input,
        observed: { ...input.observed, payloadDigest: DIGEST_B } })).rejects.toThrow(/holding evidence/i);
      await expect(service.rearmReleaseAfterHolding({ ...input,
        expectedRevision: stuck.revision - 1 })).rejects.toThrow(/revision/i);
      const rearmed = await service.rearmReleaseAfterHolding(input);
      expect(rearmed).toMatchObject({ phase: 'abandon-pending', serverState: 'holding',
        expectedDigest: DIGEST_A, abandonEvidence: 'rollback-complete',
        release: { mode: 'abandoned', result: 'unknown' } });
      expect(rearmed.history.at(-1)?.code).toBe('release-holding-confirmed-abandoned');
      expect(rearmed.revision).toBe(stuck.revision + 1);
    });

    it('refuses to rearm a published unknown intent as abandoned', async () => {
      const service = makeService();
      const runId = 'run-rearm-wrong-mode';
      const stuck = await seedNeedsReview(service, runId);
      await expect(service.rearmReleaseAfterHolding({ ownerUserId: OWNER, runId, authFence: FENCE,
        expectedRevision: stuck.revision, expectedDigest: DIGEST_A, mode: 'abandoned',
        observed: { state: 'holding', runId, payloadDigest: DIGEST_A, objectCount: 2 },
      })).rejects.toThrow(/abandon intent/i);
      expect(await service.find(OWNER, runId)).toEqual(stuck);
    });

    it('preserves the full same-digest import candidate as read-only evidence', async () => {
      const service = makeService();
      const runId = 'run-import-evidence';
      await service.begin(beginInput(runId));
      await service.recordAcquire({ ownerUserId: OWNER, runId, authFence: FENCE, result: heldResult(runId) });
      const live = await service.find(OWNER, runId);
      const candidate = {
        ...live!,
        abandonEvidence: 'rollback-complete' as const,
        history: [...live!.history, { at: '2026-12-13T00:00:05.000Z', phase: 'restored-local' as const,
          code: 'restore-completed' }],
      };
      const snapshot = { schemaVersion: 1, format: 'ATTACHMENT_RESTORE_HOLD_REGISTRY_V1', ownerUserId: OWNER,
        exportedAt: '2026-12-13T00:00:00.000Z', records: [candidate], malformed: [] };

      const result = await service.importEvidence(snapshot, OWNER);
      expect(result).toEqual({ imported: 0, rejected: 0, conflicts: 1 });

      const exported = await service.exportSnapshot(OWNER);
      const preserved = exported.malformed.find(item => item.reason === 'import-conflict');
      expect(preserved).toBeDefined();
      expect(preserved!.raw).toMatchObject({ runId, abandonEvidence: 'rollback-complete' });
      expect((preserved!.raw as AttachmentRestoreHoldRegistryRecord).history
        .some(entry => entry.code === 'restore-completed')).toBe(true);
      expect(await service.find(OWNER, runId)).toMatchObject({ phase: 'held', abandonEvidence: null });
    });
  });
});
