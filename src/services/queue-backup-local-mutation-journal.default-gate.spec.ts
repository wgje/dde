import { IDBFactory } from 'fake-indexeddb';
import { Injector, runInInjectionContext } from '@angular/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LoggerService } from './logger.service';
import { QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME, QueueBackupService, type QueueBackupRecord } from './queue-backup.service';
import type { QueuedAction } from './action-queue.types';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import {
  createQueueBackupLocalMutationIntent, createQueueBackupLocalMutationSnapshotMarker,
  type QueueBackupLocalMutationIntentInput,
} from './queue-backup-local-mutation-journal';

function service(): QueueBackupService {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [QueueBackupService,
    { provide: LoggerService, useValue: { category: () => logger } }] });
  return runInInjectionContext(injector, () => injector.get(QueueBackupService));
}

function edit(owner: string, projectId: string, index: number): QueueBackupLocalMutationIntentInput {
  const actionId = crypto.randomUUID();
  const operationId = crypto.randomUUID();
  const action = {
    id: actionId, operationId, type: 'update', entityType: 'project', entityId: projectId,
    payload: { project: { id: projectId, name: `edit-${index}`, tasks: [], connections: [] }, sourceUserId: owner },
    timestamp: index, retryCount: 0,
  } as unknown as QueuedAction;
  return {
    operationIds: [operationId], ownerUserId: owner, projectIds: [projectId], actionIds: [actionId], actions: [action],
    touchedEntities: [{ entityType: 'task', entityId: crypto.randomUUID(), before: { title: 'a' }, after: { title: `a${index}` }, structuralReceiptBindings: [] }],
    structuralReceiptBindings: [], baseline: `rev-${index}`, timestamp: index,
    expectedSnapshot: { candidateId: crypto.randomUUID() },
  };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readRecord(owner: string): Promise<QueueBackupRecord | undefined> {
  const db = await openDb();
  try { return await new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
    const request = tx.objectStore(QUEUE_BACKUP_STORE_NAME).get(`queue-backup:${owner}`);
    request.onsuccess = () => resolve(request.result as QueueBackupRecord | undefined);
    request.onerror = () => reject(request.error);
  }); } finally { db.close(); }
}

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

interface GateResult { count: number; putsPerEdit: number; cumulativePutsPerEdit: number; adds: number; headerBytes: number; hotWindow: number; history: number; actions: number }
interface SegmentDelta { puts: number; adds: number; edits: number }

let queue: QueueBackupService;
let factory: IDBFactory;
let originalPut: IDBObjectStore['put'];
let originalAdd: IDBObjectStore['add'];
let puts = 0;
let adds = 0;
let baseline: GateResult | null = null;
let largeStartPuts: number | null = null;
let baselineStartPuts: number | null = null;
let baselineOwner: string;
let baselineProjectId: string;
let baselineAuthority: SnapshotDurableAuthority;
let largeOwner: string;
let largeProjectId: string;
let largeAuthority: SnapshotDurableAuthority;

async function runEdits(
  owner: string,
  projectId: string,
  authority: SnapshotDurableAuthority,
  firstIndex: number,
  count: number,
): Promise<SegmentDelta> {
  const beforePuts = puts;
  const beforeAdds = adds;
  for (let offset = 0; offset < count; offset += 1) {
    const index = firstIndex + offset;
    const input = edit(owner, projectId, index);
    const built = await createQueueBackupLocalMutationIntent(input);
    const candidateId = input.expectedSnapshot.candidateId;
    const marker = createQueueBackupLocalMutationSnapshotMarker(built.intentIdentity, built.payloadBinding);
    const savedAt = `2026-12-07T00:00:00.${String(index % 1000).padStart(3, '0')}Z`;
    const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: marker });
    const reserved = await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
    const committed = await authority.commit({ ownerUserId: owner, candidateId });
    if (committed.status !== 'committed') throw new Error(committed.status);
    const prepared = await queue.prepareLocalMutationJournal(owner, input);
    if (prepared.status !== 'prepared') throw new Error(prepared.status);
    const binding = { ownerUserId: owner, candidateId, ordinal: reserved.ordinal,
      intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
    const activated = await queue.activateLocalMutationJournal(owner,
      { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding },
      binding, await authority.issueLocalMutationProof(binding));
    if (activated.status !== 'activated') throw new Error(activated.status);
    const drained = await queue.updateQueueStrictly(owner, () => []);
    if (drained.status !== 'committed' && drained.status !== 'no-write') throw new Error(drained.status);
  }
  return { puts: puts - beforePuts, adds: adds - beforeAdds, edits: count };
}

