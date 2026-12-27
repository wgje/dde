import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { QueueBackupService, QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';
import { LoggerService } from './logger.service';
import { AuthService } from './auth.service';
import { ToastService } from './toast.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import type { ActionQueueOwnerStorageRuntime } from './action-queue-owner-storage.types';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import type { DeadLetterItem, TaskPayload } from './action-queue.types';

function item(): DeadLetterItem {
  const taskId = crypto.randomUUID();
  return { action: { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'task', entityId: taskId,
    payload: { task: { id: taskId, title: 'Original', content: 'Keep this payload', stage: 1, parentId: null, order: 0, rank: 1, status: 'active', x: 0, y: 0, displayId: '1', createdDate: '2026-12-05T00:00:00Z' }, projectId: crypto.randomUUID() },
    timestamp: 1, retryCount: 0, syncState: 'dead_letter' }, failedAt: '2026-12-05T00:00:00Z', reason: 'original failure' };
}
function fixture() {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [QueueBackupService, { provide: LoggerService, useValue: { category: () => logger } }] });
  const service = runInInjectionContext(injector, () => injector.get(QueueBackupService));
  return { service, append: (items: DeadLetterItem[], owner: string) => service.appendDeadLettersStrictly(items, owner) };
}
function overwrite(value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    open.onsuccess = () => { const db = open.result; const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite'); tx.objectStore(QUEUE_BACKUP_STORE_NAME).put(value);
      tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => { db.close(); reject(tx.error); }; };
    open.onerror = () => reject(open.error);
  });
}
function readRaw(id: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const request = tx.objectStore(QUEUE_BACKUP_STORE_NAME).get(id);
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
    open.onerror = () => reject(open.error);
  });
}
describe('strict append-only dead-letter recovery transaction', () => {
  it('merges simultaneous appends from the latest owner record without losing either payload', async () => {
    const { service, append } = fixture(); const owner = crypto.randomUUID(); const a = item(); const b = item();
    const results = await Promise.all([append([a], owner), append([b], owner)]);
    expect(results.every(result => result !== null)).toBe(true);
    expect(await service.restoreDeadLetters(owner)).toEqual([a, b]);
  });
  it('preserves unrelated owner data and idempotent original failure evidence', async () => {
    const { service, append } = fixture(); const owner = crypto.randomUUID(); const foreign = crypto.randomUUID(); const a = item(); const b = item();
    expect(await append([a], owner)).toEqual([a]); expect(await append([b], foreign)).toEqual([b]);
    expect(await append([{ ...a, failedAt: '2026-12-05T01:00:00Z', reason: 'later retry' }], owner)).toEqual([a]);
    expect(await service.restoreDeadLetters(owner)).toEqual([a]); expect(await service.restoreDeadLetters(foreign)).toEqual([b]);
  });
  it.each(['id', 'operation'] as const)('rejects changed-payload collision by %s without overwriting original recovery', async collision => {
    const { service, append } = fixture(); const owner = crypto.randomUUID(); const original = item(); const newer = item();
    if (collision === 'id') newer.action.id = original.action.id; else newer.action.operationId = original.action.operationId;
    expect(await append([original], owner)).toEqual([original]);
    expect(await append([newer], owner)).toBeNull(); expect(await service.restoreDeadLetters(owner)).toEqual([original]);
  });
  it('fails closed at capacity without evicting any recoverable operation', async () => {
    const { service, append } = fixture(); const owner = crypto.randomUUID(); const full = Array.from({ length: LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE }, item);
    expect(await append(full, owner)).toEqual(full); expect(await append([item()], owner)).toBeNull();
    expect(await service.restoreDeadLetters(owner)).toEqual(full);
  });
  it('returns no acknowledgement when the write transaction aborts', async () => {
    const { service, append } = fixture(); const owner = crypto.randomUUID(); const original = item();
    expect(await append([original], owner)).toEqual([original]); const put = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = put.apply(this, args as Parameters<IDBObjectStore['put']>); this.transaction.abort(); return request;
    });
    try { expect(await append([item()], owner)).toBeNull(); } finally { spy.mockRestore(); }
    expect(await service.restoreDeadLetters(owner)).toEqual([original]);
  });
  it.each(['foreign-owner', 'malformed-items'] as const)(
    'rejects %s backup records while retaining exact raw evidence',
    async invalidity => {
      const { service, append } = fixture();
      const owner = crypto.randomUUID();
      const original = item();
      expect(await service.backupDeadLetters([original], owner)).toBe(true);
      const raw = {
        id: service.getDeadLetterBackupRecordId(owner),
        ownerUserId: invalidity === 'foreign-owner' ? 'different-owner' : owner,
        deadLetters: invalidity === 'malformed-items' ? { invalid: true } : [original],
        savedAt: 'unchanged',
      };
      await overwrite(raw);
      expect(await readRaw(raw.id)).toEqual(raw);
      expect(await append([item()], owner)).toBeNull();
      expect(await readRaw(raw.id)).toEqual(raw);
      // Refusal to replay another owner's or malformed record is not data loss.
      expect(await service.restoreDeadLetters(owner)).toBeNull();
      expect(await readRaw(raw.id)).toEqual(raw);
    },
  );
  it('removes undefined-vs-omitted representations together while retaining distinct failure evidence', async () => {
    const { service } = fixture(); const owner = crypto.randomUUID();
    const omitted = item();
    const withUndefined = structuredClone(omitted);
    (withUndefined.action.payload as TaskPayload).task.parkingMeta = undefined;
    const distinct = { ...structuredClone(omitted), reason: 'second failure evidence' };
    await overwrite({
      id: service.getDeadLetterBackupRecordId(owner), ownerUserId: owner,
      deadLetters: [omitted, withUndefined, distinct], savedAt: 'representation-variants',
    });

    expect(await service.removeDeadLettersExactly([omitted], owner)).toEqual([distinct]);
    expect(await service.restoreDeadLetters(owner)).toEqual([distinct]);
  });
  it('uses local migration seeds only when no owner record exists, never resurrecting a dismissed snapshot', async () => {
    const { service } = fixture(); const owner = crypto.randomUUID(); const old = item(); const next = item();
    expect(await service.appendDeadLettersStrictly([old], owner)).toEqual([old]);
    expect(await service.backupDeadLetters([], owner)).toBe(true);
    expect(await service.restoreDeadLetters(owner)).toEqual([old]);
    expect(await service.removeDeadLettersExactly([old], owner)).toEqual([]);
    expect(await service.appendDeadLettersStrictly([next], owner, [old])).toEqual([next]);
    expect(await service.restoreDeadLetters(owner)).toEqual([next]);
    const coldOwner = crypto.randomUUID();
    expect(await service.appendDeadLettersStrictly([next], coldOwner, [old])).toEqual([old, next]);
  });
  it('retains pending data on a real dead-letter abort, then completes exactly after retry and reopen', async () => {
    const owner = crypto.randomUUID(); const original = item().action;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const injector = Injector.create({ providers: [QueueBackupService, ActionQueueOwnerStorageService,
      { provide: LoggerService, useValue: { category: () => logger } },
      { provide: AuthService, useValue: { currentUserId: () => owner } },
      { provide: ToastService, useValue: { info: vi.fn(), warning: vi.fn() } }] });
    const backup = injector.get(QueueBackupService); const owners = injector.get(ActionQueueOwnerStorageService);
    const freeze = vi.fn();
    const runtime = { pendingActions: () => [], freezeQueueWrites: freeze, triggerStorageFailureEscapeMode: vi.fn() } as unknown as ActionQueueOwnerStorageRuntime;
    const error = { message: 'identity mismatch', details: { reason: 'operation_id_payload_mismatch' } };
    try {
      expect(await backup.backupQueue([original], owner)).toBe(true);
      const put = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        const request = put.apply(this, args as Parameters<IDBObjectStore['put']>);
        if ((args[0] as { id?: string }).id === backup.getDeadLetterBackupRecordId(owner)) this.transaction.abort();
        return request;
      });
      try { await expect(owners.settleFailedActionForOwner(owner, original, error, runtime)).rejects.toThrow(); }
      finally { spy.mockRestore(); }
      expect(await backup.restoreQueue(owner)).toEqual([original]); expect(await backup.restoreDeadLetters(owner)).toBeNull();
      expect(freeze).toHaveBeenCalledWith('storage_failure');
      await expect(owners.settleFailedActionForOwner(owner, original, error, runtime)).resolves.toBe('dead-letter');
      const reopened = fixture().service;
      expect(await reopened.restoreQueue(owner)).toEqual([]);
      const recovery = await reopened.restoreDeadLetters(owner);
      expect(recovery).toHaveLength(1); expect(recovery![0].action.payload).toEqual(original.payload);
      expect(recovery![0].action.operationId).toBe(original.operationId);
    } finally {
      localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`);
      localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
      if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
    }
  });
  it('resumes a completed-handoff dead-letter after queue deletion abort without changing its authorization', async () => {
    const owner = crypto.randomUUID(); const original = item().action;
    original.entityType = 'project'; original.entityId = crypto.randomUUID(); original.syncState = 'held';
    original.localHandoff = { kind: 'resolved-project-conflict', state: 'complete', ownerUserId: owner,
      projectId: original.entityId, actionId: original.id, operationId: original.operationId,
      payloadDigest: 'payload-digest', conflictFingerprint: 'conflict-fingerprint' };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const injector = Injector.create({ providers: [QueueBackupService, ActionQueueOwnerStorageService,
      { provide: LoggerService, useValue: { category: () => logger } }, { provide: AuthService, useValue: { currentUserId: () => owner } },
      { provide: ToastService, useValue: { info: vi.fn(), warning: vi.fn() } }] });
    const backup = injector.get(QueueBackupService); const owners = injector.get(ActionQueueOwnerStorageService);
    const runtime = { pendingActions: () => [], freezeQueueWrites: vi.fn(), triggerStorageFailureEscapeMode: vi.fn() } as unknown as ActionQueueOwnerStorageRuntime;
    const error = { message: 'identity mismatch', details: { reason: 'operation_id_payload_mismatch' } };
    try {
      await backup.backupQueue([original], owner);
      const put = IDBObjectStore.prototype.put; let aborted = false;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        const request = put.apply(this, args as Parameters<IDBObjectStore['put']>);
        const record = args[0] as { id?: string; actions?: unknown[] };
        if (record.id === backup.getQueueBackupRecordId(owner) && record.actions?.length === 0 && !aborted) { aborted = true; this.transaction.abort(); }
        return request;
      });
      try { await expect(owners.settleFailedActionForOwner(owner, original, error, runtime)).rejects.toThrow(); }
      finally { spy.mockRestore(); }
      expect(aborted).toBe(true);
      const recovery = await backup.restoreDeadLetters(owner); expect(recovery).toHaveLength(1);
      const pending = await backup.restoreQueue(owner); expect(pending).toHaveLength(1);
      await expect(owners.settleFailedActionForOwner(owner, pending![0], error, runtime)).resolves.toBe('dead-letter');
      expect(await backup.restoreQueue(owner)).toEqual([]);
      expect(await backup.restoreDeadLetters(owner)).toEqual(recovery);
    } finally {
      localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`);
      localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
      if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
    }
  });
  it('coalesces exact duplicate existing failure evidence while appending an unrelated recovery', async () => {
    const { service, append } = fixture(); const owner = crypto.randomUUID(); const original = item(); const incoming = item();
    const raw = [original, structuredClone(original)];
    await overwrite({ id: service.getDeadLetterBackupRecordId(owner), ownerUserId: owner, deadLetters: raw, savedAt: 'raw-duplicate-evidence' });
    expect(await append([incoming], owner)).toEqual([original, incoming]);
    expect(await service.restoreDeadLetters(owner)).toEqual([original, incoming]);
  });
  it('fails closed when incoming evidence collides with duplicate existing recovery', async () => {
    const { service, append } = fixture(); const owner = crypto.randomUUID(); const original = item();
    const raw = [original, { ...original, reason: 'second failure evidence' }];
    expect(await service.backupDeadLetters(raw, owner)).toBe(true);
    expect(await append([structuredClone(original)], owner)).toBeNull();
    expect(await service.restoreDeadLetters(owner)).toEqual(raw);
  });
  it('coalesces exact duplicate durable dead letters while settling an unrelated terminal action', async () => {
    const owner = crypto.randomUUID(); const original = item(); const pending = item().action; const freeze = vi.fn();
    const raw = [original, structuredClone(original)];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const injector = Injector.create({ providers: [QueueBackupService, ActionQueueOwnerStorageService,
      { provide: LoggerService, useValue: { category: () => logger } }, { provide: AuthService, useValue: { currentUserId: () => owner } },
      { provide: ToastService, useValue: { info: vi.fn(), warning: vi.fn() } }] });
    const backup = injector.get(QueueBackupService); const owners = injector.get(ActionQueueOwnerStorageService);
    const runtime = { pendingActions: () => [], freezeQueueWrites: freeze, triggerStorageFailureEscapeMode: vi.fn() } as unknown as ActionQueueOwnerStorageRuntime;
    const error = { message: 'identity mismatch', details: { reason: 'operation_id_payload_mismatch' } };
    try {
      expect(await backup.backupQueue([pending], owner)).toBe(true);
      await overwrite({ id: backup.getDeadLetterBackupRecordId(owner), ownerUserId: owner, deadLetters: raw, savedAt: 'raw-duplicate-evidence' });
      await expect(owners.settleFailedActionForOwner(owner, pending, error, runtime)).resolves.toBe('dead-letter');
      expect(freeze).not.toHaveBeenCalled();
      expect(await backup.restoreQueue(owner)).toEqual([]);
      const recovery = await backup.restoreDeadLetters(owner);
      expect(recovery).toHaveLength(2);
      expect(recovery?.[0]).toEqual(original);
      expect(recovery?.[1]?.action.operationId).toBe(pending.operationId);
    } finally {
      localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`);
      localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
      if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
    }
  });
  it('captures the original incoming bytes before asynchronous database opening', async () => {
    const { service, append } = fixture(); const owner = crypto.randomUUID(); const original = item();
    const before = structuredClone(original);
    const pending = append([original], owner);
    (original.action.payload as TaskPayload).task.content = 'mutated after enqueue';
    expect(await pending).toEqual([before]);
    expect(await service.restoreDeadLetters(owner)).toEqual([before]);
  });
  it('reopens the recovery payload with stable IDs for export and deterministic inspection', async () => {
    const { append } = fixture(); const owner = crypto.randomUUID(); const original = item();
    expect(await append([original], owner)).toEqual([original]);
    const fresh = fixture(); const restored = await fresh.service.restoreDeadLetters(owner);
    const exported = JSON.parse(JSON.stringify({ recovery: restored, cursor: 'unchanged-cursor' }));
    expect(exported.recovery).toEqual([original]);
    expect(exported.recovery[0].action.id).toBe(original.action.id);
    expect(exported.recovery[0].action.operationId).toBe(original.action.operationId);
    expect(exported.cursor).toBe('unchanged-cursor');
    expect(await fresh.append(exported.recovery, owner)).toEqual([original]);
  });
  it('rejects a candidate explicitly bound to another owner', async () => {
    const { service, append } = fixture(); const owner = crypto.randomUUID(); const candidate = item();
    candidate.action.payload = { ...(candidate.action.payload as TaskPayload), sourceUserId: crypto.randomUUID() };
    expect(await append([candidate], owner)).toBeNull(); expect(await service.restoreDeadLetters(owner)).toBeNull();
  });
});
