import { Injector } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project, TaskAttentionDraftItem } from '../models';
import { LayoutService } from './layout.service';
import { LoggerService } from './logger.service';
import { ParkingService } from './parking.service';
import { ProjectStateService } from './project-state.service';
import { TaskAttributeService } from './task-attribute.service';
import { TaskRecordTrackingService } from './task-record-tracking.service';
import { buildDataSafetyExportPackage, buildLastWriteExplain, buildReplayPlan, validateDataSafetyExportPackage,
  type DataSafetyEntityRecord, type DataSafetyQueuedAction } from './data-safety-package';
import { restoreDataSafetyPackage } from './data-safety-restore';
import { ToastService } from './toast.service';
import { createProject, createTask, createTaskRecordTrackingSpecHarness,
  type TaskRecordTrackingSpecHarness } from './task-record-tracking.service.spec-helpers';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};
}

describe('attention to durable FIFO recorder chain',()=>{
  let harness:TaskRecordTrackingSpecHarness|undefined;
  afterEach(()=>{harness?.destroy();harness?.restoreConsole();harness=undefined;vi.restoreAllMocks();});
  it.each([true,false])('keeps execution metadata and replayable payloads when prior enqueue succeeds=%s',async firstSucceeds=>{
    harness=createTaskRecordTrackingSpecHarness();
    const existingCreatedAt='2026-06-01T00:00:00.000Z';
    let project=createProject({tasks:[createTask({content:'keep exportable content',expected_minutes:42,wait_minutes:12,
      attentionMeta:{pinned:false,items:[{id:'attention-a',text:'before',level:'info',done:false,
        createdAt:existingCreatedAt,updatedAt:existingCreatedAt}]}})]});
    const original=structuredClone(project);const state=harness.mockProjectState;
    state.activeProject.mockImplementation(()=>project);
    state.getTask.mockImplementation((id:string)=>project.tasks.find(task=>task.id===id));
    state.getProjectsWithCurrentData.mockImplementation(()=>[project]);
    state.updateProjects.mockImplementation((update:(projects:Project[])=>Project[])=>{project=update([project])[0];});
    const firstQueue=deferred<string|null>();harness.mockActionQueue.enqueueDurably.mockReturnValueOnce(firstQueue.promise);
    const injector=Injector.create({providers:[TaskAttributeService,{provide:TaskRecordTrackingService,useValue:harness.service},
      {provide:ProjectStateService,useValue:state},{provide:LoggerService,useValue:{category:()=>harness!.mockLoggerCategory}},
      {provide:LayoutService,useValue:{detectIncomplete:()=>false}},
      {provide:ParkingService,useValue:{handleTaskStatusChange:()=>{}}},{provide:ToastService,useValue:harness.mockToastService}]});
    const service=injector.get(TaskAttributeService);
    try{
      const first=harness.service.recordAndUpdateDurably(current=>({...current,tasks:current.tasks.map(task=>({...task,
        attentionMeta:{...task.attentionMeta!,pinned:true}}))}),{updateType:'content'});
      await vi.waitFor(()=>expect(harness!.mockActionQueue.enqueueDurably).toHaveBeenCalledTimes(1));
      const requested:TaskAttentionDraftItem[]=[{id:'attention-a',text:'after',level:'warning',createdAt:'1900-01-01T00:00:00Z'},
        {text:'new row',level:'blocker'}];
      const second=service.updateTaskAttentionItemsDurably(project.tasks[0].id,requested);
      requested[0].text='mutated after enqueue';requested.push({text:'not requested'});
      expect(project).toEqual(original);expect(state.updateProjects).not.toHaveBeenCalled();
      firstQueue.resolve(firstSucceeds?'pinned-durable-action':null);
      await expect(first).resolves.toBe(firstSucceeds);await expect(second).resolves.toBe(true);
      const task=project.tasks[0];
      expect(task.attentionMeta?.pinned).toBe(firstSucceeds);
      expect(task.attentionMeta?.items[0]).toMatchObject({id:'attention-a',text:'after',createdAt:existingCreatedAt});
      expect(task.attentionMeta?.items).toHaveLength(2);
      expect(task.attentionMeta?.items[1].id).toMatch(/^[a-f0-9-]{36}$/i);
      expect(task).toMatchObject({id:original.tasks[0].id,content:'keep exportable content',expected_minutes:42,wait_minutes:12});
      expect(harness.mockActionQueue.enqueueDurably).toHaveBeenCalledTimes(2);
      expect(state.updateProjects).toHaveBeenCalledTimes(firstSucceeds?2:1);
      const action=harness.mockActionQueue.enqueueDurably.mock.calls[1][0];
      const replay=JSON.parse(JSON.stringify(action));
      expect(replay.entityId).toBe(task.id);
      expect(replay.payload.task.attentionMeta).toEqual(task.attentionMeta);
      expect(replay.payload.task.content).toBe('keep exportable content');
      expect(harness.mockSyncCoordinator.saveOfflineSnapshotAndWait).toHaveBeenCalled();
      const operationId=crypto.randomUUID();const committedAt=Date.now();
      const queued:DataSafetyQueuedAction={...replay,id:crypto.randomUUID(),operationId,timestamp:committedAt,retryCount:0};
      const cursor={key:`project:test-user:${project.id}`,cursor:{id:task.id,updatedAt:task.updatedAt,entityType:'task'}};
      const explain=buildLastWriteExplain({operationId,sourceUserId:'test-user',entityType:'task',entityId:task.id,
        operation:'update',localTimestamp:committedAt,updatedAtBaseline:original.tasks[0].updatedAt??null,
        enteredRetryQueue:false,retryCount:0,rpcResult:{status:'unknown'},lastSyncTimeBefore:null,lastSyncTimeAfter:null});
      const exported=buildDataSafetyExportPackage({exportedAt:new Date().toISOString(),ownerUserId:'test-user',
        app:{appVersion:'test',syncProtocolVersion:1,deploymentEpoch:0},
        localData:{projects:[{id:project.id,name:project.name}],tasks:[{...task,projectId:project.id}],
          connections:[],syncCursors:[cursor]},
        localState:{retryQueue:[],actionQueue:[queued],deadLetters:[],conflicts:[],taskTombstones:{},connectionTombstones:[]},
        syncSnapshot:{syncState:{lastSyncTime:null,pendingCount:1},projectCursors:[],
          queueCounts:{retryQueue:0,actionQueue:1,deadLetters:0}},lastWriteExplain:explain});
      const transported=JSON.parse(JSON.stringify(exported));
      expect(validateDataSafetyExportPackage(transported)).toEqual({valid:true,errors:[]});
      expect(buildReplayPlan(transported)).toEqual(transported.replayPlan);
      expect(transported.replayPlan.steps).toEqual(expect.arrayContaining([expect.objectContaining({operationId,entityId:task.id})]));
      const restoredRows=new Map<string,unknown>();const restoredState=new Map<string,unknown>();
      const restored=await restoreDataSafetyPackage(transported,{current:{projects:[],tasks:[],connections:[],syncCursors:[]},
        put:async(store,id,value)=>{restoredRows.set(`${store}:${id}`,structuredClone(value));},
        saveState:async(key,value)=>{restoredState.set(key,structuredClone(value));}});
      expect(restored.success).toBe(true);expect(restored.plan.idRemappingRequired).toBe(false);
      expect((restoredRows.get(`tasks:${task.id}`) as DataSafetyEntityRecord).attentionMeta).toEqual(task.attentionMeta);
      expect(restoredRows.get(`syncCursors:${cursor.key}`)).toEqual(cursor);
      expect(restoredState.get('actionQueue')).toEqual([queued]);expect(restoredState.get('lastWriteExplain')).toEqual(explain);

    }finally{(injector as Injector&{destroy():void}).destroy();}
  });
});
