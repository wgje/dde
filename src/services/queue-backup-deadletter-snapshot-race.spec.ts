import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueueBackupService, QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';
import { LoggerService } from './logger.service';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import type { DeadLetterItem, TaskPayload } from './action-queue.types';

function failure(owner: string, overrides: { taskId?: string; actionId?: string; operationId?: string } = {}): DeadLetterItem {
  const id = overrides.taskId ?? crypto.randomUUID();
  return { action: {
    id: overrides.actionId ?? crypto.randomUUID(), operationId: overrides.operationId ?? crypto.randomUUID(),
    type: 'update', entityType: 'task', entityId: id,
    payload: { sourceUserId: owner, projectId: crypto.randomUUID(), task: {
      id, title: 'Original recovery', content: 'Preserve concurrent evidence', stage: 1,
      parentId: null, order: 0, rank: 1, status: 'active', x: 0, y: 0,
      displayId: '1', createdDate: '2026-12-06T00:00:00Z',
    } }, timestamp: 1, retryCount: 0, syncState: 'dead_letter',
  }, failedAt: '2026-12-06T00:00:00Z', reason: 'synthetic archive failure' };
}

function fixture() {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [QueueBackupService,
    { provide: LoggerService, useValue: { category: () => logger } }] });
  const service = runInInjectionContext(injector, () => injector.get(QueueBackupService));
  const destroy = () => {
    if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
  };
  return { service, destroy };
}

function reopen(): QueueBackupService {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [QueueBackupService,
    { provide: LoggerService, useValue: { category: () => logger } }] });
  try {
    return runInInjectionContext(injector, () => injector.get(QueueBackupService));
  } finally {
    if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
  }
}

