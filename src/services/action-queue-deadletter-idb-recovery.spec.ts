import { Injector, runInInjectionContext, signal } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionQueueStorageService } from './action-queue-storage.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { QueueBackupService, QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { NetworkAwarenessService } from './network-awareness.service';
import { AuthService } from './auth.service';
import { mockSentryLazyLoaderService } from '../test-setup.mocks';
import { createMockAction, createMockContext, mockLoggerService, mockToastService, mockNetworkAwarenessService } from './action-queue-storage.spec-helpers';
import type { DeadLetterItem } from './action-queue.types';
function failure(action = createMockAction()): DeadLetterItem {
  return { action: { ...action, syncState: 'dead_letter' }, failedAt: '2026-12-06T00:00:00Z', reason: 'original' };
}

describe('real IDB dead-letter recovery UI/storage boundary',()=>{
  let injector:Injector; let storage:ActionQueueStorageService; let backup:QueueBackupService;
  let ctx:ReturnType<typeof createMockContext>;
  beforeEach(()=>{
    vi.stubGlobal('indexedDB',new IDBFactory());localStorage.clear();
    injector=Injector.create({providers:[ActionQueueStorageService,ActionQueueOwnerStorageService,ActionQueueSchedulerService,QueueBackupService,
      {provide:LoggerService,useValue:mockLoggerService},{provide:ToastService,useValue:mockToastService},
      {provide:SentryLazyLoaderService,useValue:mockSentryLazyLoaderService},{provide:NetworkAwarenessService,useValue:mockNetworkAwarenessService},
      {provide:AuthService,useValue:{currentUserId:signal('user-a')}}]});
    storage=runInInjectionContext(injector,()=>injector.get(ActionQueueStorageService));backup=injector.get(QueueBackupService);
    ctx=createMockContext();storage.init(ctx);storage.isOnline=false;
  });
  afterEach(()=>{storage.reset();(injector as Injector & {destroy?:()=>void}).destroy?.();vi.unstubAllGlobals();});
  async function seed(items:DeadLetterItem[]){expect(await backup.backupDeadLetters(items,'user-a')).toBe(true);storage.deadLetterQueue.set(items);storage.deadLetterSize.set(items.length);}
  it('aborted exact removal restores visible evidence and reopens with original payload',async()=>{
    const original=failure();await seed([original]);
    const write=IDBObjectStore.prototype.put;
    const abort=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementation(function(this:IDBObjectStore,...args){
      const request=write.apply(this,args as Parameters<IDBObjectStore['put']>);this.transaction.abort();return request;
    });
    try {storage.dismissDeadLetter(original.action.id,original);
      await vi.waitFor(()=>expect(storage.deadLetterQueue()).toEqual([original]));}
    finally {abort.mockRestore();}
    expect(await backup.restoreDeadLetters('user-a')).toEqual([original]);
  });
  it('durably retries original without erasing a concurrent replacement with the same action id',async()=>{
    const original=failure();await seed([original]);
    const replacement=failure(createMockAction({id:original.action.id}));
    expect(await backup.backupDeadLetters([original,replacement],'user-a')).toBe(true);
    storage.deadLetterQueue.set([original,replacement]);storage.deadLetterSize.set(2);
    expect(await storage.retryDeadLetter(original.action.id,original)).toBe(true);
    await vi.waitFor(async()=>expect(await backup.restoreDeadLetters('user-a')).toEqual([replacement]));
    expect(storage.deadLetterQueue()).toEqual([replacement]);
    expect(await backup.restoreQueue('user-a')).toEqual([expect.objectContaining({id:original.action.id,operationId:original.action.operationId,payload:original.action.payload})]);
  });
  it('stale generic snapshots cannot undo a successful selected dismissal',async()=>{
    const original=failure();await seed([original]);storage.dismissDeadLetter(original.action.id,original);
    await vi.waitFor(async()=>expect(await backup.restoreDeadLetters('user-a')).toEqual([]));
    expect(await backup.backupDeadLetters([original],'user-a')).toBe(true);
    expect(await backup.restoreDeadLetters('user-a')).toEqual([]);
  });
  it.each(['dismiss', 'clear', 'retry'] as const)('keeps the shared mirror intact until %s commits its removal', async operation => {
    const original = failure();
    await seed([original]);
    const key = 'nanoflow.dead-letter-queue.user-a';
    const before = JSON.stringify([original]);
    localStorage.setItem(key, before);
    const remove = backup.removeDeadLettersExactly.bind(backup);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(backup, 'removeDeadLettersExactly').mockImplementationOnce(async (...args) => {
      await gate;
      return remove(...args);
    });

    try {
      if (operation === 'dismiss') storage.dismissDeadLetter(original.action.id, original);
      else if (operation === 'clear') storage.clearDeadLetterQueue();
      else await expect(storage.retryDeadLetter(original.action.id, original)).resolves.toBe(true);
      expect(localStorage.getItem(key)).toBe(before);
    } finally { resume(); }
    await vi.waitFor(() => expect(localStorage.getItem(key)).toBe('[]'));
  });
  it('preserves an unrelated mirror-only failure after a durable dismissal', async () => {
    const removed = failure();
    const retained = { ...removed, reason: 'failure preserved only in the mirror' };
    await seed([removed]);
    const key = 'nanoflow.dead-letter-queue.user-a';
    localStorage.setItem(key, JSON.stringify([removed, retained]));
    storage.deadLetterQueue.set([removed, retained]);
    storage.dismissDeadLetter(removed.action.id, removed);

    await vi.waitFor(async () => expect(await backup.restoreDeadLetters('user-a')).toEqual([]));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([retained]);
    const ownerStorage = injector.get(ActionQueueOwnerStorageService);
    const reopened = await ownerStorage.stageCurrentOwnerStorage(1, 'user-a', () => 1);
    expect(reopened.state?.deadLetters).toEqual([retained]);
  });

  it('stale durable append cannot resurrect an exactly dismissed recovery',async()=>{
    const original=failure();await seed([original]);
    expect(await backup.removeDeadLettersExactly([original],'user-a')).toEqual([]);
    expect(await backup.appendDeadLettersStrictly([original],'user-a')).toEqual([]);
    expect(await backup.restoreDeadLetters('user-a')).toEqual([]);
  });
  it('stale append seed stays removed but a genuinely new failure remains recoverable',async()=>{
    const original=failure();await seed([original]);
    expect(await backup.removeDeadLettersExactly([original],'user-a')).toEqual([]);
    const fresh={...original,failedAt:'2026-12-06T00:01:00Z'};
    expect(await backup.appendDeadLettersStrictly([fresh],'user-a',[original])).toEqual([fresh]);
    expect(await backup.restoreDeadLetters('user-a')).toEqual([fresh]);
  });
  async function mutateDurableRecord(mutate:(store:IDBObjectStore)=>void):Promise<void>{
    const db=await new Promise<IDBDatabase>((resolve,reject)=>{
      const request=indexedDB.open(QUEUE_BACKUP_DB_NAME);
      request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
    });
    try {await new Promise<void>((resolve,reject)=>{
      const transaction=db.transaction(QUEUE_BACKUP_STORE_NAME,'readwrite');
      transaction.oncomplete=()=>resolve();transaction.onabort=transaction.onerror=()=>reject(transaction.error);
      mutate(transaction.objectStore(QUEUE_BACKUP_STORE_NAME));
    });} finally {db.close();}
  }
  it('a missing backup record does not authorize a stale seed to bypass retained removals',async()=>{
    const original=failure();await seed([original]);
    expect(await backup.removeDeadLettersExactly([original],'user-a')).toEqual([]);
    await mutateDurableRecord(store=>{store.delete(backup.getDeadLetterBackupRecordId('user-a'));});
    const fresh={...original,failedAt:'2026-12-06T00:02:00Z'};
    expect(await backup.appendDeadLettersStrictly([fresh],'user-a',[original])).toEqual([fresh]);
    expect(await backup.restoreDeadLetters('user-a')).toEqual([fresh]);
  });
  it('append refuses a foreign removal ledger without changing the recoverable original',async()=>{
    const original=failure();await seed([original]);
    await mutateDurableRecord(store=>{store.put({id:backup.getDeadLetterRemovalRecordId('user-a'),
      ownerUserId:'user-b',savedAt:'2026-12-06',removed:[]});});
    expect(await backup.appendDeadLettersStrictly([{...original,failedAt:'2026-12-06T00:03:00Z'}],'user-a')).toBeNull();
    await mutateDurableRecord(store=>{store.delete(backup.getDeadLetterRemovalRecordId('user-a'));});
    expect(await backup.restoreDeadLetters('user-a')).toEqual([original]);
  });
  it('an aborted removal-ledger read never acknowledges append or loses the original',async()=>{
    const original=failure();await seed([original]);
    const get=IDBObjectStore.prototype.get;
    const abort=vi.spyOn(IDBObjectStore.prototype,'get').mockImplementation(function(this:IDBObjectStore,...args){
      const request=get.apply(this,args as Parameters<IDBObjectStore['get']>);
      if(args[0]===backup.getDeadLetterRemovalRecordId('user-a'))this.transaction.abort();
      return request;
    });
    try {expect(await backup.appendDeadLettersStrictly([{...original,failedAt:'2026-12-06T00:04:00Z'}],'user-a')).toBeNull();}
    finally {abort.mockRestore();}
    expect(await backup.restoreDeadLetters('user-a')).toEqual([original]);
  });

});
