import { Injector, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { ActionQueueStorageService, LOCAL_QUEUE_CONFIG } from './action-queue-storage.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { QueueBackupService } from './queue-backup.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { AuthService } from './auth.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { NetworkAwarenessService } from './network-awareness.service';
import type { QueuedAction, TaskPayload, DeadLetterItem } from './action-queue.types';
function action(): QueuedAction {
  const id = crypto.randomUUID();
  return { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'task', entityId: id,
    payload: { projectId: crypto.randomUUID(), task: { id, title: 'Keep me', content: 'Original local content', stage: 1, parentId: null,
      order: 0, rank: 1, status: 'active', x: 0, y: 0, displayId: '1', createdDate: '2026-12-06T00:00:00Z' } },
    timestamp: 1, retryCount: 0, syncState: 'syncing', priority: 'normal' };
}
function fixture() {
  const owner = crypto.randomUUID(); const currentOwner = signal(owner); const queue = signal<QueuedAction[]>([]); let generation = 1;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [ActionQueueStorageService, ActionQueueOwnerStorageService, QueueBackupService, ActionQueueSchedulerService,
    { provide: LoggerService, useValue: { category: () => logger } }, { provide: ToastService, useValue: { error: vi.fn(), warning: vi.fn(), info: vi.fn() } },
    { provide: AuthService, useValue: { currentUserId: currentOwner } }, { provide: SentryLazyLoaderService, useValue: { captureMessage: vi.fn() } },
    { provide: NetworkAwarenessService, useValue: { setStoragePressure: vi.fn() } }] });
  const storage = injector.get(ActionQueueStorageService); const backup = injector.get(QueueBackupService);
  storage.init({ pendingActions: queue, queueSize: signal(0), dequeue: vi.fn(), syncSentryContext: vi.fn(), processQueue: vi.fn().mockResolvedValue({}),
    canPersistCurrentOwner: () => true, captureCurrentOwnerStorageFence: () => { const captured = generation; return () => generation === captured; } });
  return { owner, currentOwner, queue, storage, backup, retire: () => { generation++; currentOwner.set(crypto.randomUUID()); queue.set([]); storage.deadLetterQueue.set([]); storage.deadLetterSize.set(0); },
    dispose: () => { storage.reset(); localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`); localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
      if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy(); } };
}
const terminal = 'permission denied';
describe('current-owner terminal failure actual storage and IndexedDB', () => {
  it('projects one card per JSON-equivalent fact on durable append without deleting any raw variant', async () => {
    const h = fixture();
    const original = action();
    const prior = action();
    prior.syncState = 'dead_letter';
    (prior.payload as TaskPayload).task.dueDate = undefined;
    const failed = { action: prior, failedAt: '2026-12-06T00:00:00Z', reason: 'retained' };
    const mirror = JSON.parse(JSON.stringify(failed)) as DeadLetterItem;
    const otherReason = { ...mirror, reason: 'different reason' };
    const otherTime = { ...mirror, failedAt: '2026-12-06T00:00:01Z' };
    const otherPayload = structuredClone(mirror);
    (otherPayload.action.payload as TaskPayload).task.content = 'another local edit';
    const variants = [failed, mirror, otherReason, otherTime, otherPayload];
    try {
      expect(await h.backup.backupDeadLetters(variants, h.owner)).toBe(true);
      await h.backup.backupQueue([original], h.owner);
      h.queue.set([original]);
      expect(await h.storage.moveToDeadLetterDurably(original, terminal)).toBe('dead-letter');
      const evidence = await h.backup.restoreDeadLetters(h.owner);
      expect(evidence?.slice(0, variants.length)).toStrictEqual(variants);
      expect(evidence).toHaveLength(6);
      expect(h.storage.deadLetterQueue()).toHaveLength(5);
      expect(h.storage.deadLetterSize()).toBe(5);
      const key = LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY + '.' + h.owner;
      expect(JSON.parse(localStorage.getItem(key)!)).toHaveLength(5);
      expect(h.storage.deadLetterQueue()).toEqual(expect.arrayContaining([otherTime, otherReason, otherPayload]));
      expect(await h.backup.restoreQueue(h.owner)).toEqual([]);
    } finally { h.dispose(); }
  });

  it('retains pending content on dead-letter abort and completes once after recovery', async () => {
    const h = fixture(); const original = action();
    try {
      await h.backup.backupQueue([original], h.owner); h.queue.set([original]);
      const put = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        const request = put.apply(this, args as Parameters<IDBObjectStore['put']>);
        if ((args[0] as { id?: string }).id === h.backup.getDeadLetterBackupRecordId(h.owner)) this.transaction.abort();
        return request;
      });
      try { expect(await h.storage.handleRetryDurably(original, terminal)).toBe('persistence-failed'); } finally { spy.mockRestore(); }
      expect(await h.backup.restoreQueue(h.owner)).toEqual([{ ...original, localCommittedAt: 1, syncState: 'pending_sync' }]); expect(h.storage.deadLetterSize()).toBe(0);
      expect(h.storage.queueFrozen()).toBe(true);
      h.storage.reset(); await h.storage.loadQueueFromStorage();
      expect(h.queue()[0].payload).toEqual(original.payload);
      expect(await h.storage.handleRetryDurably(original, terminal)).toBe('dead-letter');
      expect(await h.backup.restoreQueue(h.owner)).toEqual([]);
      const saved = await h.backup.restoreDeadLetters(h.owner); expect(saved).toHaveLength(1);
      expect(saved![0].action.payload).toEqual(original.payload); expect(saved![0].action.id).toBe(original.id);
      const exported = JSON.parse(JSON.stringify({ recovery: saved, cursor: 'unchanged' }));
      expect(exported.recovery[0].action.operationId).toBe(original.operationId); expect(exported.cursor).toBe('unchanged');
    } finally { h.dispose(); }
  });
  it('resumes after pending deletion abort without duplicating committed recovery evidence', async () => {
    const h = fixture(); const original = action();
    try {
      await h.backup.backupQueue([original], h.owner); h.queue.set([original]);
      const put = IDBObjectStore.prototype.put; let aborted = false;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        const request = put.apply(this, args as Parameters<IDBObjectStore['put']>);
        const record = args[0] as { id?: string; actions?: unknown[] };
        if (record.id === h.backup.getQueueBackupRecordId(h.owner) && record.actions?.length === 0 && !aborted) {
          aborted = true; this.transaction.abort();
        }
        return request;
      });
      try { expect(await h.storage.handleRetryDurably(original, terminal)).toBe('persistence-failed'); } finally { spy.mockRestore(); }
      expect(aborted).toBe(true);
      const pending = await h.backup.restoreQueue(h.owner); const recovery = await h.backup.restoreDeadLetters(h.owner);
      expect(pending).toHaveLength(1); expect(pending![0].payload).toEqual(original.payload); expect(recovery).toHaveLength(1);
      h.storage.reset(); await h.storage.loadQueueFromStorage();
      expect(await h.storage.handleRetryDurably(pending![0], terminal)).toBe('dead-letter');
      expect(await h.backup.restoreQueue(h.owner)).toEqual([]); expect(await h.backup.restoreDeadLetters(h.owner)).toEqual(recovery);
      expect(h.storage.deadLetterQueue()).toEqual(recovery);
    } finally { h.dispose(); }
  });
  it('durably quarantines a missing-processor action without consuming retry budget or changing its reason', async () => {
    const h = fixture(); const original = action(); const reason = '无处理器且等待超时 (6分钟)';
    try {
      await h.backup.backupQueue([original], h.owner); h.queue.set([original]);
      expect(await h.storage.moveToDeadLetterDurably(original, reason)).toBe('dead-letter');
      expect(await h.backup.restoreQueue(h.owner)).toEqual([]);
      const recovery = await h.backup.restoreDeadLetters(h.owner);
      expect(recovery).toHaveLength(1); expect(recovery![0].reason).toBe(reason);
      expect(recovery![0].action.retryCount).toBe(original.retryCount);
      expect(recovery![0].action.payload).toEqual(original.payload);
      expect(recovery![0].action.operationId).toBe(original.operationId);
    } finally { h.dispose(); }
  });
  it('authorizes a completed handoff durably before missing-processor quarantine', async () => {
    const h = fixture(); const original = action();
    original.localHandoff = { kind: 'resolved-project-conflict', state: 'complete', ownerUserId: h.owner,
      projectId: (original.payload as TaskPayload).projectId, actionId: original.id, operationId: original.operationId,
      payloadDigest: 'completed', conflictFingerprint: 'completed' };
    try {
      await h.backup.backupQueue([original], h.owner); h.queue.set([original]);
      expect(await h.storage.moveToDeadLetterDurably(original, '无处理器且等待超时')).toBe('dead-letter');
      expect(await h.backup.restoreQueue(h.owner)).toEqual([]);
      const recovery = await h.backup.restoreDeadLetters(h.owner);
      expect(recovery).toHaveLength(1); expect(recovery![0].action.localHandoff?.removalAuthorization?.kind).toBe('dead-letter');
      expect(recovery![0].action.payload).toEqual(original.payload);
    } finally { h.dispose(); }
  });
  it('keeps the pending recovery anchor if a borrowed writer lease expires during durable quarantine', async () => {
    const h = fixture(); const original = action(); const lease = new AbortController();
    try {
      await h.backup.backupQueue([original], h.owner); h.queue.set([original]);
      const append = h.backup.appendDeadLettersStrictly.bind(h.backup);
      const spy = vi.spyOn(h.backup, 'appendDeadLettersStrictly').mockImplementationOnce(async (...args) => { const result = await append(...args); lease.abort(); return result; });
      try { expect(await h.storage.moveToDeadLetterDurably(original, '无处理器', () => !lease.signal.aborted)).toBe('missing'); }
      finally { spy.mockRestore(); }
      expect((await h.backup.restoreQueue(h.owner))![0].payload).toEqual(original.payload);
      expect(await h.backup.restoreDeadLetters(h.owner)).toHaveLength(1);
    } finally { h.dispose(); }
  });
  it('keeps a protected incomplete handoff pending when missing-processor quarantine is attempted', async () => {
    const h = fixture(); const original = action();
    original.localHandoff = { kind: 'resolved-project-conflict', state: 'required', ownerUserId: h.owner,
      projectId: (original.payload as TaskPayload).projectId, actionId: original.id, operationId: original.operationId,
      payloadDigest: 'preserve', conflictFingerprint: 'preserve' };
    try {
      await h.backup.backupQueue([original], h.owner); h.queue.set([original]);
      expect(await h.storage.moveToDeadLetterDurably(original, '无处理器')).toBe('persistence-failed');
      const pending = await h.backup.restoreQueue(h.owner);
      expect(pending).toHaveLength(1); expect(pending![0].localHandoff).toEqual(original.localHandoff);
      expect(pending![0].payload).toEqual(original.payload); expect(await h.backup.restoreDeadLetters(h.owner)).toBeNull();
    } finally { h.dispose(); }
  });
  it('preserves newer durable task content when staging races another tab update', async () => {
    const h = fixture(); const original = action(); const payload = original.payload as TaskPayload;
    const newer = { ...original, payload: { ...payload, task: { ...payload.task, content: 'Newer local intent' } } };
    try {
      await h.backup.backupQueue([original], h.owner); h.queue.set([original]);
      const append = h.backup.appendDeadLettersStrictly.bind(h.backup);
      const spy = vi.spyOn(h.backup, 'appendDeadLettersStrictly').mockImplementationOnce(async (...args) => {
        const committed = await append(...args); await h.backup.backupQueue([newer], h.owner); return committed;
      });
      try { expect(await h.storage.handleRetryDurably(original, terminal)).toBe('persistence-failed'); } finally { spy.mockRestore(); }
      expect(await h.backup.restoreQueue(h.owner)).toEqual([newer]);
      expect((await h.backup.restoreDeadLetters(h.owner))![0].action.payload).toEqual(original.payload);
    } finally { h.dispose(); }
  });
  it('does not evict recovery evidence when the durable dead-letter store is full', async () => {
    const h = fixture(); const original = action(); const full: DeadLetterItem[] = Array.from({ length: LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE }, () => ({ action: action(), reason: 'retain', failedAt: '2026-12-06T00:00:00Z' }));
    try {
      await h.backup.backupQueue([original], h.owner); await h.backup.appendDeadLettersStrictly(full, h.owner); h.queue.set([original]);
      expect(await h.storage.handleRetryDurably(original, terminal)).toBe('persistence-failed');
      expect(await h.backup.restoreQueue(h.owner)).toEqual([{ ...original, localCommittedAt: 1, syncState: 'pending_sync' }]); expect(await h.backup.restoreDeadLetters(h.owner)).toEqual(full);
    } finally { h.dispose(); }
  });
  it('keeps committed old-owner recovery isolated when the session retires during staging', async () => {
    const h = fixture(); const original = action();
    try {
      await h.backup.backupQueue([original], h.owner); h.queue.set([original]);
      const append = h.backup.appendDeadLettersStrictly.bind(h.backup);
      const spy = vi.spyOn(h.backup, 'appendDeadLettersStrictly').mockImplementationOnce(async (...args) => { const committed = await append(...args); h.retire(); return committed; });
      try { expect(await h.storage.handleRetryDurably(original, terminal)).toBe('missing'); } finally { spy.mockRestore(); }
      expect(h.queue()).toEqual([]); expect(h.storage.deadLetterQueue()).toEqual([]); expect(h.storage.queueFrozen()).toBe(false);
      expect(await h.backup.restoreQueue(h.owner)).toEqual([{ ...original, localCommittedAt: 1, syncState: 'pending_sync' }]); expect(await h.backup.restoreDeadLetters(h.owner)).toHaveLength(1);
    } finally { h.dispose(); }
  });
});