async function gateResult(owner: string, count: number, delta: SegmentDelta, cumulativePuts: number): Promise<GateResult> {
  const record = await readRecord(owner);
  const complete = await queue.readCompleteLocalMutationJournal(owner);
  return {
    count, putsPerEdit: delta.puts / delta.edits, cumulativePutsPerEdit: cumulativePuts / count, adds: delta.adds,
    headerBytes: byteLength(record?.localMutationJournal),
    hotWindow: record?.localMutationJournal?.entries.length ?? 0,
    history: complete?.entries.length ?? 0,
    actions: record?.actions.length ?? 0,
  };
}

describe.sequential('QueueBackup local mutation journal default bounded gate', () => {
  beforeAll(() => {
    factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    queue = service();
    originalPut = IDBObjectStore.prototype.put;
    originalAdd = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      puts += 1;
      return originalPut.apply(this, args);
    } as IDBObjectStore['put'];
    IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['add']>) {
      adds += 1;
      return originalAdd.apply(this, args);
    } as IDBObjectStore['add'];
    baselineOwner = crypto.randomUUID();
    baselineProjectId = crypto.randomUUID();
    baselineAuthority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: baselineOwner });
    largeOwner = crypto.randomUUID();
    largeProjectId = crypto.randomUUID();
    largeAuthority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: largeOwner });
  });

  afterAll(() => {
    baselineAuthority.close();
    largeAuthority.close();
    IDBObjectStore.prototype.put = originalPut;
    IDBObjectStore.prototype.add = originalAdd;
    vi.unstubAllGlobals();
  });

  // These are deterministic write-amplification gates, not wall-clock benchmarks.
  // Keep real storage/history across small tests without relaxing the 2s timeout.
  for (let batch = 1; batch <= 4; batch += 1) {
    it(`establishes the default 100-edit drained baseline: batch ${batch}/4`, async () => {
      if (baselineStartPuts === null) baselineStartPuts = puts;
      const delta = await runEdits(baselineOwner, baselineProjectId, baselineAuthority, (batch - 1) * 25, 25);
      const result = await gateResult(baselineOwner, batch * 25, delta, puts - baselineStartPuts);
      expect(result.history).toBe(batch * 25);
      expect(result.hotWindow).toBe(Math.min(batch * 25, 64));
      expect(result.actions).toBe(0);
      expect(result.adds).toBe(0);
      expect(result.putsPerEdit).toBeLessThanOrEqual(20);
      expect(result.cumulativePutsPerEdit).toBeLessThanOrEqual(20);
      if (batch === 4) baseline = { ...result, putsPerEdit: result.cumulativePutsPerEdit };
    });
  }

  it('normalizes batch write cost by batch edits, not accumulated history', async () => {
    const result = await gateResult(largeOwner, 500, { puts: 1000, adds: 0, edits: 25 }, 10000);
    expect(result.putsPerEdit).toBe(40);
    expect(result.cumulativePutsPerEdit).toBe(20);
  });

  for (let segment = 1; segment <= 20; segment += 1) {
    it(`keeps the 500-edit drained path flat: batch ${segment}/20`, async () => {
      expect(baseline).not.toBeNull();
      if (largeStartPuts === null) largeStartPuts = puts;
      const delta = await runEdits(largeOwner, largeProjectId, largeAuthority, (segment - 1) * 25, 25);
      const result = await gateResult(largeOwner, segment * 25, delta, puts - largeStartPuts);
      expect(result.history).toBe(segment * 25);
      expect(result.hotWindow).toBe(Math.min(segment * 25, 64));
      expect(result.actions).toBe(0);
      expect(result.adds).toBe(0);
      expect(result.putsPerEdit).toBeLessThanOrEqual(baseline!.putsPerEdit + 0.25);
      expect(result.cumulativePutsPerEdit).toBeLessThanOrEqual(baseline!.putsPerEdit + 0.25);
      if (segment === 20) {
        expect(result.headerBytes).toBeLessThanOrEqual(baseline!.headerBytes * 1.25);
        expect(result.putsPerEdit).toBeLessThanOrEqual(20);
        console.log('DEFAULT_GATE ' + JSON.stringify({ baseline, large: result }));
      }
    });
  }
});
