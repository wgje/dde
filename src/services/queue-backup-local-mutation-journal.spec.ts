import { IDBFactory } from 'fake-indexeddb';
import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoggerService } from './logger.service';
import {
  QUEUE_BACKUP_DB_NAME,
  QUEUE_BACKUP_STORE_NAME,
  QueueBackupService,
  type QueueBackupRecord,
} from './queue-backup.service';
import type { QueuedAction } from './action-queue.types';
import {
  SnapshotDurableAuthority,
  type SnapshotCandidate,
} from './offline-snapshot-durable-authority';
import {
  createQueueBackupLocalMutationIntent,
  createQueueBackupLocalMutationSnapshotMarker,
  digestQueueBackupLocalMutationActions,
  type QueueBackupLocalMutationIntentInput,
  type QueueBackupLocalMutationProofToken,
  type QueueBackupLocalMutationSealBinding,
} from './queue-backup-local-mutation-journal';

const authorities: SnapshotDurableAuthority[] = [];

function action(owner: string, projectId = crypto.randomUUID()): QueuedAction {
  const id = crypto.randomUUID();
  return {
    id, operationId: crypto.randomUUID(), type: 'update', entityType: 'project', entityId: projectId,
    payload: { project: { id: projectId, name: 'local mutation', tasks: [], connections: [] }, sourceUserId: owner },
    timestamp: 1, retryCount: 0,
  } as unknown as QueuedAction;
}

function fixture() {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [QueueBackupService,
    { provide: LoggerService, useValue: { category: () => logger } }] });
  const service = runInInjectionContext(injector, () => injector.get(QueueBackupService));
  return { service, logger };
}

function authorityFor(owner: string): SnapshotDurableAuthority {
  const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
  authorities.push(authority);
  return authority;
}

function candidate(owner: string, candidateId: string, marker: {
  schemaVersion: 1; intentIdentity: string; payloadBinding: string;
}): SnapshotCandidate {
  const savedAt = '2026-12-06T00:00:00.000Z';
  return {
    id: candidateId, ownerUserId: owner, savedAt,
    payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: marker }),
  };
}

async function issueCurrentProof(
  authority: SnapshotDurableAuthority,
  owner: string,
  candidateId: string,
  intentIdentity: string,
  payloadBinding: string,
): Promise<{ binding: QueueBackupLocalMutationSealBinding; token: QueueBackupLocalMutationProofToken }> {
  const value = candidate(owner, candidateId, createQueueBackupLocalMutationSnapshotMarker(intentIdentity, payloadBinding));
  const reserved = await authority.reserve(value);
  const committed = await authority.commit({ ownerUserId: owner, candidateId });
  if (committed.status !== 'committed' && committed.status !== 'already-committed') throw new Error('candidate commit failed');
  const binding = {
    ownerUserId: owner, candidateId, ordinal: reserved.ordinal, intentIdentity, payloadBinding,
  };
  return { binding, token: await authority.issueLocalMutationProof(binding) };
}

function intentInput(owner: string, candidateId = crypto.randomUUID()): QueueBackupLocalMutationIntentInput {
  const projectId = crypto.randomUUID();
  const localAction = action(owner, projectId);
  return {
    operationIds: [localAction.operationId], ownerUserId: owner, projectIds: [projectId],
    actionIds: [localAction.id], actions: [localAction],
    touchedEntities: [{ entityType: 'task', entityId: crypto.randomUUID(), before: null, after: { title: 'after' }, structuralReceiptBindings: [] }],
    structuralReceiptBindings: [], baseline: 'revision-1', timestamp: 10,
    expectedSnapshot: { candidateId },
  };
}

function readRecord(owner: string): Promise<QueueBackupRecord | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const request = tx.objectStore(QUEUE_BACKUP_STORE_NAME).get(`queue-backup:${owner}`);
      tx.oncomplete = () => { db.close(); resolve(request.result as QueueBackupRecord | undefined); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
    open.onerror = () => reject(open.error);
  });
}

