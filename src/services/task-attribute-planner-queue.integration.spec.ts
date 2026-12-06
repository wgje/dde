import { Injector } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../models';
import { LayoutService } from './layout.service';
import { LoggerService } from './logger.service';
import { ParkingService } from './parking.service';
import { ProjectStateService } from './project-state.service';
import { TaskAttributeService } from './task-attribute.service';
import { TaskRecordTrackingService } from './task-record-tracking.service';
import { ToastService } from './toast.service';
import { createProject, createTask, createTaskRecordTrackingSpecHarness,
  type TaskRecordTrackingSpecHarness } from './task-record-tracking.service.spec-helpers';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise,resolve};
}

describe('real planner to durable FIFO recorder chain', () => {
  let harness: TaskRecordTrackingSpecHarness | undefined;
  afterEach(() => { harness?.destroy(); harness?.restoreConsole(); harness = undefined; vi.restoreAllMocks(); });
  it.each([true, false])('composes only committed planner fields when earlier durable enqueue succeeds=%s', async firstSucceeds => {
    harness = createTaskRecordTrackingSpecHarness();
    let project = createProject({tasks:[createTask({content:'original exportable content',
      expected_minutes:25, wait_minutes:10, cognitive_load:'high'})]});
    const original = structuredClone(project);
    const state = harness.mockProjectState;
    state.activeProject.mockImplementation(()=>project);
    state.getTask.mockImplementation((id:string)=>project.tasks.find(task=>task.id===id));
    state.getProjectsWithCurrentData.mockImplementation(()=>[project]);
    state.updateProjects.mockImplementation((update:(projects:Project[])=>Project[])=>{project=update([project])[0];});
    const firstQueue = deferred<string | null>();
    harness.mockActionQueue.enqueueDurably.mockReturnValueOnce(firstQueue.promise);
    const injector = Injector.create({providers:[TaskAttributeService,
      {provide:TaskRecordTrackingService,useValue:harness.service},
      {provide:ProjectStateService,useValue:state}, {provide:LoggerService,useValue:{category:()=>harness!.mockLoggerCategory}},
      {provide:LayoutService,useValue:{detectIncomplete:()=>false}},
      {provide:ParkingService,useValue:{handleTaskStatusChange:()=>{}}},
      {provide:ToastService,useValue:harness.mockToastService},
    ]});
    const service = injector.get(TaskAttributeService);
    try {
      const first = service.updateTaskExpectedMinutesDurably(project.tasks[0].id,42);
      await vi.waitFor(()=>expect(harness!.mockActionQueue.enqueueDurably).toHaveBeenCalledTimes(1));
      const second = service.updateTaskWaitMinutesDurably(project.tasks[0].id,12);
      expect(project.tasks[0].expected_minutes).toBe(25);
      expect(state.updateProjects).not.toHaveBeenCalled();
      firstQueue.resolve(firstSucceeds ? 'first-durable-action' : null);
      await expect(first).resolves.toBe(firstSucceeds);
      await expect(second).resolves.toBe(true);
      expect(project.tasks[0]).toMatchObject({id:original.tasks[0].id,content:'original exportable content',
        expected_minutes:firstSucceeds?42:25,wait_minutes:12,cognitive_load:'high'});
      expect(original.tasks[0].expected_minutes).toBe(25);
      expect(harness.mockActionQueue.enqueueDurably).toHaveBeenCalledTimes(2);
      expect(state.updateProjects).toHaveBeenCalledTimes(firstSucceeds ? 2 : 1);
      expect(harness.mockSyncCoordinator.saveOfflineSnapshotAndWait).toHaveBeenCalled();
      const outbox = harness.mockActionQueue.enqueueDurably.mock.calls[1][0];
      expect(JSON.stringify(outbox)).toContain('original exportable content');
      expect(JSON.stringify(outbox)).toContain(project.tasks[0].id);
    } finally { (injector as Injector & {destroy():void}).destroy(); }
  });
});
