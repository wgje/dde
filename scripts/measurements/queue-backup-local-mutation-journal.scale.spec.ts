import { IDBFactory } from 'fake-indexeddb';
import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoggerService } from '../../src/services/logger.service';
import { QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME, QueueBackupService, type QueueBackupRecord } from '../../src/services/queue-backup.service';
import type { QueuedAction } from '../../src/services/action-queue.types';
import { SnapshotDurableAuthority } from '../../src/services/offline-snapshot-durable-authority';
import {
  createQueueBackupLocalMutationIntent, createQueueBackupLocalMutationSnapshotMarker,
  type QueueBackupLocalMutationIntentInput,
} from '../../src/services/queue-backup-local-mutation-journal';

function fixture() {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [QueueBackupService,
    { provide: LoggerService, useValue: { category: () => logger } }] });
  return runInInjectionContext(injector, () => injector.get(QueueBackupService));
}

function smallEdit(owner: string, projectId: string, index: number): QueueBackupLocalMutationIntentInput {
  const id = crypto.randomUUID(); const operationId = crypto.randomUUID();
  const queued = {
    id, operationId, type: 'update', entityType: 'project', entityId: projectId,
    payload: { project: { id: projectId, name: `edit-${index}`, tasks: [], connections: [] }, sourceUserId: owner },
    timestamp: index, retryCount: 0,
  } as unknown as QueuedAction;
  return {
    operationIds: [operationId], ownerUserId: owner, projectIds: [projectId],
    actionIds: [id], actions: [queued],
    touchedEntities: [{ entityType: 'task', entityId: crypto.randomUUID(), before: { title: 'a' }, after: { title: `a${index}` }, structuralReceiptBindings: [] }],
    structuralReceiptBindings: [], baseline: `rev-${index}`, timestamp: index,
    expectedSnapshot: { candidateId: crypto.randomUUID() },
  };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function readRecord(owner: string): Promise<QueueBackupRecord | undefined> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const request = tx.objectStore(QUEUE_BACKUP_STORE_NAME).get(`queue-backup:${owner}`);
      tx.oncomplete = () => resolve(request.result as QueueBackupRecord | undefined);
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

describe('QueueBackup local mutation journal scale', () => {
  beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
  afterEach(() => vi.unstubAllGlobals());


  it('prepare-only 1000 edits stays bounded and linear (isolates authority)', async () => {
    const service = fixture();
    const owner = crypto.randomUUID(); const projectId = crypto.randomUUID();
    let puts = 0; const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      puts += 1; return originalPut.apply(this, args);
    } as IDBObjectStore['put'];
    const started = performance.now();
    try {
      for (let index = 0; index < 1000; index++) {
        const input = smallEdit(owner, projectId, index);
        const prepared = await service.prepareLocalMutationJournal(owner, input);
        if (prepared.status !== 'prepared') throw new Error('prepare ' + prepared.status);
      }
      const record = await readRecord(owner);
      const full = await service.readCompleteLocalMutationJournal(owner);
      console.log('PREPARE_ONLY ' + JSON.stringify({
        hotWindow: record?.localMutationJournal?.entries.length ?? 0,
        hotBytes: byteLength(record?.localMutationJournal),
        historyEntries: full?.entries.length ?? 0,
        puts, elapsedMs: Math.round(performance.now() - started),
        heapMb: Math.round(process.memoryUsage().heapUsed / 1048576),
      }));
      expect(full?.entries.length).toBe(1000);
      expect(record?.localMutationJournal?.entries.length).toBeLessThanOrEqual(64);
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }
  }, 1800000);

  it('authority-only 1000 candidates isolates snapshot storage cost', async () => {
    console.log('MARK candidate-authority');
    const owner = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
    let puts = 0; const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      puts += 1; return originalPut.apply(this, args);
    } as IDBObjectStore['put'];
    const started = performance.now();
    try {
      for (let index = 0; index < 1000; index++) {
        const candidateId = crypto.randomUUID();
        const savedAt = `2026-12-07T00:00:00.${String(index % 1000).padStart(3, '0')}Z`;
        const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], index });
        await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
        await authority.commit({ ownerUserId: owner, candidateId });
      }
      console.log('AUTHORITY_ONLY ' + JSON.stringify({
        puts, elapsedMs: Math.round(performance.now() - started),
        heapMb: Math.round(process.memoryUsage().heapUsed / 1048576),
      }));
    } finally {
      IDBObjectStore.prototype.put = originalPut;
      authority.close();
    }
  }, 1800000);

  it('full-path single-run 1000 (fresh instance, no prior cases)', async () => {
    const service = fixture();
    const owner = crypto.randomUUID(); const projectId = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
    const started = performance.now();
    try {
      for (let index = 0; index < 1000; index++) {
        if (index % 200 === 0) {
          console.log('FRESH_HEAP ' + JSON.stringify({ index,
            heapMb: Math.round(process.memoryUsage().heapUsed / 1048576),
            rssMb: Math.round(process.memoryUsage().rss / 1048576) }));
        }
        const input = smallEdit(owner, projectId, index);
        const built = await createQueueBackupLocalMutationIntent(input);
        const candidateId = input.expectedSnapshot.candidateId;
        const marker = createQueueBackupLocalMutationSnapshotMarker(built.intentIdentity, built.payloadBinding);
        const savedAt = `2026-12-07T00:00:00.${String(index % 1000).padStart(3, '0')}Z`;
        const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: marker });
        const reserved = await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
        const committed = await authority.commit({ ownerUserId: owner, candidateId });
        if (committed.status !== 'committed' && committed.status !== 'already-committed') throw new Error(committed.status);
        const prepared = await service.prepareLocalMutationJournal(owner, input);
        if (prepared.status !== 'prepared') throw new Error('prepare ' + prepared.status);
        const binding = { ownerUserId: owner, candidateId, ordinal: reserved.ordinal,
          intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
        const sealed = await service.activateLocalMutationJournal(owner,
          { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding },
          binding, await authority.issueLocalMutationProof(binding));
        if (sealed.status !== 'activated') throw new Error('seal ' + sealed.status);
      }
      const record = await readRecord(owner);
      const full = await service.readCompleteLocalMutationJournal(owner);
      console.log('FRESH_DONE ' + JSON.stringify({
        hotWindow: record?.localMutationJournal?.entries.length ?? 0,
        hotBytes: byteLength(record?.localMutationJournal),
        historyEntries: full?.entries.length ?? 0,
        elapsedMs: Math.round(performance.now() - started),
        heapMb: Math.round(process.memoryUsage().heapUsed / 1048576),
      }));
      expect(full?.entries.length).toBe(1000);
    } finally { authority.close(); }
  }, 1800000);

  it('proof-only 1000 issueLocalMutationProof opens/closes', async () => {
    const owner = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
    const candidateId = crypto.randomUUID();
    const savedAt = '2026-12-07T00:00:00.000Z';
    const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: {
      schemaVersion: 1, intentIdentity: 'sha256:' + 'a'.repeat(64), payloadBinding: 'sha256:' + 'b'.repeat(64) } });
    const reserved = await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
    await authority.commit({ ownerUserId: owner, candidateId });
    const binding = { ownerUserId: owner, candidateId, ordinal: reserved.ordinal,
      intentIdentity: 'sha256:' + 'a'.repeat(64), payloadBinding: 'sha256:' + 'b'.repeat(64) };
    const started = performance.now();
    try {
      for (let index = 0; index < 1000; index++) {
        if (index % 100 === 0) {
          console.log('PROOF_HEAP ' + JSON.stringify({ index,
            heapMb: Math.round(process.memoryUsage().heapUsed / 1048576) }));
        }
        await authority.issueLocalMutationProof(binding);
      }
      console.log('PROOF_DONE ' + JSON.stringify({ elapsedMs: Math.round(performance.now() - started),
        heapMb: Math.round(process.memoryUsage().heapUsed / 1048576) }));
    } finally { authority.close(); }
  }, 1800000);

  it('reserve commit 1000 heap growth', async () => {
    console.log('MARK reserve-commit');
    const owner = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
    const started = performance.now();
    try {
      for (let index = 0; index < 1000; index++) {
        if (index % 100 === 0) {
          console.log('AUTH_HEAP ' + JSON.stringify({ index,
            heapMb: Math.round(process.memoryUsage().heapUsed / 1048576),
            rssMb: Math.round(process.memoryUsage().rss / 1048576) }));
        }
        const candidateId = crypto.randomUUID();
        const savedAt = `2026-12-07T00:00:00.${String(index % 1000).padStart(3, '0')}Z`;
        const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], index });
        await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
        await authority.commit({ ownerUserId: owner, candidateId });
      }
      console.log('AUTH_DONE ' + JSON.stringify({ elapsedMs: Math.round(performance.now() - started),
        heapMb: Math.round(process.memoryUsage().heapUsed / 1048576) }));
    } finally { authority.close(); }
  }, 1800000);

  it('bisect prepare plus proof only', async () => {
    const service = fixture();
    const owner = crypto.randomUUID(); const projectId = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
    const candidateId = crypto.randomUUID();
    const savedAt = '2026-12-07T00:00:00.000Z';
    const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: {
      schemaVersion: 1, intentIdentity: 'sha256:' + 'a'.repeat(64), payloadBinding: 'sha256:' + 'b'.repeat(64) } });
    const reserved = await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
    await authority.commit({ ownerUserId: owner, candidateId });
    const binding = { ownerUserId: owner, candidateId, ordinal: reserved.ordinal,
      intentIdentity: 'sha256:' + 'a'.repeat(64), payloadBinding: 'sha256:' + 'b'.repeat(64) };
    try {
      for (let index = 0; index < 800; index++) {
        if (index % 100 === 0) console.log('BP_HEAP ' + JSON.stringify({ index,
          heapMb: Math.round(process.memoryUsage().heapUsed / 1048576) }));
        await service.prepareLocalMutationJournal(owner, smallEdit(owner, projectId, index));
        await authority.issueLocalMutationProof(binding);
      }
      console.log('BP_DONE ' + JSON.stringify({ heapMb: Math.round(process.memoryUsage().heapUsed / 1048576) }));
    } finally { authority.close(); }
  }, 1800000);

  it('bisect authoritative reserve and prepare only', async () => {
    const service = fixture();
    const owner = crypto.randomUUID(); const projectId = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
    try {
      for (let index = 0; index < 800; index++) {
        if (index % 100 === 0) console.log('BR_HEAP ' + JSON.stringify({ index,
          heapMb: Math.round(process.memoryUsage().heapUsed / 1048576) }));
        const input = smallEdit(owner, projectId, index);
        const candidateId = input.expectedSnapshot.candidateId;
        const savedAt = `2026-12-07T00:00:00.${String(index % 1000).padStart(3, '0')}Z`;
        const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], index });
        await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
        await authority.commit({ ownerUserId: owner, candidateId });
        await service.prepareLocalMutationJournal(owner, input);
      }
      console.log('BR_DONE ' + JSON.stringify({ heapMb: Math.round(process.memoryUsage().heapUsed / 1048576) }));
    } finally { authority.close(); }
  }, 1800000);

  it('steady-state full path with drained actions 1000', async () => {
    const service = fixture();
    const owner = crypto.randomUUID(); const projectId = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
    const started = performance.now();
    try {
      for (let index = 0; index < 1000; index++) {
        if (index % 200 === 0) {
          const gc = (globalThis as { gc?: () => void }).gc;
          gc?.();
          await new Promise(resolve => setTimeout(resolve, 0));
          console.log('SS_HEAP ' + JSON.stringify({ index, gc: typeof gc === 'function',
            heapMb: Math.round(process.memoryUsage().heapUsed / 1048576) }));
        }
        const input = smallEdit(owner, projectId, index);
        const built = await createQueueBackupLocalMutationIntent(input);
        const candidateId = input.expectedSnapshot.candidateId;
        const marker = createQueueBackupLocalMutationSnapshotMarker(built.intentIdentity, built.payloadBinding);
        const savedAt = `2026-12-07T00:00:00.${String(index % 1000).padStart(3, '0')}Z`;
        const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: marker });
        const reserved = await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
        await authority.commit({ ownerUserId: owner, candidateId });
        const prepared = await service.prepareLocalMutationJournal(owner, input);
        if (prepared.status !== 'prepared') throw new Error('prepare ' + prepared.status);
        const binding = { ownerUserId: owner, candidateId, ordinal: reserved.ordinal,
          intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
        const sealed = await service.activateLocalMutationJournal(owner,
          { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding },
          binding, await authority.issueLocalMutationProof(binding));
        if (sealed.status !== 'activated') throw new Error('seal ' + sealed.status);
        // Production steady state: the queued action is consumed by sync, not retained forever.
        await service.updateQueueStrictly(owner, () => []);
      }
      const record = await readRecord(owner);
      const full = await service.readCompleteLocalMutationJournal(owner);
      console.log('SS_DONE ' + JSON.stringify({
        hotWindow: record?.localMutationJournal?.entries.length ?? 0,
        hotBytes: byteLength(record?.localMutationJournal),
        historyEntries: full?.entries.length ?? 0,
        actions: record?.actions.length ?? 0,
        elapsedMs: Math.round(performance.now() - started),
        heapMb: Math.round(process.memoryUsage().heapUsed / 1048576),
      }));
      expect(full?.entries.length).toBe(1000);
    } finally { authority.close(); }
  }, 1800000);

  it('retained heap after explicit gc', async () => {
    const service = fixture();
    const owner = crypto.randomUUID(); const projectId = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
    const gc = () => new Promise<void>(resolve => { (globalThis as { gc?: () => void }).gc?.(); setTimeout(resolve, 50); });
    try {
      for (let index = 0; index < 1000; index++) {
        const input = smallEdit(owner, projectId, index);
        const built = await createQueueBackupLocalMutationIntent(input);
        const candidateId = input.expectedSnapshot.candidateId;
        const marker = createQueueBackupLocalMutationSnapshotMarker(built.intentIdentity, built.payloadBinding);
        const savedAt = `2026-12-07T00:00:00.${String(index % 1000).padStart(3, '0')}Z`;
        const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: marker });
        const reserved = await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
        await authority.commit({ ownerUserId: owner, candidateId });
        const prepared = await service.prepareLocalMutationJournal(owner, input);
        if (prepared.status !== 'prepared') throw new Error('prepare ' + prepared.status);
        const binding = { ownerUserId: owner, candidateId, ordinal: reserved.ordinal,
          intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
        const sealed = await service.activateLocalMutationJournal(owner,
          { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding },
          binding, await authority.issueLocalMutationProof(binding));
        if (sealed.status !== 'activated') throw new Error('seal ' + sealed.status);
        await service.updateQueueStrictly(owner, () => []);
      }
      console.log('BEFORE_GC ' + Math.round(process.memoryUsage().heapUsed / 1048576) + 'MB gc=' + (typeof (globalThis as { gc?: unknown }).gc));
      await gc(); await gc(); await gc();
      console.log('AFTER_GC ' + Math.round(process.memoryUsage().heapUsed / 1048576) + 'MB');
      const full = await service.readCompleteLocalMutationJournal(owner);
      expect(full?.entries.length).toBe(1000);
    } finally { authority.close(); }
  }, 1800000);

  it('open close only 4000 heap growth', async () => {
    const openDb = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
      const r = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
      r.onupgradeneeded = () => { const db = r.result;
        if (!db.objectStoreNames.contains(QUEUE_BACKUP_STORE_NAME)) db.createObjectStore(QUEUE_BACKUP_STORE_NAME, { keyPath: 'id' }); };
      r.onerror = () => reject(r.error); r.onsuccess = () => resolve(r.result);
    });
    for (let index = 0; index < 4000; index++) {
      const db = await openDb();
      db.close();
      if (index % 500 === 0) console.log('OPEN_HEAP ' + JSON.stringify({ index,
        heapMb: Math.round(process.memoryUsage().heapUsed / 1048576) }));
    }
    console.log('OPEN_DONE ' + Math.round(process.memoryUsage().heapUsed / 1048576) + 'MB');
  }, 1800000);
  const counts = process.env['SCALE_1000'] === '1' ? [100, 500, 1000] : [100, 500];
  it.each(counts)('measures %i small edits without dropping history', async count => {
    const service = fixture();
    const owner = crypto.randomUUID(); const projectId = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
    // Manual counters: vi.spyOn retains every argument and would OOM on the growing record.
    let puts = 0; let writes = 0;
    const originalPut = IDBObjectStore.prototype.put;
    const originalAdd = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      puts += 1; return originalPut.apply(this, args);
    } as IDBObjectStore['put'];
    IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['add']>) {
      writes += 1; return originalAdd.apply(this, args);
    } as IDBObjectStore['add'];
    const started = performance.now();
    const samples: Array<{ at: number; journalBytes: number }> = [];
    let candidatePayloadBytes = 0;
    try {
      for (let index = 0; index < count; index++) {
        const input = smallEdit(owner, projectId, index);
        const built = await createQueueBackupLocalMutationIntent(input);
        const candidateId = input.expectedSnapshot.candidateId;
        const marker = createQueueBackupLocalMutationSnapshotMarker(built.intentIdentity, built.payloadBinding);
        const savedAt = `2026-12-07T00:00:00.${String(index % 1000).padStart(3, '0')}Z`;
        const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: marker });
        candidatePayloadBytes += new TextEncoder().encode(payload).length;
        const reserved = await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
        const committed = await authority.commit({ ownerUserId: owner, candidateId });
        if (committed.status !== 'committed' && committed.status !== 'already-committed') throw new Error(committed.status);
        const prepared = await service.prepareLocalMutationJournal(owner, input);
        if (prepared.status !== 'prepared') throw new Error(`prepare ${prepared.status}`);
        const binding = { ownerUserId: owner, candidateId, ordinal: reserved.ordinal,
          intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
        const sealed = await service.activateLocalMutationJournal(owner,
          { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding },
          binding, await authority.issueLocalMutationProof(binding));
        if (sealed.status !== 'activated') throw new Error(`seal ${sealed.status}`);
        if (index % 100 === 0) {
          console.log('HEAP ' + JSON.stringify({ index,
            heapMb: Math.round(process.memoryUsage().heapUsed / 1048576),
            rssMb: Math.round(process.memoryUsage().rss / 1048576) }));
        }
        if (index === 0 || index === 9 || index === 99 || index === 999) {
          const record = await readRecord(owner);
          samples.push({ at: index + 1, journalBytes: byteLength(record?.localMutationJournal) });
        }
      }
      const record = await readRecord(owner);
      const journalBytes = byteLength(record?.localMutationJournal);
      const entries = record?.localMutationJournal?.entries.length ?? 0;
      const full = await service.readCompleteLocalMutationJournal(owner);
      const historyEntries = full?.entries.length ?? 0;
      const elapsedMs = Math.round(performance.now() - started);
      console.log('SCALE ' + JSON.stringify({ count, entries, journalBytes,
        journalBytesPerEntry: Math.round(journalBytes / Math.max(1, entries)),
        puts, putsPerEdit: (puts / count).toFixed(2), adds: writes,
        candidatePayloadBytes, candidatePayloadPerEdit: Math.round(candidatePayloadBytes / count),
        actionCount: record?.actions.length ?? 0, historyEntries,
        hotWindow: entries, elapsedMs, samples }));
      // Bounded hot row, complete history preserved as rows.
      expect(entries).toBeLessThanOrEqual(64);
      expect(historyEntries).toBe(count);
      expect(record?.actions.length).toBe(count);
      expect(journalBytes).toBeLessThanOrEqual(count * 8192);
      expect(puts / count).toBeLessThanOrEqual(8);
    } finally {
      IDBObjectStore.prototype.put = originalPut;
      IDBObjectStore.prototype.add = originalAdd;
      authority.close();
    }
  }, 1800000);
});