function putRecord(record: QueueBackupRecord): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
      tx.objectStore(QUEUE_BACKUP_STORE_NAME).put(record);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
    open.onerror = () => reject(open.error);
  });
}
describe('QueueBackup local mutation journal', () => {
  beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
  afterEach(() => {
    for (const authority of authorities.splice(0)) authority.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reports prepared journal state and refuses unreadable owner evidence for reload', async () => {
    const { service } = fixture();
    const owner = crypto.randomUUID();

    await expect(service.inspectLocalMutationJournalForReload(owner)).resolves.toMatchObject({
      status: 'clear', reason: 'NO_PREPARED_INTENT', entries: [],
    });
    await expect(service.prepareLocalMutationJournal(owner, intentInput(owner))).resolves.toMatchObject({ status: 'prepared' });
    await expect(service.inspectLocalMutationJournalForReload(owner)).resolves.toMatchObject({
      status: 'pending', reason: 'PREPARED_INTENT_NOT_CURRENT_COMMITTED',
      entries: [expect.objectContaining({ disposition: 'not-current-committed' })],
    });

    const record = await readRecord(owner);
    expect(record).toBeDefined();
    await putRecord({ ...record!, ownerUserId: 'foreign-owner' });
    await expect(service.inspectLocalMutationJournalForReload(owner)).resolves.toMatchObject({
      status: 'unreadable', reason: 'LOCAL_MUTATION_JOURNAL_UNREADABLE',
    });
  });

  it('persists prepared evidence without runnable actions, then seals exactly once with the trusted authority', async () => {
    const { service } = fixture();
    const owner = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const input = intentInput(owner, candidateId);
    const built = await createQueueBackupLocalMutationIntent(input);

    await expect(service.prepareLocalMutationJournal(owner, input)).resolves.toEqual({
      status: 'prepared', identity: built.intentIdentity,
    });
    await expect(service.prepareLocalMutationJournal(owner, input)).resolves.toEqual({
      status: 'already-prepared', identity: built.intentIdentity,
    });
    expect(await service.restoreQueue(owner)).toEqual([]);
    const rawPrepared = await readRecord(owner);
    expect(rawPrepared?.localMutationJournal?.entries).toHaveLength(1);
    expect(rawPrepared?.localMutationJournal?.entries[0].intent.actions).toEqual(input.actions);
    expect(rawPrepared?.actions).toEqual([]);

    const current = await issueCurrentProof(
      authorityFor(owner), owner, candidateId, built.intentIdentity, built.payloadBinding,
    );
    const identity = { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
    await expect(service.activateLocalMutationJournal(owner, identity, current.binding, current.token))
      .resolves.toMatchObject({ status: 'activated', identity: built.intentIdentity, queue: input.actions });
    expect(await service.restoreQueue(owner)).toEqual(input.actions);
    const rawActivated = await readRecord(owner);
    expect(rawActivated?.localMutationJournal?.entries[0]).toMatchObject({
      phase: 'activated',
      proof: {
        ownerUserId: owner, candidateId, ordinal: current.binding.ordinal,
        intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding, verification: 'verified',
      },
    });

    await expect(service.activateLocalMutationJournal(owner, identity, current.binding, current.token))
      .resolves.toMatchObject({ status: 'already-activated', queue: input.actions });
    expect(await service.restoreQueue(owner)).toEqual(input.actions);
  });

  it('fails closed without an authority token and rejects forged or mismatched tokens', async () => {
    const { service } = fixture();
    const owner = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const input = intentInput(owner, candidateId);
    const built = await createQueueBackupLocalMutationIntent(input);
    await service.prepareLocalMutationJournal(owner, input);
    const identity = { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
    const authority = authorityFor(owner);
    const current = await issueCurrentProof(authority, owner, candidateId, built.intentIdentity, built.payloadBinding);

    await expect(service.activateLocalMutationJournal(owner, identity, current.binding, null))
      .resolves.toEqual({ status: 'proof-rejected', reason: 'authority-unavailable' });
    await expect(service.activateLocalMutationJournal(owner, identity, current.binding, {}))
      .resolves.toEqual({ status: 'proof-rejected', reason: 'unrecognized-proof' });
    await expect(service.activateLocalMutationJournal(owner, identity, current.binding, structuredClone(current.token)))
      .resolves.toEqual({ status: 'proof-rejected', reason: 'unrecognized-proof' });

    const otherCandidateId = crypto.randomUUID();
    const other = await issueCurrentProof(authority, owner, otherCandidateId, built.intentIdentity, built.payloadBinding);
    await expect(service.activateLocalMutationJournal(owner, identity, current.binding, other.token))
      .resolves.toEqual({ status: 'proof-rejected', reason: 'proof-binding-mismatch' });
    expect(await service.restoreQueue(owner)).toEqual([]);
    expect((await readRecord(owner))?.localMutationJournal?.entries[0].phase).toBe('prepared');
  });

  it('rejects a token after its issuing authority closes and never trusts a caller-supplied callback', async () => {
    const { service } = fixture();
    const owner = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const input = intentInput(owner, candidateId);
    const built = await createQueueBackupLocalMutationIntent(input);
    await service.prepareLocalMutationJournal(owner, input);
    const authority = authorityFor(owner);
    const current = await issueCurrentProof(authority, owner, candidateId, built.intentIdentity, built.payloadBinding);
    authority.close();
    const identity = { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
    await expect(service.activateLocalMutationJournal(owner, identity, current.binding, current.token))
      .resolves.toEqual({ status: 'proof-rejected', reason: 'closed-or-unrecognized-proof' });
    expect((await readRecord(owner))?.localMutationJournal?.entries[0].phase).toBe('prepared');
  });

  it('rejects changed intent for a reused operation id without replacing original evidence', async () => {
    const { service } = fixture();
    const owner = crypto.randomUUID();
    const input = intentInput(owner);
    await service.prepareLocalMutationJournal(owner, input);
    const original = await readRecord(owner);
    const changed = { ...input, baseline: 'revision-2', timestamp: 11 };
    await expect(service.prepareLocalMutationJournal(owner, changed)).resolves.toEqual({
      status: 'conflict', reason: 'intent-conflict',
    });
    expect((await readRecord(owner))?.localMutationJournal).toEqual(original?.localMutationJournal);
  });

  it('keeps owner A/B evidence isolated across A-B-A and preserves journal across legacy writes', async () => {
    const first = fixture(); const second = fixture();
    const ownerA = crypto.randomUUID(); const ownerB = crypto.randomUUID();
    const inputA = intentInput(ownerA); const inputB = intentInput(ownerB);
    await Promise.all([
      first.service.prepareLocalMutationJournal(ownerA, inputA),
      second.service.prepareLocalMutationJournal(ownerA, inputA),
      first.service.prepareLocalMutationJournal(ownerB, inputB),
    ]);
    expect((await readRecord(ownerA))?.localMutationJournal?.entries).toHaveLength(1);
    expect((await readRecord(ownerB))?.localMutationJournal?.entries).toHaveLength(1);
    expect(await first.service.updateQueueStrictly(ownerA, queue => [...queue, action(ownerA)]))
      .toMatchObject({ status: 'committed' });
    expect((await readRecord(ownerA))?.localMutationJournal?.entries).toHaveLength(1);
    expect((await readRecord(ownerB))?.localMutationJournal?.entries).toHaveLength(1);
    expect(await first.service.restoreQueue(ownerB)).toEqual([]);
  });

  it('serializes concurrent seals so exact actions are appended once', async () => {
    const first = fixture(); const second = fixture();
    const owner = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const input = intentInput(owner, candidateId);
    const built = await createQueueBackupLocalMutationIntent(input);
    await first.service.prepareLocalMutationJournal(owner, input);
    const current = await issueCurrentProof(
      authorityFor(owner), owner, candidateId, built.intentIdentity, built.payloadBinding,
    );
    const identity = { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
    const results = await Promise.all([
      first.service.activateLocalMutationJournal(owner, identity, current.binding, current.token),
      second.service.activateLocalMutationJournal(owner, identity, current.binding, current.token),
    ]);
    expect(results.map(result => result.status).sort()).toEqual(['activated', 'already-activated']);
    expect(await first.service.restoreQueue(owner)).toEqual(input.actions);
    expect((await readRecord(owner))?.localMutationJournal?.entries[0].phase).toBe('activated');
  });

  it('conflicts if the exact action identity became runnable before seal', async () => {
    const { service } = fixture();
    const owner = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const input = intentInput(owner, candidateId);
    const built = await createQueueBackupLocalMutationIntent(input);
    await service.prepareLocalMutationJournal(owner, input);
    await service.updateQueueStrictly(owner, () => [input.actions[0]]);
    const current = await issueCurrentProof(
      authorityFor(owner), owner, candidateId, built.intentIdentity, built.payloadBinding,
    );
    const identity = { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
    await expect(service.activateLocalMutationJournal(owner, identity, current.binding, current.token))
      .resolves.toEqual({ status: 'conflict', reason: 'action-conflict' });
    expect(await service.restoreQueue(owner)).toEqual(input.actions);
    expect((await readRecord(owner))?.localMutationJournal?.entries[0].phase).toBe('prepared');
  });

  it('does not acknowledge an aborted prepare or seal transaction', async () => {
    const { service } = fixture();
    const owner = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const input = intentInput(owner, candidateId);
    const built = await createQueueBackupLocalMutationIntent(input);
    const originalPut = IDBObjectStore.prototype.put;
    let spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = originalPut.apply(this, args as Parameters<IDBObjectStore['put']>);
      this.transaction.abort();
      return request;
    });
    try {
      await expect(service.prepareLocalMutationJournal(owner, input))
        .resolves.toEqual({ status: 'storage-failed' });
    } finally { spy.mockRestore(); }
    expect(await readRecord(owner)).toBeUndefined();

    await service.prepareLocalMutationJournal(owner, input);
    const current = await issueCurrentProof(
      authorityFor(owner), owner, candidateId, built.intentIdentity, built.payloadBinding,
    );
    spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = originalPut.apply(this, args as Parameters<IDBObjectStore['put']>);
      this.transaction.abort();
      return request;
    });
    try {
      await expect(service.activateLocalMutationJournal(owner, {
        intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding,
      }, current.binding, current.token)).resolves.toEqual({ status: 'storage-failed' });
    } finally { spy.mockRestore(); }
    expect(await service.restoreQueue(owner)).toEqual([]);
    expect((await readRecord(owner))?.localMutationJournal?.entries[0].phase).toBe('prepared');
  });

  it('rejects raw journal-action tampering before sealing even when the old payload digest remains', async () => {
    const { service } = fixture();
    const owner = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const input = intentInput(owner, candidateId);
    const built = await createQueueBackupLocalMutationIntent(input);
    await service.prepareLocalMutationJournal(owner, input);
    const record = await readRecord(owner);
    if (!record?.localMutationJournal) throw new Error('prepared journal missing');
    const tampered = structuredClone(record);
    const entry = tampered.localMutationJournal!.entries[0];
    const action = entry.intent.actions[0] as unknown as { payload: { project: { name: string } } };
    action.payload.project.name = 'tampered but stale digest';
    await putRecord(tampered);

    const current = await issueCurrentProof(
      authorityFor(owner), owner, candidateId, built.intentIdentity, built.payloadBinding,
    );
    await expect(service.activateLocalMutationJournal(owner, {
      intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding,
    }, current.binding, current.token)).resolves.toEqual({
      status: 'conflict', reason: 'malformed-journal',
    });
    expect(await service.restoreQueue(owner)).toEqual([]);
  });

  it('retires prepared evidence on full wipe so a late real token cannot reactivate it', async () => {
    const { service } = fixture();
    const owner = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const input = intentInput(owner, candidateId);
    const built = await createQueueBackupLocalMutationIntent(input);
    await service.prepareLocalMutationJournal(owner, input);
    const current = await issueCurrentProof(
      authorityFor(owner), owner, candidateId, built.intentIdentity, built.payloadBinding,
    );
    await expect(service.clearQueueForFullWipe(owner)).resolves.toBe(true);
    const retired = await readRecord(owner);
    expect(retired?.actions).toEqual([]);
    expect(retired?.localMutationJournal?.entries[0]).toMatchObject({
      phase: 'blocked', blockedReason: 'explicit-full-wipe',
    });

    await expect(service.activateLocalMutationJournal(owner, {
      intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding,
    }, current.binding, current.token)).resolves.toEqual({
      status: 'conflict', reason: 'identity-conflict',
    });
    expect(await service.restoreQueue(owner)).toEqual([]);
    expect((await readRecord(owner))?.localMutationJournal?.entries[0].phase).toBe('blocked');
  });
  it.each([
    ['before transaction read', 0],
    ['after transaction read', 1],
    ['immediately before queue write', 2],
    ['immediately after queue write', 3],
  ])('rejects an Auth A-B-A guard %s and never releases actions', async (_label, gate) => {
    const { service } = fixture();
    const owner = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const input = intentInput(owner, candidateId);
    const built = await createQueueBackupLocalMutationIntent(input);
    await service.prepareLocalMutationJournal(owner, input);
    const current = await issueCurrentProof(
      authorityFor(owner), owner, candidateId, built.intentIdentity, built.payloadBinding,
    );
    let checks = 0;
    const guard = { isCurrent: () => checks++ < gate };
    await expect(service.activateLocalMutationJournal(owner, {
      intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding,
    }, current.binding, current.token, guard)).resolves.toMatchObject({ status: 'proof-rejected' });
    expect(await service.restoreQueue(owner)).toEqual([]);
    expect((await readRecord(owner))?.localMutationJournal?.entries[0].phase).toBe('prepared');
  });
  it('rejects a full wipe and a new prepare in the same millisecond by exact generation, not time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-12-07T00:00:00.000Z');
      const { service } = fixture();
      const owner = crypto.randomUUID();
      const firstInput = intentInput(owner);
      const first = await createQueueBackupLocalMutationIntent(firstInput);
      await expect(service.prepareLocalMutationJournal(owner, firstInput)).resolves.toMatchObject({ status: 'prepared' });
      const firstProof = await issueCurrentProof(authorityFor(owner), owner,
        firstInput.expectedSnapshot.candidateId, first.intentIdentity, first.payloadBinding);
      await expect(service.clearQueueForFullWipe(owner)).resolves.toBe(true);
      const secondInput = intentInput(owner);
      const second = await createQueueBackupLocalMutationIntent(secondInput);
      await expect(service.prepareLocalMutationJournal(owner, secondInput)).resolves.toMatchObject({ status: 'prepared' });
      const secondProof = await issueCurrentProof(authorityFor(owner), owner,
        secondInput.expectedSnapshot.candidateId, second.intentIdentity, second.payloadBinding);

      const journal = await service.readCompleteLocalMutationJournal(owner);
      const firstEntry = journal?.entries.find(entry => entry.intentIdentity === first.intentIdentity);
      const secondEntry = journal?.entries.find(entry => entry.intentIdentity === second.intentIdentity);
      expect(firstEntry?.retirementGeneration ?? 0).toBeLessThan(journal?.journalRetirementGeneration ?? 0);
      expect(secondEntry?.retirementGeneration ?? 0).toBe(journal?.journalRetirementGeneration ?? 0);

      await expect(service.activateLocalMutationJournal(owner, {
        intentIdentity: first.intentIdentity, payloadBinding: first.payloadBinding,
      }, firstProof.binding, firstProof.token)).resolves.toMatchObject({ status: 'conflict' });
      await expect(service.activateLocalMutationJournal(owner, {
        intentIdentity: second.intentIdentity, payloadBinding: second.payloadBinding,
      }, secondProof.binding, secondProof.token)).resolves.toMatchObject({ status: 'activated' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('inspects legacy absence, exact rows, damaged rows and stale generations without collapsing them', async () => {
    const { service } = fixture();
    const legacyOwner = crypto.randomUUID();
    expect(await service.inspectLocalMutationJournalEntry(legacyOwner, crypto.randomUUID())).toEqual({ status: 'absent' });

    const owner = crypto.randomUUID();
    const input = intentInput(owner);
    const built = await createQueueBackupLocalMutationIntent(input);
    await expect(service.prepareLocalMutationJournal(owner, input)).resolves.toMatchObject({ status: 'prepared' });
    const present = await service.inspectLocalMutationJournalEntry(owner, built.intentIdentity);
    expect(present.status).toBe('present');

    const tampered = await readRecord(owner);
    if (!tampered?.localMutationJournal) throw new Error('journal missing');
    const rowId = `queue-backup-entry:${encodeURIComponent(owner)}:${built.intentIdentity}`;
    const row = await new Promise<unknown>((resolve, reject) => {
      const open = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
        const request = tx.objectStore(QUEUE_BACKUP_STORE_NAME).get(rowId);
        tx.oncomplete = () => { db.close(); resolve(request.result); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
      open.onerror = () => reject(open.error);
    });
    if (!row || typeof row !== 'object') throw new Error('row missing');
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
        tx.objectStore(QUEUE_BACKUP_STORE_NAME).put({ ...(row as object), intentIdentity: 'tampered' });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
      open.onerror = () => reject(open.error);
    });
    expect(await service.inspectLocalMutationJournalEntry(owner, built.intentIdentity)).toEqual({ status: 'unreadable' });

    const evictedOwner = crypto.randomUUID();
    const evictedInput = intentInput(evictedOwner);
    const evicted = await createQueueBackupLocalMutationIntent(evictedInput);
    await expect(service.prepareLocalMutationJournal(evictedOwner, evictedInput)).resolves.toMatchObject({ status: 'prepared' });
    for (let index = 0; index < 70; index += 1) {
      await expect(service.prepareLocalMutationJournal(evictedOwner, intentInput(evictedOwner))).resolves.toMatchObject({ status: 'prepared' });
    }
    await expect(service.clearQueueForFullWipe(evictedOwner)).resolves.toBe(true);
    const retiredInspection = await service.inspectLocalMutationJournalEntry(evictedOwner, evicted.intentIdentity);
    expect(retiredInspection.status).toBe('present');
    if (retiredInspection.status !== 'present') throw new Error('retired entry missing');
    expect(retiredInspection.entry).toMatchObject({ phase: 'blocked', blockedReason: 'explicit-full-wipe' });
    expect(await service.readPreparedLocalMutationJournalEntry(evictedOwner, evicted.intentIdentity)).toBeNull();
  });
  it('keeps an old evicted entry retired even when the wall clock moves backwards', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { service } = fixture();
      const owner = crypto.randomUUID();
      vi.setSystemTime('2026-12-08T00:00:00.000Z');
      const input = intentInput(owner);
      const built = await createQueueBackupLocalMutationIntent(input);
      await expect(service.prepareLocalMutationJournal(owner, input)).resolves.toMatchObject({ status: 'prepared' });
      for (let index = 0; index < 70; index += 1) {
        await expect(service.prepareLocalMutationJournal(owner, intentInput(owner))).resolves.toMatchObject({ status: 'prepared' });
      }
      const proof = await issueCurrentProof(authorityFor(owner), owner,
        input.expectedSnapshot.candidateId, built.intentIdentity, built.payloadBinding);
      vi.setSystemTime('2026-12-07T00:00:00.000Z');
      await expect(service.clearQueueForFullWipe(owner)).resolves.toBe(true);
      const result = await service.activateLocalMutationJournal(owner, {
        intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding,
      }, proof.binding, proof.token);
      expect(['conflict', 'proof-rejected']).toContain(result.status);
      expect(await service.restoreQueue(owner)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('binds canonical identity to exact actions and deltas, not timestamp alone', async () => {
    const owner = crypto.randomUUID();
    const input = intentInput(owner);
    const first = await createQueueBackupLocalMutationIntent(input);
    const changedTimestamp = await createQueueBackupLocalMutationIntent({ ...input, timestamp: 11 });
    const changedDelta = await createQueueBackupLocalMutationIntent({
      ...input,
      touchedEntities: input.touchedEntities.map(delta => ({ ...delta, after: { title: 'different after' } })),
    });
    expect(first.payloadBinding).toBe(await digestQueueBackupLocalMutationActions(input.actions));
    expect(first.intentIdentity).not.toBe(changedTimestamp.intentIdentity);
    expect(first.intentIdentity).not.toBe(changedDelta.intentIdentity);
    expect(createQueueBackupLocalMutationSnapshotMarker(first.intentIdentity, first.payloadBinding))
      .toEqual({ schemaVersion: 1, intentIdentity: first.intentIdentity, payloadBinding: first.payloadBinding });
    expect(first.intent.actions).toEqual(input.actions);
  });
});