describe('Generic deadletter snapshot vs concurrent atomic append', () => {
  beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
  afterEach(() => vi.unstubAllGlobals());

  it('does not let an older snapshot erase recovery appended by a different writer', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const original = failure(owner);
    const concurrent = failure(owner);
    try {
      expect(await service.backupDeadLetters([original], owner)).toBe(true);
      const stale = await service.restoreDeadLetters(owner);
      expect(stale).toEqual([original]);
      expect(await service.appendDeadLettersStrictly([concurrent], owner)).toEqual([original, concurrent]);
      expect(await service.backupDeadLetters(stale!, owner)).toBe(true);
      expect(await reopen().restoreDeadLetters(owner)).toEqual([original, concurrent]);
    } finally { destroy(); }
  });

  it('retains concurrent archives that arrive while an authorized removal is in flight', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const gone = failure(owner);
    const concurrent = failure(owner);
    try {
      expect(await service.backupDeadLetters([gone], owner)).toBe(true);
      expect(await service.appendDeadLettersStrictly([concurrent], owner)).toEqual([gone, concurrent]);
      expect(await service.removeDeadLettersExactly([gone], owner)).toEqual([concurrent]);
      expect(await reopen().restoreDeadLetters(owner)).toEqual([concurrent]);
    } finally { destroy(); }
  });

  it('does not remove a replacement that reuses the same action id but has different evidence', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const actionId = crypto.randomUUID();
    const observed = failure(owner, { actionId });
    const replacement = failure(owner, { actionId });
    try {
      expect(await service.backupDeadLetters([observed], owner)).toBe(true);
      expect(await service.removeDeadLettersExactly([observed], owner)).toEqual([]);
      expect(await service.appendDeadLettersStrictly([replacement], owner)).toEqual([replacement]);
      await service.backupDeadLetters([observed], owner);
      expect(await reopen().restoreDeadLetters(owner)).toEqual([replacement]);
    } finally { destroy(); }
  });

  it('keeps the removal tombstone effective for stale snapshots after a fresh append', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const dismissed = failure(owner);
    const next = failure(owner);
    try {
      expect(await service.backupDeadLetters([dismissed], owner)).toBe(true);
      expect(await service.removeDeadLettersExactly([dismissed], owner)).toEqual([]);
      expect(await service.appendDeadLettersStrictly([next], owner)).toEqual([next]);
      await service.backupDeadLetters([dismissed], owner);
      expect(await reopen().restoreDeadLetters(owner)).toEqual([next]);
    } finally { destroy(); }
  });

  it('does not acknowledge an aborted exact removal and keeps both payloads', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const first = failure(owner);
    const second = failure(owner);
    try {
      expect(await service.backupDeadLetters([first, second], owner)).toBe(true);
      const put = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        const request = put.apply(this, args as Parameters<IDBObjectStore['put']>);
        this.transaction.abort();
        return request;
      });
      try { expect(await service.removeDeadLettersExactly([first], owner)).toBeNull(); }
      finally { spy.mockRestore(); }
      expect(await reopen().restoreDeadLetters(owner)).toEqual([first, second]);
    } finally { destroy(); }
  });

  it('fails closed at capacity instead of evicting an unrelated recovery', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const full = Array.from({ length: LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE }, () => failure(owner));
    try {
      expect(await service.backupDeadLetters(full, owner)).toBe(true);
      expect(await service.backupDeadLetters([...full, failure(owner)], owner)).toBe(false);
      expect(await service.removeDeadLettersExactly([full[0]], owner)).toEqual(full.slice(1));
      expect(await service.backupDeadLetters([failure(owner)], owner)).toBe(true);
      const afterFill = await service.restoreDeadLetters(owner);
      expect(afterFill).toHaveLength(LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE);
      expect(afterFill!.slice(0, -1)).toEqual(full.slice(1));
    } finally { destroy(); }
  });

  it('rejects foreign-owner removal and keeps the owner-scoped evidence', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const foreign = crypto.randomUUID();
    const item = failure(owner);
    try {
      expect(await service.backupDeadLetters([item], owner)).toBe(true);
      expect(await service.removeDeadLettersExactly([item], foreign)).toBeNull();
      expect(await reopen().restoreDeadLetters(owner)).toEqual([item]);
    } finally { destroy(); }
  });

  it('drops a removed payload from a concurrently merged snapshot without dropping a new archive', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const first = failure(owner);
    const second = failure(owner);
    try {
      expect(await service.backupDeadLetters([first], owner)).toBe(true);
      const stale = await service.restoreDeadLetters(owner);
      expect(await service.backupDeadLetters([first, second], owner)).toBe(true);
      expect(await service.removeDeadLettersExactly(stale!, owner)).toEqual([second]);
      expect(await service.backupDeadLetters([first, second], owner)).toBe(true);
      expect(await reopen().restoreDeadLetters(owner)).toEqual([second]);
    } finally { destroy(); }
  });

  it('captures removal bytes before asynchronous database opening', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const observed = failure(owner);
    try {
      await service.backupDeadLetters([observed], owner);
      const pending = service.removeDeadLettersExactly([observed], owner);
      (observed.action.payload as TaskPayload).task.content = 'mutated after enqueue';
      expect(await pending).toEqual([]);
      expect(await reopen().restoreDeadLetters(owner)).toEqual([]);
    } finally { destroy(); }
  });

  it('keeps export/reopen payload bytes stable after snapshot and removal', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const kept = failure(owner);
    const dismissed = failure(owner);
    try {
      expect(await service.backupDeadLetters([kept, dismissed], owner)).toBe(true);
      expect(await service.removeDeadLettersExactly([dismissed], owner)).toEqual([kept]);
      const restored = await reopen().restoreDeadLetters(owner);
      const exported = JSON.parse(JSON.stringify({ recovery: restored, cursor: 'unchanged' }));
      expect(exported.recovery).toEqual([kept]);
      expect(exported.recovery[0].action.id).toBe(kept.action.id);
      expect(exported.recovery[0].action.operationId).toBe(kept.action.operationId);
      expect(exported.cursor).toBe('unchanged');
    } finally { destroy(); }
  });

  it('rejects a malformed tombstone record instead of trusting or rewriting it', async () => {
    const { service, destroy } = fixture();
    const owner = crypto.randomUUID();
    const item = failure(owner);
    try {
      expect(await service.backupDeadLetters([item], owner)).toBe(true);
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
          tx.objectStore(QUEUE_BACKUP_STORE_NAME).put({
            id: service.getDeadLetterRemovalRecordId(owner), ownerUserId: owner, removed: 'not-an-array', savedAt: 'malformed',
          });
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        };
        open.onerror = () => reject(open.error);
      });
      expect(await service.removeDeadLettersExactly([item], owner)).toBeNull();
      // Fail closed: malformed tombstone evidence must not resurrect or rewrite the raw record.
      expect(await reopen().restoreDeadLetters(owner)).toBeNull();
      const raw = await new Promise<unknown>((resolve, reject) => {
        const open = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
          const request = tx.objectStore(QUEUE_BACKUP_STORE_NAME).get(service.getDeadLetterBackupRecordId(owner));
          request.onsuccess = () => { db.close(); resolve(request.result); };
          request.onerror = () => { db.close(); reject(request.error); };
        };
        open.onerror = () => reject(open.error);
      });
      expect((raw as { deadLetters: DeadLetterItem[] }).deadLetters).toEqual([item]);
    } finally { destroy(); }
  });
});