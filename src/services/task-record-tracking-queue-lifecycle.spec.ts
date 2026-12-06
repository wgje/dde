import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../models';
import { createProject, createTask, createTaskRecordTrackingSpecHarness,
  type TaskRecordTrackingSpecHarness } from './task-record-tracking.service.spec-helpers';

function deferred<T>() {
  let resolve!: (value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};
}

describe('durable task recorder queue lifecycle',()=>{
  let h:TaskRecordTrackingSpecHarness;
  let project:Project;
  const append=(text:string)=>(current:Project):Project=>({...current,
    tasks:current.tasks.map(task=>({...task,title:task.title+text}))});
  const tail=()=> (h.service as unknown as {recordUpdateTail:Promise<unknown>|null}).recordUpdateTail;
  beforeEach(()=>{
    h=createTaskRecordTrackingSpecHarness();project=createProject({tasks:[createTask({title:'base'})]});
    h.mockProjectState.activeProject.mockImplementation(()=>project);
    h.mockProjectState.getProjectWithCurrentData.mockImplementation((id:string)=>project.id===id?project:undefined);
    h.mockProjectState.getProjectsWithCurrentData.mockImplementation(()=>[project]);
    h.mockProjectState.updateProjects.mockImplementation((update:(items:Project[])=>Project[])=>{project=update([project])[0];});
  });
  afterEach(()=>{h.destroy();h.restoreConsole();vi.restoreAllMocks();});

  it.each([true,false])('releases its exact tail after durable result=%s and starts a fresh queue',async saved=>{
    h.mockActionQueue.enqueueDurably.mockResolvedValueOnce(saved?'action':null);
    await expect(h.service.recordAndUpdateDurably(append(' first'))).resolves.toBe(saved);
    await Promise.resolve();await Promise.resolve();
    expect(tail()).toBeNull();
    await expect(h.service.recordAndUpdateDurably(append(' next'))).resolves.toBe(true);
    expect(project.tasks[0].title).toBe(saved?'base first next':'base next');
  });
  it('holds the latest tail while predecessors finish and releases only after the last action',async()=>{
    const firstGate=deferred<string>();const secondGate=deferred<string>();
    h.mockActionQueue.enqueueDurably.mockReturnValueOnce(firstGate.promise).mockReturnValueOnce(secondGate.promise);
    const first=h.service.recordAndUpdateDurably(append(' first'));
    const second=h.service.recordAndUpdateDurably(append(' second'));
    const latestTail=tail();expect(latestTail).not.toBeNull();
    firstGate.resolve('first-action');await first;
    expect(tail()).toBe(latestTail);
    await vi.waitFor(()=>expect(h.mockActionQueue.enqueueDurably).toHaveBeenCalledTimes(2));
    expect(tail()).toBe(latestTail);secondGate.resolve('second-action');await second;
    await Promise.resolve();await Promise.resolve();expect(tail()).toBeNull();
    expect(project.tasks[0].title).toBe('base first second');
  });
  it('preserves caller rejection while allowing the next action to run and drain',async()=>{
    const failure=new Error('synthetic mutator failure');
    const first=h.service.recordAndUpdateDurably(()=>{throw failure;});
    const firstAssertion=expect(first).rejects.toBe(failure);
    const second=h.service.recordAndUpdateDurably(append(' recovered'));
    await firstAssertion;await expect(second).resolves.toBe(true);
    await Promise.resolve();await Promise.resolve();expect(tail()).toBeNull();
    expect(project.tasks[0].title).toBe('base recovered');
  });
  it('queues a reentrant request behind the running callback instead of skipping it',async()=>{
    let nested:Promise<boolean>|undefined;
    const outer=h.service.recordAndUpdateDurably(current=>{
      nested=h.service.recordAndUpdateDurably(append(' nested'));
      return append(' outer')(current);
    });
    await expect(outer).resolves.toBe(true);expect(nested).toBeDefined();
    await expect(nested).resolves.toBe(true);
    expect(project.tasks[0].title).toBe('base outer nested');
  });
  it('refuses new mutations after recorder destruction instead of publishing with a new generation',async()=>{
    h.destroy();const mutator=vi.fn(append(' invalid'));
    await expect(h.service.recordAndUpdateDurably(mutator)).resolves.toBe(false);
    expect(mutator).not.toHaveBeenCalled();expect(h.mockActionQueue.enqueueDurably).not.toHaveBeenCalled();
  });

  it('keeps a fresh owner behind the old in-flight writer, skips old queued work and then drains',async()=>{
    const gate=deferred<string>();h.mockActionQueue.enqueueDurably.mockReturnValueOnce(gate.promise);
    const old=h.service.recordAndUpdateDurably(append(' old'));
    const retired=vi.fn(append(' retired'));const queued=h.service.recordAndUpdateDurably(retired);
    await vi.waitFor(()=>expect(h.mockActionQueue.enqueueDurably).toHaveBeenCalledTimes(1));
    h.sessionRuntimeReset.resetAll('owner-change');
    h.mockAuthService.currentUserId.mockReturnValue('new-owner');
    const fresh=h.service.recordAndUpdateDurably(append(' fresh'));
    expect(h.mockActionQueue.enqueueDurably).toHaveBeenCalledTimes(1);
    gate.resolve('old-owner-durable-action');
    await expect(old).resolves.toBe(false);await expect(queued).resolves.toBe(false);
    await expect(fresh).resolves.toBe(true);
    expect(retired).not.toHaveBeenCalled();expect(project.tasks[0].title).toBe('base fresh');
    expect(h.mockActionQueue.enqueueDurably).toHaveBeenCalledTimes(2);
    const action=h.mockActionQueue.enqueueDurably.mock.calls[1][0];
    expect(action.payload.sourceUserId).toBe('new-owner');
    await Promise.resolve();expect(tail()).toBeNull();
  });
  it('invalidates both running and waiting writes when destroyed and releases after the old IO finishes',async()=>{
    const gate=deferred<string>();h.mockActionQueue.enqueueDurably.mockReturnValueOnce(gate.promise);
    const first=h.service.recordAndUpdateDurably(append(' old'));
    const waiting=vi.fn(append(' waiting'));const second=h.service.recordAndUpdateDurably(waiting);
    h.destroy();gate.resolve('durable-before-destroy');
    await expect(first).resolves.toBe(false);await expect(second).resolves.toBe(false);
    expect(waiting).not.toHaveBeenCalled();expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled();
    await Promise.resolve();expect(tail()).toBeNull();
  });

  it('drains a mixed burst in FIFO order with no dropped or overlapping mutations',async()=>{
    let active=0;let peak=0;const visits:number[]=[];const expected:number[]=[];
    const results:Array<Promise<boolean>>=[];
    for(let index=0;index<64;index++){
      if(index%7!==0)expected.push(index);
      results.push(h.service.recordAndUpdateDurably(current=>{
        active++;peak=Math.max(peak,active);visits.push(index);
        try{
          if(index%7===0)throw new Error(`synthetic-${index}`);
          return {...current,tasks:current.tasks.map(task=>({...task,title:task.title+`|${index}`}))};
        }finally{active--;}
      }));
    }
    const settled=await Promise.allSettled(results);
    expect(visits).toEqual(Array.from({length:64},(_,index)=>index));expect(peak).toBe(1);
    expect(settled.filter(result=>result.status==='rejected')).toHaveLength(10);
    expect(settled.filter(result=>result.status==='fulfilled')).toHaveLength(54);
    expect(project.tasks[0].title).toBe('base'+expected.map(index=>`|${index}`).join(''));
    expect(h.mockActionQueue.enqueueDurably).toHaveBeenCalledTimes(54);
    await Promise.resolve();expect(tail()).toBeNull();
  });
});
