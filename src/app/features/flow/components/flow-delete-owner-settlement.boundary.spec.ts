import { describe, expect, it } from 'vitest';
import { FlowTaskDetailOwnerTracker } from './flow-view-task-detail-persistence.controller';
function setup() {
 let taskId: string | null = 'task-a';
 let projectId: string | null = 'project-a';
 const tracker = new FlowTaskDetailOwnerTracker({activeProjectId:()=>projectId,activeTaskId:()=>taskId,isTaskCurrent:id=>id===taskId,retire:()=>{}});
 let complete!: (value: boolean) => void;
 const deferred = new Promise<boolean>(resolve=>{complete=resolve;});
 return {tracker,deferred,complete,setTask:(id:string|null)=>{taskId=id;tracker.sync();},setProject:(id:string)=>{projectId=id;tracker.sync();}};
}
describe('delete settlement ownership boundary',()=>{
 it('does not clear a newly selected task when a prior delete finishes',async()=>{
  const s=setup();const owner=s.tracker.captureOwner();const pending=s.tracker.runTaskDeletion(owner,()=>s.deferred);
  s.setTask('task-b');s.complete(true);expect(await pending).toBe(false);
 });
 it('settles a successful delete when the same task still exists as a tombstone',async()=>{
  const s=setup();const owner=s.tracker.captureOwner();const pending=s.tracker.runTaskDeletion(owner,()=>s.deferred);
  s.complete(true);expect(await pending).toBe(true);
 });
 it('does not settle after a project A-B-A switch',async()=>{
  const s=setup();const owner=s.tracker.captureOwner();const pending=s.tracker.runTaskDeletion(owner,()=>s.deferred);
  s.setProject('project-b');s.setProject('project-a');s.setTask(null);s.complete(true);expect(await pending).toBe(false);
 });
});
