import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { ConflictStorageService, toStoredConflictRecord } from './conflict-storage.service';
import { LoggerService } from './logger.service';

/** A successful IDB request is not a committed transaction. No production data is involved. */
describe('ordinary conflict deletion commit boundary',()=>{
  afterEach(()=>vi.restoreAllMocks());
  it.each([false,true])('keeps delete unresolved through abort and retains fallback=%s',async withFallback=>{
    const owner=crypto.randomUUID(),id=crypto.randomUUID();
    const project={id,name:'synthetic',description:'',createdDate:'2026-12-06T00:00:00Z',tasks:[],connections:[]};
    const record=toStoredConflictRecord({ownerUserId:owner,projectId:id,localProject:project,localVersion:1,conflictedAt:'2026-12-06T00:00:00Z',reason:'version_mismatch'});
    const transaction:Partial<IDBTransaction>={};
    let signalDelete!:()=>void;
    const deleteStarted=new Promise<void>(resolve=>{signalDelete=resolve;});
    const db={transaction:()=>{
      const store={
        get:()=>{const request={} as IDBRequest;queueMicrotask(()=>{Object.defineProperty(request,'result',{value:record});request.onsuccess?.call(request,new Event('success'));});return request;},
        delete:()=>{const request={} as IDBRequest;queueMicrotask(()=>{request.onsuccess?.call(request,new Event('success'));signalDelete();});return request;},
      };
      transaction.objectStore=()=>store as unknown as IDBObjectStore;
      return transaction as IDBTransaction;
    }} as unknown as IDBDatabase;
    const log={debug:vi.fn(),info:vi.fn(),warn:vi.fn(),error:vi.fn()};
    const refresh=vi.spyOn(ConflictStorageService.prototype,'refreshConflictCount').mockResolvedValue();
    const injector=Injector.create({providers:[ConflictStorageService,
      {provide:AuthService,useValue:{currentUserId:()=>owner}},
      {provide:LoggerService,useValue:{category:()=>log}}]}) as Injector & { destroy(): void };
    const service=runInInjectionContext(injector,()=>injector.get(ConflictStorageService));
    vi.spyOn(service as unknown as {getDb:()=>Promise<IDBDatabase>},'getDb').mockResolvedValue(db);
    const fallback=vi.spyOn(service as unknown as {deleteFallbackConflict:(projectId:string,ownerId?:string)=>boolean},'deleteFallbackConflict').mockReturnValue(withFallback);
    const clearMirror=vi.spyOn(service as unknown as {clearLocalStorageFallback:(...args:unknown[])=>void},'clearLocalStorageFallback').mockImplementation(()=>undefined);
    let outcome:boolean|undefined;
    const deletion=service.deleteConflict(id,owner).then(value=>{outcome=value;},()=>{outcome=false;});
    try{
      await deleteStarted;for(let i=0;i<8;i++)await Promise.resolve();
      const acknowledgedBeforeCommit=outcome;
      Object.defineProperty(transaction,'error',{value:new DOMException('Synthetic abort','AbortError')});
      transaction.onabort?.call(transaction as IDBTransaction,new Event('abort'));
      await deletion;
      expect(acknowledgedBeforeCommit,'request success cannot ACK durable delete').toBeUndefined();
      expect(outcome,'aborted deletion must remain retryable').toBe(false);
      expect(fallback,'abort must not discard fallback evidence').not.toHaveBeenCalled();
      expect(clearMirror,'abort must not discard mirror evidence').not.toHaveBeenCalled();
    }finally{refresh.mockRestore();injector.destroy();}
  });
});
