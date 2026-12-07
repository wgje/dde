import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { QueueBackupService } from './queue-backup.service';
import { LoggerService } from './logger.service';
import { settleFailedOwnerAction, type FailedOwnerActionSettlementDeps } from './action-queue-owner-storage-queue-persistence';
import type { ActionQueueOwnerStorageRuntime } from './action-queue-owner-storage.types';
import type { QueuedAction, TaskPayload, DeadLetterItem } from './action-queue.types';

function action(): QueuedAction {
  const taskId = crypto.randomUUID();
  return { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'task',
    entityId: taskId, payload: { projectId: crypto.randomUUID(), task: { id: taskId, content: 'original' } } as TaskPayload,
    timestamp: 1, retryCount: 0, syncState: 'syncing', priority: 'normal' };
}
function changed(value: QueuedAction): QueuedAction {
  const payload = value.payload as TaskPayload;
  return { ...value, payload: { ...payload, task: { ...payload.task, content: 'newer local content' } } };
}
function harness(initial: QueuedAction[], latest: QueuedAction[]) {
  let queue = latest;
  const writes: QueuedAction[][] = [];
  const buildDeadLetterQueue = vi.fn(async (_id: string, item: DeadLetterItem) => [item]);
  const saveDeadLetterQueue = vi.fn(() => true);
  const deps: FailedOwnerActionSettlementDeps = {
    logger: { debug: vi.fn() } as unknown as FailedOwnerActionSettlementDeps['logger'],
    loadQueue: async () => structuredClone(initial),
    persistQueueMutation: async update => { const next = update(queue); writes.push(structuredClone(next)); queue = next; return next; },
    buildDeadLetterQueue, saveDeadLetterQueue,
  };
  return { deps, writes, buildDeadLetterQueue, saveDeadLetterQueue, queue: () => queue, setQueue: (next: QueuedAction[]) => { queue = next; } };
}
const runtime = {} as ActionQueueOwnerStorageRuntime;
const terminal = { message: 'operation identity mismatch', details: { reason: 'operation_id_payload_mismatch' } };

describe('owner failed-action settlement exact identity across awaits', () => {
  it.each(['retry', 'dead-letter'] as const)('rejects a stale observed action before %s without staging a replacement', async mode => {
    const original = action(); const newer = changed(original); const h = harness([newer], [newer]);
    await expect(settleFailedOwnerAction('owner-a', original, mode === 'retry' ? 'Network timeout' : terminal, runtime, h.deps)).rejects.toThrow();
    expect(h.queue()).toEqual([newer]); expect(h.writes).toEqual([]);
    expect(h.buildDeadLetterQueue).not.toHaveBeenCalled(); expect(h.saveDeadLetterQueue).not.toHaveBeenCalled();
  });
  it.each(['payload', 'duplicate'] as const)('does not apply a retry to %s drift inside the durable mutation', async drift => {
    const original = action(); const newer = changed(original);
    const latest = drift === 'duplicate' ? [original, newer] : [newer]; const h = harness([original], latest);
    await expect(settleFailedOwnerAction('owner-a', original, 'Network timeout', runtime, h.deps)).rejects.toThrow();
    expect(h.queue()).toEqual(latest); expect(h.writes).toEqual([]);
  });
  it.each(['payload', 'duplicate'] as const)('preserves newer %s after asynchronous dead-letter staging', async drift => {
    const original = action(); const newer = changed(original); const h = harness([original], [original]);
    const latest = drift === 'duplicate' ? [original, newer] : [newer];
    h.buildDeadLetterQueue.mockImplementationOnce(async (_id, item) => { h.setQueue(latest); return [item]; });
    await expect(settleFailedOwnerAction('owner-a', original, terminal, runtime, h.deps)).rejects.toThrow();
    expect(h.queue()).toEqual(latest); expect(h.writes).toEqual([]);
    expect(h.saveDeadLetterQueue).toHaveBeenCalledOnce();
  });
  it('does not retry an action whose local conflict handoff changed while the owner queue was loading', async () => {
    const original = action();
    const newer: QueuedAction = { ...original, localHandoff: {
      kind: 'resolved-project-conflict', state: 'required', ownerUserId: 'owner-a',
      projectId: (original.payload as TaskPayload).projectId, actionId: original.id,
      operationId: original.operationId, payloadDigest: 'new-payload-digest', conflictFingerprint: 'new-conflict',
    } };
    const h = harness([original], [newer]);
    await expect(settleFailedOwnerAction('owner-a', original, 'Network timeout', runtime, h.deps)).rejects.toThrow();
    expect(h.queue()).toEqual([newer]); expect(h.writes).toEqual([]);
  });
  it('settles the exact original without removing unrelated work', async () => {
    const original = action(); const unrelated = action(); const h = harness([original], [original, unrelated]);
    await expect(settleFailedOwnerAction('owner-a', original, terminal, runtime, h.deps)).resolves.toBe('dead-letter');
    expect(h.queue()).toEqual([unrelated]); expect(h.saveDeadLetterQueue).toHaveBeenCalledOnce();
  });
});


describe('owner settlement real IndexedDB race', () => {
  it('retains newer owner bytes, foreign evidence and the original dead-letter record when staging races a payload update', async () => {
    const owner = crypto.randomUUID(); const foreignOwner = crypto.randomUUID();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const injector = Injector.create({ name: 'owner-settlement-exact-spec', providers: [QueueBackupService, { provide: LoggerService, useValue: { category: () => logger } }] });
    const backup = runInInjectionContext(injector, () => injector.get(QueueBackupService));
    const original = action(); const newer = changed(original); const foreign = action();
    let recovery: DeadLetterItem[] = [];
    try {
      expect(await backup.backupQueue([original], owner)).toBe(true);
      expect(await backup.backupQueue([foreign], foreignOwner)).toBe(true);
      const deps: FailedOwnerActionSettlementDeps = {
        logger: logger as unknown as FailedOwnerActionSettlementDeps['logger'],
        loadQueue: async () => (await backup.restoreQueue(owner))!,
        persistQueueMutation: async update => {
          const result = await backup.updateQueueStrictly(owner, update);
          return result.status === 'committed' || result.status === 'no-write' ? result.queue : null;
        },
        buildDeadLetterQueue: async (_id, item) => {
          expect(await backup.backupQueue([newer], owner)).toBe(true);
          return [item];
        },
        saveDeadLetterQueue: items => { recovery = structuredClone(items); return true; },
      };
      await expect(settleFailedOwnerAction(owner, original, terminal, runtime, deps)).rejects.toThrow();
      // A null strict update fails closed: the in-flight old intent may be archived, but cannot delete newer bytes.
      expect(await backup.restoreQueue(owner)).toEqual([newer]);
      expect(await backup.restoreQueue(foreignOwner)).toEqual([foreign]);
      expect(recovery[0].action.payload).toEqual(original.payload);
      const exported = JSON.parse(JSON.stringify({ pending: await backup.restoreQueue(owner), recovery, cursor: 'cursor-before-race' }));
      expect(exported.pending[0].id).toBe(original.id);
      expect(exported.pending[0].operationId).toBe(original.operationId);
      expect(exported.recovery[0].action.payload).toEqual(original.payload);
      expect(exported.cursor).toBe('cursor-before-race');
    } finally {
      await backup.clearQueueForFullWipe(owner);
      await backup.clearQueueForFullWipe(foreignOwner);
      if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
    }
  });
});
