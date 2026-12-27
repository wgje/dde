import { Injector } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../models';
import { ActionQueueHeldActionController } from './action-queue-held-action.controller';
import type { EnqueueParams, QueuedAction } from './action-queue.types';
import { AuthService } from './auth.service';
import { ConflictStorageService, createProjectConflictRecordFingerprint } from './conflict-storage.service';
import { LoggerService } from './logger.service';
import { createProjectConflictHandoffSettlement, createProjectConflictHandoffPayloadDigest,
  createProjectConflictHandoffReservationId } from './project-operation-conflict-retry-settlement.controller';
import type { QueueBackupStrictUpdateResult } from './queue-backup.service';

const owner = 'synthetic-convergence-owner';
const old = '2026-12-01T00:00:00.000Z';
const fresh = '2026-12-04T01:40:49.781Z';
function project(): Project {
  return { id: 'synthetic-project', name: 'synthetic', description: '', createdDate: old,
    updatedAt: old, version: 1, tasks: [{ id: 'synthetic-task', title: 'same', content: 'same',
      updatedAt: old, stage: 0, parentId: null, order: 0, rank: 1, x: 0, y: 0,
      status: 'active', createdDate: old, displayId: '1' }], connections: [] };
}

describe('converged conflict backup settlement (real IDB)', () => {
  let db: IDBDatabase;
  let storage: ConflictStorageService;
  let injector: Injector;
  beforeEach(async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    injector = Injector.create({ providers: [ConflictStorageService,
      { provide: AuthService, useValue: { currentUserId: () => owner } },
      { provide: LoggerService, useValue: { category: () => logger } },
    ] });
    storage = injector.get(ConflictStorageService);
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('synthetic-convergence-backup', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('queue');
      open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
    });
  });
  afterEach(async () => { db?.close(); await storage?.closeStorageConnections(); vi.unstubAllGlobals(); });

  it.each([false, true])('keeps exact decision exportable until snapshot commit (failure=%s)', async failSnapshot => {
    let queue: QueuedAction[] = [];
    const readQueue = (): Promise<QueuedAction[]> => new Promise((resolve, reject) => {
      const request = db.transaction('queue').objectStore('queue').get(owner);
      request.onsuccess = () => resolve(request.result ?? []); request.onerror = () => reject(request.error);
    });
    const persistQueue = async (_owner: string, update: (items: QueuedAction[]) => QueuedAction[]): Promise<QueueBackupStrictUpdateResult> => {
      let next: QueuedAction[];
      const current = await readQueue();
      try { next = update(current); } catch { return { status: 'no-write', queue: current }; }
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('queue', 'readwrite'); tx.objectStore('queue').put(next, owner);
        tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
      });
      return { status: 'committed', queue: await readQueue() } as QueueBackupStrictUpdateResult;
    };
    const build = (items: QueuedAction[], _action: EnqueueParams, next: QueuedAction) => ({
      nextQueue: [...items, next], resolvedActionId: next.id, wasEnqueued: true, wasMergeShrunk: false,
    });
    const held = new ActionQueueHeldActionController({
      createQueuedAction: action => ({ ...action, id: 'synthetic-action', operationId: action.operationId!,
        timestamp: 1, retryCount: 0, syncState: 'pending_sync' }),
      getCurrentOwnerUserId: () => owner, persistQueueMutationStrictlyForOwner: persistQueue,
      buildCurrentOwnerEnqueueMutation: build, buildForeignOwnerEnqueueMutation: build,
      applyPersistedCurrentOwnerQueue: items => { queue = items; },
    });
    const original = project(); const confirmed = structuredClone(original);
    confirmed.updatedAt = fresh; confirmed.tasks[0].updatedAt = fresh;
    const conflictRecord = { projectId: original.id, ownerUserId: owner, localProject: original,
      remoteProject: original, conflictedAt: old, localVersion: 1, reason: 'version_mismatch' as const };
    expect(await storage.saveConflict(conflictRecord)).toBe(true);
    const payload = { project: original, sourceUserId: owner, conflictHandoff: { conflictRecord } };
    const fingerprint = createProjectConflictRecordFingerprint(conflictRecord);
    const payloadDigest = createProjectConflictHandoffPayloadDigest(payload);
    const receipt = await held.enqueueHeldDurablyForOwner(owner, { type: 'update', entityType: 'project',
      entityId: original.id, operationId: crypto.randomUUID(), payload },
      { projectId: original.id, payloadDigest, conflictFingerprint: fingerprint });
    expect(receipt).not.toBeNull();
    const exported = JSON.stringify((await readQueue())[0].payload);
    const identity = { ownerUserId: owner, projectId: original.id, ...receipt!, payloadDigest,
      conflictFingerprint: fingerprint, reservationId: createProjectConflictHandoffReservationId(receipt!.operationId, payloadDigest, fingerprint) };
    expect(await storage.persistProjectConflictLocalHandoffRequirement({ ...identity, conflictRecord })).toEqual({ status: 'committed' });
    expect(await storage.reserveProjectConflictLocalHandoff({ ...identity, reservedAt: fresh }))
      .toEqual({ status: 'committed', reservationId: identity.reservationId });
    expect((await held.transitionLocalHandoffStrictlyForOwner({ ...identity, expectedState: 'required',
      nextState: 'reserved', transitionedAt: fresh })).status).toBe('committed');
    expect((await held.activateLocalHandoffStrictlyForOwner(identity)).status).toBe('committed');
    const persist = vi.fn(async () => { if (failSnapshot) throw new Error('synthetic snapshot failure'); });
    const publish = vi.fn();
    const settlement = createProjectConflictHandoffSettlement({
      isFenceCurrent: () => true, getCurrentProjects: () => [original],
      getPendingProjectActions: () => queue, persistProjects: persist, publishProjects: publish,
      reserveConflictLocalHandoff: input => storage.reserveProjectConflictLocalHandoff(input),
      transitionActionLocalHandoff: input => held.transitionLocalHandoffStrictlyForOwner(input),
      verifyConflictReservation: input => storage.verifyProjectConflictLocalHandoffReservation(input),
      advanceConflictLocalHandoff: input => storage.advanceProjectConflictLocalHandoff(input),
      clearCompletedConflict: input => storage.deleteCompletedProjectConflictLocalHandoff(input),
      removeCompletedAction: input => held.removeCompletedLocalHandoffStrictlyForOwner(input), now: () => fresh,
    });
    const result = await settlement({ ...identity, sessionGeneration: 1, authFence: 'fence',
      resolvedProject: confirmed, conflictRecord });
    expect(result).toBe(failSnapshot ? 'retry' : 'complete');
    expect(persist).toHaveBeenCalledWith([confirmed], owner);
    expect(JSON.parse(exported).project).toEqual(original);
    if (failSnapshot) {
      expect(await readQueue()).toHaveLength(1);
      expect(JSON.stringify((await readQueue())[0].payload)).toBe(exported);
      expect(await storage.getConflict(original.id)).not.toBeNull(); expect(publish).not.toHaveBeenCalled();
    } else {
      expect(await readQueue()).toEqual([]); expect(publish).toHaveBeenCalledWith([confirmed], owner, undefined);
      expect(await storage.getConflict(original.id)).toBeNull();
      const archive = await storage.getConflict(original.id, { includeResolved: true });
      expect(archive?.retiredLocalHandoffs).toHaveLength(1);
      expect(archive?.localProject).toEqual(original);
      expect(exported).toContain('same');
      expect(archive?.retiredLocalHandoffs?.[0].payloadDigest).toBe(payloadDigest);
      expect(archive?.retiredLocalHandoffs?.[0].payloadDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    }
  });
});
