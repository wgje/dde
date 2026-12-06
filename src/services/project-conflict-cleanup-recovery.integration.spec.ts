import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import type { Project } from '../models';
import { ActionQueueHeldActionController } from './action-queue-held-action.controller';
import type { ProjectPayload, QueuedAction } from './action-queue.types';
import { advanceStoredConflictLocalHandoff, deleteCompletedStoredConflictLocalHandoff,
  createProjectConflictRecordFingerprint, getScopedConflictId, reserveStoredConflictLocalHandoff, toStoredConflictRecord,
  verifyStoredConflictLocalHandoffReservation } from './conflict-storage.helpers';
import { createProjectConflictHandoffPayloadDigest, createProjectConflictHandoffReservationId,
  isCanonicalProjectConflictHandoffAction, ProjectOperationConflictRetrySettlementController,
  type ProjectConflictRetrySettlementInput } from './project-operation-conflict-retry-settlement.controller';

async function open():Promise<IDBDatabase>{
  const factory=new IDBFactory();
  return new Promise((resolve,reject)=>{
    const request=factory.open('synthetic-conflict-cleanup',1);
    request.onupgradeneeded=()=>{request.result.createObjectStore('conflicts',{keyPath:'scopedId'});
      request.result.createObjectStore('queues',{keyPath:'owner'});request.result.createObjectStore('snapshots',{keyPath:'id'});};
    request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
  });
}
function put(db:IDBDatabase,store:string,value:unknown):Promise<void>{
  return new Promise((resolve,reject)=>{const tx=db.transaction(store,'readwrite');tx.objectStore(store).put(value);
    tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});
}
function read<T>(db:IDBDatabase,store:string,key:string):Promise<T|undefined>{
  return new Promise((resolve,reject)=>{const request=db.transaction(store).objectStore(store).get(key);
    request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
}

describe('durable conflict cleanup recovery across controller restart',()=>{
  it.each(['conflict-delete','action-delete'] as const)('recovers after aborted %s without losing canonical or foreign evidence',async failurePhase=>{
    const db=await open();
    const project:Project={id:'project-a',name:'Resolved',description:'',createdDate:'2026-07-29T00:00:00Z',tasks:[{id:'task-a',title:'Retained',content:'keep original content',
      stage:1,parentId:null,order:0,rank:0,status:'active',x:0,y:0,createdDate:'2026-07-29T00:00:00Z',displayId:'1'}],connections:[]};
    const conflictRecord={projectId:project.id,ownerUserId:'owner-a',localProject:project,
      conflictedAt:'2026-07-29T00:01:00Z',localVersion:4,reason:'version_mismatch' as const};
    const payload:ProjectPayload={project,sourceUserId:'owner-a',conflictHandoff:{conflictRecord}};
    const payloadDigest=createProjectConflictHandoffPayloadDigest(payload);
    const conflictFingerprint=createProjectConflictRecordFingerprint(conflictRecord);
    const reservationId=createProjectConflictHandoffReservationId('operation-a',payloadDigest,conflictFingerprint);
    const input:ProjectConflictRetrySettlementInput={ownerUserId:'owner-a',projectId:project.id,actionId:'action-a',
      operationId:'operation-a',payloadDigest,conflictFingerprint,reservationId,
      sessionGeneration:7,authFence:'synthetic-fence',resolvedProject:project};
    const handoff={kind:'resolved-project-conflict' as const,state:'required' as const,ownerUserId:input.ownerUserId,
      projectId:input.projectId,actionId:input.actionId,operationId:input.operationId,payloadDigest:input.payloadDigest,
      conflictFingerprint:input.conflictFingerprint};
    const conflict=toStoredConflictRecord({...conflictRecord,localHandoff:handoff});
    const foreign=toStoredConflictRecord({...conflict,ownerUserId:'owner-b',localHandoff:{...handoff,ownerUserId:'owner-b',
      actionId:'foreign-action',operationId:'foreign-operation'}});
    const action:QueuedAction={id:input.actionId,operationId:input.operationId,type:'update',entityType:'project',
      entityId:project.id,payload,timestamp:1,retryCount:0,syncState:'held',localHandoff:handoff};
    await put(db,'conflicts',conflict);await put(db,'conflicts',foreign);
    await put(db,'queues',{owner:'owner-a',actions:[action]});
    const foreignAction:QueuedAction={...action,id:'foreign-action',operationId:'foreign-operation',
      payload:{project,sourceUserId:'owner-b'},localHandoff:foreign.localHandoff};
    await put(db,'queues',{owner:'owner-b',actions:[foreignAction]});
    const persistSnapshot=vi.fn(async()=>{await put(db,'snapshots',project);return true;});
    const publish=vi.fn();let current=true;let abortedDeletes=0;let abortedQueueWrites=0;
    const queueController=()=>new ActionQueueHeldActionController({
      createQueuedAction:()=>action,getCurrentOwnerUserId:()=> 'owner-a',
      persistQueueMutationStrictlyForOwner:async(owner,update)=>{
        return new Promise(resolve=>{
          const tx=db.transaction('queues','readwrite');const store=tx.objectStore('queues');const get=store.get(owner);
          let actions:QueuedAction[]=[];
          get.onsuccess=()=>{try{
            actions=update(get.result?.actions??[]);store.put({owner,actions});
            if(failurePhase==='action-delete' && actions.length===0 && abortedQueueWrites===0){abortedQueueWrites++;tx.abort();}
          }catch{tx.abort();}};
          tx.oncomplete=()=>resolve({status:'committed',queue:actions});
          tx.onabort=()=>resolve({status:'storage-failed'});tx.onerror=()=>resolve({status:'storage-failed'});
        });
      },buildCurrentOwnerEnqueueMutation:()=>{throw new Error('not an enqueue');},
      buildForeignOwnerEnqueueMutation:()=>{throw new Error('not an enqueue');},applyPersistedCurrentOwnerQueue:()=>{},
    });
    const create=(failCleanup:boolean)=>{
      const queue=queueController();
      return new ProjectOperationConflictRetrySettlementController({isFenceCurrent:()=>current,
        reserveConflictLocalHandoff:value=>reserveStoredConflictLocalHandoff(db,'conflicts',value),
        transitionActionLocalHandoff:value=>queue.transitionLocalHandoffStrictlyForOwner(value),
        verifyConflictReservation:value=>verifyStoredConflictLocalHandoffReservation(db,'conflicts',value),
        advanceConflictLocalHandoff:value=>advanceStoredConflictLocalHandoff(db,'conflicts',value),
        persistOwnerSnapshot:persistSnapshot,publishResolvedProject:publish,
        clearCompletedConflict:async value=>{
          const target=failCleanup && failurePhase==='conflict-delete' ? new Proxy(db,{get(object,property){
            if(property==='transaction')return (...args:Parameters<IDBDatabase['transaction']>)=>{
              const tx=object.transaction(...args);const store=tx.objectStore('conflicts');const remove=store.delete.bind(store);
              store.delete=(key)=>{const request=remove(key);abortedDeletes++;tx.abort();return request;};return tx;
            };
            const field=Reflect.get(object,property,object);return typeof field==='function'?field.bind(object):field;
          }}) : db;
          return (await deleteCompletedStoredConflictLocalHandoff(target,'conflicts',value)).status==='committed';
        },
        removeCompletedAction:value=>queue.removeCompletedLocalHandoffStrictlyForOwner(value),now:()=> '2026-07-29T00:10:00Z'});
    };
    try{
      await expect(create(true).settle(input)).resolves.toBe('retry');
      const durableConflict=await read<typeof conflict>(db,'conflicts',getScopedConflictId(project.id,'owner-a'));
      expect(durableConflict?.localHandoff?.state).toBe(failurePhase==='conflict-delete'?'complete':undefined);
      expect(abortedDeletes).toBe(failurePhase==='conflict-delete'?1:0);
      expect(abortedQueueWrites).toBe(failurePhase==='action-delete'?1:0);
      expect(await read(db,'snapshots',project.id)).toEqual(project);
      const saved=await read<{actions:QueuedAction[]}>(db,'queues','owner-a');expect(saved?.actions[0].localHandoff?.state).toBe('complete');
      expect(isCanonicalProjectConflictHandoffAction(saved!.actions[0],'owner-a')).toBe(true);
      expect(saved?.actions[0].operationId).toBe(input.operationId);
      current=false;await expect(create(false).settle(input)).resolves.toBe('stale');
      expect((await read<{actions:QueuedAction[]}>(db,'queues','owner-a'))?.actions).toHaveLength(1);
      current=true;await expect(create(false).settle(input)).resolves.toBe('complete');
      expect(await read(db,'conflicts',getScopedConflictId(project.id,'owner-a'))).toBeUndefined();
      expect((await read<{actions:QueuedAction[]}>(db,'queues','owner-a'))?.actions).toEqual([]);
      expect(await read(db,'conflicts',getScopedConflictId(project.id,'owner-b'))).toEqual(foreign);
      expect((await read<{actions:QueuedAction[]}>(db,'queues','owner-b'))?.actions).toEqual([foreignAction]);
      expect(persistSnapshot).toHaveBeenCalledTimes(1);expect(publish).toHaveBeenCalledTimes(1);
    }finally{db.close();}
  });
});
