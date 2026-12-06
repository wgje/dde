import { Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionQueueStorageService } from './action-queue-storage.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { NetworkAwarenessService } from './network-awareness.service';
import { AuthService } from './auth.service';
import { QueueBackupService } from './queue-backup.service';
import { mockSentryLazyLoaderService } from '../test-setup.mocks';
import { createMockAction, createMockContext, mockLoggerService, mockToastService,
  mockNetworkAwarenessService, mockQueueBackupService, resetQueueBackupMocks } from './action-queue-storage.spec-helpers';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';

function failure(action = createMockAction()): DeadLetterItem {
  return { action: { ...action, syncState: 'dead_letter' }, failedAt: '2026-12-06T00:00:00Z', reason: 'original' };
}
async function drain(): Promise<void> { for (let i=0;i<30;i++) await Promise.resolve(); }

describe('dead-letter recovery identity and failed optimistic removal', () => {
  let storage: ActionQueueStorageService;
  let ownerStorage: ActionQueueOwnerStorageService;
  let owner: ReturnType<typeof signal<string | null>>;
  let ctx: ReturnType<typeof createMockContext>;
  let injector: Injector;
  beforeEach(() => {
    localStorage.clear(); vi.clearAllMocks(); resetQueueBackupMocks(); owner=signal<string|null>('user-a');
    injector=Injector.create({providers:[ActionQueueStorageService,ActionQueueOwnerStorageService,ActionQueueSchedulerService,
      {provide:LoggerService,useValue:mockLoggerService},{provide:ToastService,useValue:mockToastService},
      {provide:SentryLazyLoaderService,useValue:mockSentryLazyLoaderService},
      {provide:NetworkAwarenessService,useValue:mockNetworkAwarenessService},
      {provide:AuthService,useValue:{currentUserId:owner}},{provide:QueueBackupService,useValue:mockQueueBackupService}]});
    storage=runInInjectionContext(injector,()=>injector.get(ActionQueueStorageService));
    ownerStorage=injector.get(ActionQueueOwnerStorageService); ctx=createMockContext(); storage.init(ctx);
  });
  afterEach(async()=>{ await drain(); storage.reset(); (injector as Injector & {destroy?:()=>void}).destroy?.(); });
  function show(items:DeadLetterItem[]):void { storage.deadLetterQueue.set(items); storage.deadLetterSize.set(items.length); }

  it('keeps a newer same-id pending payload rather than overwriting it during retry', async()=>{
    const original=failure(); const newer=createMockAction({id:original.action.id});
    await mockQueueBackupService.backupQueue([newer],'user-a'); ctx.pendingActions.set([newer]); show([original]);
    expect(await storage.retryDeadLetter(original.action.id)).toBe(false);
    expect(await mockQueueBackupService.restoreQueue('user-a')).toEqual([newer]);
    expect(storage.deadLetterQueue()).toEqual([original]);
    expect(ctx.processQueue).not.toHaveBeenCalled();
  });
  it('retains a replacement dead letter that appears while retry persistence is awaiting',async()=>{
    const original=failure(); const replacement=failure(createMockAction({id:original.action.id})); show([original]);
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner').mockResolvedValueOnce([replacement]);
    let release!:(value:QueuedAction[])=>void;
    vi.spyOn(storage,'persistQueueMutationForOwner').mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
    const retry=storage.retryDeadLetter(original.action.id); show([replacement]); release([original.action]);
    await retry; await drain(); expect(storage.deadLetterQueue()).toEqual([replacement]);
  });
  it('refuses id-only retry when the displayed recovery identity is ambiguous',async()=>{
    const original=failure(); const alias=failure(createMockAction({id:original.action.id})); show([original,alias]);
    expect(await storage.retryDeadLetter(original.action.id)).toBe(false);
    expect(storage.deadLetterQueue()).toEqual([original,alias]); expect(ctx.pendingActions()).toEqual([]);
  });
  it('returns an explainable non-success and retains both identities when archive lookup rejects', async () => {
    const original = failure(); const alias = failure(createMockAction({ id: original.action.id }));
    show([original, alias]);
    mockQueueBackupService.readFocusConflictArchiveRecordForOwner.mockRejectedValueOnce(new Error('IDB read failed'));
    await expect(storage.retryDeadLetter(original.action.id)).resolves.toBe(false);
    expect(storage.deadLetterQueue()).toEqual([original, alias]);
    expect(ctx.pendingActions()).toEqual([]);
    expect(ctx.processQueue).not.toHaveBeenCalled();
    expect(mockQueueBackupService.backupQueue).not.toHaveBeenCalled();
    expect(mockQueueBackupService.removeDeadLettersExactly).not.toHaveBeenCalled();
  });
  it('restores an optimistically dismissed item when durable removal is unconfirmed',async()=>{
    const original=failure(); show([original]);
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner').mockResolvedValueOnce(null);
    storage.dismissDeadLetter(original.action.id); await drain();
    expect(storage.deadLetterQueue()).toEqual([original]); expect(storage.deadLetterSize()).toBe(1);
  });
  it('merges failed clear recovery with a concurrent new archive without losing either',async()=>{
    const original=failure(); const concurrent=failure(); show([original]);
    let finish!:(result:null)=>void;
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner').mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
    storage.clearDeadLetterQueue(); show([concurrent]); finish(null); await drain();
    expect(storage.deadLetterQueue()).toEqual(expect.arrayContaining([original,concurrent]));
    expect(storage.deadLetterSize()).toBe(2);
  });
  it('does not re-publish an old-owner failure into a new-owner view',async()=>{
    const original=failure(); const foreign=failure(); show([original]);
    let finish!:(result:null)=>void;
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner').mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
    storage.dismissDeadLetter(original.action.id); owner.set('user-b'); show([foreign]); finish(null); await drain();
    expect(storage.deadLetterQueue()).toEqual([foreign]);
  });
  it('does not retry an action with a changed baseline even if operation and payload match',async()=>{
    const original=failure(); const newer={...original.action,timestamp:original.action.timestamp+1};
    await mockQueueBackupService.backupQueue([newer],'user-a'); show([original]);
    expect(await storage.retryDeadLetter(original.action.id)).toBe(false);
    expect(await mockQueueBackupService.restoreQueue('user-a')).toEqual([newer]);
  });
  it('does not reset bookkeeping on an exact pending operation already being processed',async()=>{
    const original=failure(); const pending={...original.action,syncState:'pending_sync' as const,retryCount:4};
    await mockQueueBackupService.backupQueue([pending],'user-a'); show([original]);
    expect(await storage.retryDeadLetter(original.action.id)).toBe(true);
    expect(await mockQueueBackupService.restoreQueue('user-a')).toEqual([pending]);
  });
  it('rejects a concurrent second click while the same retry is still pending',async()=>{
    const original=failure(); show([original]); let finish!:(items:QueuedAction[])=>void;
    const persist=vi.spyOn(storage,'persistQueueMutationForOwner').mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
    const first=storage.retryDeadLetter(original.action.id);
    expect(await storage.retryDeadLetter(original.action.id)).toBe(false); expect(persist).toHaveBeenCalledTimes(1);
    finish([original.action]); await first;
  });
  it('does not resurrect a dismissal that another concurrent request successfully acknowledged',async()=>{
    const original=failure(); show([original]); let first!:(items:null)=>void; let second!:(items:DeadLetterItem[])=>void;
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner')
      .mockReturnValueOnce(new Promise(resolve=>{first=resolve;}))
      .mockReturnValueOnce(new Promise(resolve=>{second=resolve;}));
    storage.dismissDeadLetter(original.action.id); show([original]); storage.dismissDeadLetter(original.action.id);
    second([]); await drain(); first(null); await drain(); expect(storage.deadLetterQueue()).toEqual([]);
  });
  it('does not restore an old lifecycle removal after service reset',async()=>{
    const original=failure(); show([original]); let finish!:(items:null)=>void;
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner').mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
    storage.dismissDeadLetter(original.action.id); storage.reset(); const replacement=failure(); show([replacement]);
    finish(null); await drain(); expect(storage.deadLetterQueue()).toEqual([replacement]);
  });

  it('retries one explicitly observed same-id record without consuming the other',async()=>{
    const original=failure(); const alias=failure(createMockAction({id:original.action.id})); show([original,alias]);
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner').mockResolvedValueOnce([alias]);
    expect(await storage.retryDeadLetter(original.action.id, original)).toBe(true);
    await drain(); expect(storage.deadLetterQueue()).toEqual([alias]);
  });
  it('dismisses one explicitly observed same-id record without consuming the other',async()=>{
    const original=failure(); const alias=failure(createMockAction({id:original.action.id})); show([original,alias]);
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner').mockResolvedValueOnce([alias]);
    storage.dismissDeadLetter(original.action.id, original); await drain();
    expect(storage.deadLetterQueue()).toEqual([alias]);
  });
  it('retains durable removal acknowledgement when the optional local mirror fails',async()=>{
    const original=failure(); mockQueueBackupService.removeDeadLettersExactly.mockResolvedValueOnce([]);
    const setItem=localStorage.setItem.bind(localStorage);
    const mirror=vi.spyOn(localStorage,'setItem').mockImplementation((key:string,value:string)=>{
      if(key==='nanoflow.dead-letter-queue.user-a') throw new Error('mirror unavailable');
      setItem(key,value);
    });
    try { expect(await ownerStorage.removeDeadLettersExactlyForOwner('user-a',[original])).toEqual([]);
      expect(mirror).toHaveBeenCalledWith('nanoflow.dead-letter-queue.user-a',expect.any(String)); }
    finally { mirror.mockRestore(); }
  });

  it('removes a temporarily recovered row when another observed dismissal later commits',async()=>{
    const original=failure(); show([original]); let first!:(items:null)=>void; let second!:(items:DeadLetterItem[])=>void;
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner')
      .mockReturnValueOnce(new Promise(resolve=>{first=resolve;}))
      .mockReturnValueOnce(new Promise(resolve=>{second=resolve;}));
    storage.dismissDeadLetter(original.action.id); show([original]); storage.dismissDeadLetter(original.action.id);
    first(null); await drain(); expect(storage.deadLetterQueue()).toEqual([original]);
    second([]); await drain(); expect(storage.deadLetterQueue()).toEqual([]);
  });

  it('restores failed dismissal evidence in the local mirror for export without reloading',async()=>{
    const original=failure(); show([original]);
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner').mockResolvedValueOnce(null);
    storage.dismissDeadLetter(original.action.id); await drain();
    expect(JSON.parse(localStorage.getItem('nanoflow.dead-letter-queue.user-a')!)).toEqual([original]);
  });
  it('does not publish a failed-removal result across an owner ABA generation change',async()=>{
    const original=failure(); show([original]); let generation=1; let finish!:(items:null)=>void;
    storage.init(createMockContext({captureCurrentOwnerStorageFence:()=>{const captured=generation;return()=>captured===generation;}}));
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner').mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
    storage.dismissDeadLetter(original.action.id); owner.set('user-b');generation++;owner.set('user-a');generation++;
    const replacement=failure();show([replacement]);finish(null);await drain();expect(storage.deadLetterQueue()).toEqual([replacement]);
  });
  it('removal acknowledgement tracking is released after overlapping requests settle',async()=>{
    const original=failure();show([original]);
    vi.spyOn(ownerStorage,'removeDeadLettersExactlyForOwner').mockResolvedValueOnce([]);
    storage.dismissDeadLetter(original.action.id);await drain();
    const state=(storage as unknown as {deadLetterRemovalState:{pending:number;acknowledged:Set<string>}}).deadLetterRemovalState;
    expect(state.pending).toBe(0);expect(state.acknowledged.size).toBe(0);
  });

});
