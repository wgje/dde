import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueueBackupService, QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_DB_VERSION, QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';
import { LoggerService } from './logger.service';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import { createQueueBackupLocalMutationIntent, createQueueBackupLocalMutationSnapshotMarker, isQueueBackupLocalMutationEntryCurrent, type QueueBackupLocalMutationIntentInput } from './queue-backup-local-mutation-journal';
import { QUEUE_BACKUP_LOCAL_MUTATION_HOT_WINDOW, queueBackupLocalMutationActionClaimId } from './queue-backup-local-mutation-entry-store';
import type { QueuedAction } from './action-queue.types';
let owner: string; let service: QueueBackupService; let authority: SnapshotDurableAuthority;
beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory()); owner = crypto.randomUUID();
  const injector = Injector.create({ providers: [QueueBackupService,
    { provide: LoggerService, useValue: { category: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }] });
  service = runInInjectionContext(injector, () => injector.get(QueueBackupService));
  authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
});
afterEach(() => { authority.close(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function intent(): QueueBackupLocalMutationIntentInput {
  const projectId = crypto.randomUUID();
  const action: QueuedAction = { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'project', entityId: projectId,
    payload: { project: { id: projectId, name: 'original', description: '', createdDate: '2026-12-07', tasks: [], connections: [] }, sourceUserId: owner }, timestamp: 1, retryCount: 0 };
  return { ownerUserId: owner, actions: [action], actionIds: [action.id], operationIds: [action.operationId], projectIds: [projectId],
    touchedEntities: [], structuralReceiptBindings: [], baseline: 'original-baseline', timestamp: 1, expectedSnapshot: { candidateId: crypto.randomUUID() } };
}
async function proof(input: QueueBackupLocalMutationIntentInput) {
  const built = await createQueueBackupLocalMutationIntent(input); const marker = createQueueBackupLocalMutationSnapshotMarker(built.intentIdentity, built.payloadBinding);
  const candidateId = input.expectedSnapshot.candidateId; const savedAt = new Date().toISOString();
  const reservation = await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: marker }) });
  await authority.commit({ ownerUserId: owner, candidateId });
  const binding = { ownerUserId: owner, candidateId, ordinal: reservation.ordinal, ...built };
  const exact = { ownerUserId: owner, candidateId, ordinal: reservation.ordinal, intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
  return { built, binding: exact, token: await authority.issueLocalMutationProof(binding) };
}
async function evict() { for (let index = 0; index < QUEUE_BACKUP_LOCAL_MUTATION_HOT_WINDOW + 2; index += 1) expect((await service.prepareLocalMutationJournal(owner, intent())).status).toBe('prepared'); }
async function put(value: unknown) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_DB_VERSION); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite'); tx.objectStore(QUEUE_BACKUP_STORE_NAME).put(value); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); }); }
  finally { db.close(); }
}

describe('bounded local mutation history identity and retirement', () => {
  it('retries an evicted prepared intent without rewriting history or increasing the count', async () => {
    const original = intent(); await service.prepareLocalMutationJournal(owner, original); await evict();
    const before = await service.readCompleteLocalMutationJournal(owner);
    expect((await service.prepareLocalMutationJournal(owner, original)).status).toBe('already-prepared');
    expect(await service.readCompleteLocalMutationJournal(owner)).toEqual(before);
  }, 10000);
  it('never downgrades an evicted activated entry or erases its exact seal proof on retry', async () => {
    const original = intent(); await service.prepareLocalMutationJournal(owner, original); const committed = await proof(original);
    expect((await service.activateLocalMutationJournal(owner, committed.built, committed.binding, committed.token, { isCurrent: () => true })).status).toBe('activated');
    await evict(); const before = await service.readCompleteLocalMutationJournal(owner);
    expect((await service.prepareLocalMutationJournal(owner, original)).status).toBe('already-activated');
    expect(await service.readCompleteLocalMutationJournal(owner)).toEqual(before);
  }, 10000);
  it('rejects a damaged identity claim instead of treating it as an absent claim and overwriting it', async () => {
    const original = intent(); await service.prepareLocalMutationJournal(owner, original); await evict();
    const id = queueBackupLocalMutationActionClaimId(owner, original.actionIds[0]);
    const damaged = { id, kind: 'local-mutation-claim', schemaVersion: 1, ownerUserId: owner, intentIdentity: 17 };
    await put(damaged);
    const other = intent(); const action = { ...other.actions[0], id: original.actionIds[0] };
    const result = await service.prepareLocalMutationJournal(owner, { ...other, actions: [action], actionIds: [action.id] });
    expect(['conflict', 'rejected', 'storage-failed']).toContain(result.status);
  }, 10000);
  it('allows a genuinely new intent after full wipe in the same millisecond', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime('2026-12-07T00:00:00.000Z');
    await service.prepareLocalMutationJournal(owner, intent()); expect(await service.clearQueueForFullWipe(owner)).toBe(true);
    const next = intent(); expect((await service.prepareLocalMutationJournal(owner, next)).status).toBe('prepared'); const committed = await proof(next);
    expect((await service.activateLocalMutationJournal(owner, committed.built, committed.binding, committed.token, { isCurrent: () => true })).status).toBe('activated');
  });
  it('keeps an evicted pre-wipe intent retired even when the wall clock moves backwards', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime('2026-12-08T00:00:00.000Z');
    const original = intent(); await service.prepareLocalMutationJournal(owner, original); const committed = await proof(original); await evict();
    vi.setSystemTime('2026-12-07T00:00:00.000Z'); expect(await service.clearQueueForFullWipe(owner)).toBe(true);
    const result = await service.activateLocalMutationJournal(owner, committed.built, committed.binding, committed.token, { isCurrent: () => true });
    expect(['proof-rejected', 'conflict']).toContain(result.status); expect(await service.restoreQueue(owner)).toEqual([]);
    const history = await service.readCompleteLocalMutationJournal(owner);
    const retired = history!.entries.find(entry => entry.intentIdentity === committed.built.intentIdentity);
    expect(retired).toBeDefined(); expect(isQueueBackupLocalMutationEntryCurrent(history!, retired!)).toBe(false);
  }, 10000);
});
