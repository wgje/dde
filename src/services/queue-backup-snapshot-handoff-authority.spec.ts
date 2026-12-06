import { TestBed } from '@angular/core/testing';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoggerService } from './logger.service';
import { QueueBackupService } from './queue-backup.service';
import type { QueuedAction } from './action-queue.types';

const ownerUserId = 'snapshot-owner';

function handoff(state: 'required' | 'reserved' | 'effects-applied' | 'complete'): QueuedAction {
  const id = crypto.randomUUID();
  const operationId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  return {
    id, operationId, type: 'update', entityType: 'project', entityId: projectId,
    payload: { project: { id: projectId, name: 'Recovery evidence', tasks: [], connections: [] }, sourceUserId: ownerUserId },
    timestamp: 1, retryCount: 0,
    localHandoff: {
      kind: 'resolved-project-conflict', state, ownerUserId, projectId,
      actionId: id, operationId, payloadDigest: 'exact-payload', conflictFingerprint: 'exact-conflict',
    },
  } as unknown as QueuedAction;
}

describe('Queue backup snapshot handoff authority', () => {
  let service: QueueBackupService;
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    TestBed.configureTestingModule({ providers: [
      QueueBackupService,
      { provide: LoggerService, useValue: { category: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } },
    ] });
    service = TestBed.inject(QueueBackupService);
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

  it.each(['required', 'complete'] as const)(
    'a generic stale snapshot cannot remove %s handoff recovery evidence', async state => {
      const action = handoff(state);
      expect(await service.backupQueue([action], ownerUserId)).toBe(true);
      const before = await service.restoreQueueSnapshot(ownerUserId);
      expect(await service.backupQueue([], ownerUserId)).toBe(false);
      expect(await service.restoreQueueSnapshot(ownerUserId)).toEqual(before);
    },
  );

  it('same action and operation IDs do not authorize stripping an incomplete handoff', async () => {
    const action = handoff('required');
    expect(await service.backupQueue([action], ownerUserId)).toBe(true);
    const before = await service.restoreQueueSnapshot(ownerUserId);
    const { localHandoff: _evidence, ...stripped } = action;
    expect(await service.backupQueue([stripped], ownerUserId)).toBe(false);
    expect(await service.restoreQueueSnapshot(ownerUserId)).toEqual(before);
  });

  it('a generic snapshot cannot rewrite an existing handoff payload even with the same action identity', async () => {
    const action = handoff('required');
    expect(await service.backupQueue([action], ownerUserId)).toBe(true);
    const before = await service.restoreQueueSnapshot(ownerUserId);
    const mutated = structuredClone(action) as QueuedAction;
    (mutated.payload as { project: { name: string } }).project.name = 'Stale replacement';
    expect(await service.backupQueue([mutated], ownerUserId)).toBe(false);
    expect(await service.restoreQueueSnapshot(ownerUserId)).toEqual(before);
  });

  it.each([
    ['reserved', 'required'],
    ['effects-applied', 'reserved'],
    ['complete', 'effects-applied'],
  ] as const)('a generic snapshot cannot downgrade %s to %s', async (from, to) => {
    const action = handoff(from);
    if (from !== 'reserved') action.localHandoff!.reservationId = 'reservation';
    expect(await service.backupQueue([action], ownerUserId)).toBe(true);
    const before = await service.restoreQueueSnapshot(ownerUserId);
    const downgraded = structuredClone(action) as QueuedAction;
    downgraded.localHandoff!.state = to;
    expect(await service.backupQueue([downgraded], ownerUserId)).toBe(false);
    expect(await service.restoreQueueSnapshot(ownerUserId)).toEqual(before);
  });

  it('a generic snapshot cannot promote an existing handoff into evidence it never held', async () => {
    const plain = handoff('required');
    const evidence = plain.localHandoff!;
    delete plain.localHandoff;
    expect(await service.backupQueue([plain], ownerUserId)).toBe(true);
    const before = await service.restoreQueueSnapshot(ownerUserId);
    const injected = { ...structuredClone(plain), localHandoff: { ...evidence, state: 'complete' as const } } as QueuedAction;
    expect(await service.backupQueue([injected], ownerUserId)).toBe(false);
    expect(await service.restoreQueueSnapshot(ownerUserId)).toEqual(before);
  });

  it('a generic snapshot cannot amplify duplicate handoff identity evidence', async () => {
    const action = handoff('required');
    expect(await service.backupQueue([action], ownerUserId)).toBe(true);
    const before = await service.restoreQueueSnapshot(ownerUserId);
    expect(await service.backupQueue([structuredClone(action), structuredClone(action)], ownerUserId)).toBe(false);
    expect(await service.restoreQueueSnapshot(ownerUserId)).toEqual(before);
  });

  it('a generic snapshot may still add a new distinct handoff without touching existing evidence', async () => {
    const action = handoff('required');
    const other = handoff('complete');
    expect(await service.backupQueue([action], ownerUserId)).toBe(true);
    expect(await service.backupQueue([action, other], ownerUserId)).toBe(true);
    expect(await service.restoreQueue(ownerUserId)).toEqual([action, other]);
  });

  it('a generic snapshot may remove an unrelated plain action without disturbing handoff evidence', async () => {
    const action = handoff('reserved');
    action.localHandoff!.reservationId = 'reservation';
    const plain = { ...(structuredClone(action) as QueuedAction) };
    delete plain.localHandoff;
    expect(await service.backupQueue([action, plain], ownerUserId)).toBe(true);
    expect(await service.backupQueue([action], ownerUserId)).toBe(true);
    expect(await service.restoreQueue(ownerUserId)).toEqual([action]);
  });

  it('the strict read-modify-write channel can still transition and remove a completed handoff', async () => {
    const action = handoff('complete');
    action.localHandoff!.reservationId = 'reservation';
    expect(await service.backupQueue([action], ownerUserId)).toBe(true);
    const reservationId = action.localHandoff!.reservationId;
    const identity = {
      ownerUserId, projectId: action.localHandoff!.projectId, actionId: action.id,
      operationId: action.operationId, payloadDigest: 'exact-payload',
      conflictFingerprint: 'exact-conflict', reservationId,
    };

    const removed = await service.updateQueueStrictly(ownerUserId, queue =>
      queue.filter(item => item.id !== action.id && item.operationId !== action.operationId));
    expect(removed).toEqual({ status: 'committed', queue: [] });
    expect(await service.restoreQueue(ownerUserId)).toEqual([]);
    expect(identity.reservationId).toBe(reservationId);
  });

  it('a refused generic snapshot preserves the original savedAt and the abort keeps bytes', async () => {
    const action = handoff('complete');
    expect(await service.backupQueue([action], ownerUserId)).toBe(true);
    const before = await service.restoreQueueSnapshot(ownerUserId);
    expect(await service.backupQueue([], ownerUserId)).toBe(false);
    const after = await service.restoreQueueSnapshot(ownerUserId);
    expect(after?.savedAt).toBe(before?.savedAt);
    expect(after?.actions).toEqual(before?.actions);
  });

  it('a generic backup retains exact handoff bytes while accepting an unchanged snapshot', async () => {
    const action = handoff('complete');
    expect(await service.backupQueue([action], ownerUserId)).toBe(true);
    expect(await service.backupQueue([structuredClone(action)], ownerUserId)).toBe(true);
    expect(await service.restoreQueue(ownerUserId)).toEqual([action]);
  });
});
