import { describe, expect, it, vi } from 'vitest';
import type { Task } from '../../../../models';
import { TextTaskEditorDraftPersistenceController } from './text-task-editor-draft-persistence.controller';
import { TextTaskEditorSidecarDraftController } from './text-task-editor-sidecar-draft.controller';
import type { TextTaskEditorDraftRecord } from './text-task-editor-draft-storage';
import type { TextTaskEditorDraftStorage } from './text-task-editor-draft-storage.token';

function deferred() {
  let resolve!: (saved: boolean) => void;
  const promise = new Promise<boolean>(done => { resolve = done; });
  return { promise, resolve };
}
function harness() {
  let userId = 'user-a';
  const task: Task = { id: 'task-a', title: '', content: '', stage: 1, parentId: null,
    order: 0, rank: 0, status: 'active', x: 0, y: 0, createdDate: '', displayId: '1' };
  const drafts = new Map<string, TextTaskEditorDraftRecord>();
  const key = (scope: unknown) => JSON.stringify(scope);
  const storage: TextTaskEditorDraftStorage = {
    read: scope => drafts.get(key(scope)) ?? null,
    write: (scope, field, value) => {
      const record = drafts.get(key(scope)) ?? { ...scope, updatedAt: new Date().toISOString() };
      Object.assign(record, { [field]: structuredClone(value) }); drafts.set(key(scope), record);
    },
    clear: (scope, field) => { const record = drafts.get(key(scope)); if (record) delete record[field]; },
  };
  const state = new TextTaskEditorSidecarDraftController();
  const owner = { projectId: 'project-a', generation: 1, taskId: task.id };
  const controller = new TextTaskEditorDraftPersistenceController({
    storage, getTask: () => task, getUserId: () => userId, captureOwner: () => owner,
    isOwnerCurrent: candidate => candidate.generation === owner.generation,
    retireSidecarSaveState: () => { state.plannerSaveState.set('idle'); state.attentionSaveState.set('idle'); },
    startPlannerSave: () => state.startPlannerSave(), finishPlannerSave: saved => state.finishPlannerSave(saved),
    startAttentionSave: () => state.startAttentionSave(),
    finishAttentionSave: (sequence, saved) => state.finishAttentionSave(sequence, saved),
    areAttentionRowsEqual: (left, right) => state.areAttentionRowsEqual(left, right), markForCheck: vi.fn(),
  });
  controller.observeUserId('user-a');
  return { controller, state, task, setUser: (next: string) => { userId = next; controller.observeUserId(next); }, read: () => storage.read({userId:'user-a',projectId:'project-a',taskId:task.id}), owner };
}

describe('planning and attention completion ordering', () => {
  it('does not let an older planner completion overwrite a newer result', async () => {
    const {controller,state} = harness(); const old = deferred(); const current = deferred();
    const first = controller.submitPlanner('expectedMinutes','task-a','25',()=>old.promise);
    const second = controller.submitPlanner('expectedMinutes','task-a','42',()=>current.promise);
    current.resolve(false); await second;
    expect(state.plannerSaveState()).toBe('failed');
    old.resolve(true); await first;
    expect(state.plannerSaveState()).toBe('failed');
  });
  it.each(['planner', 'attention'] as const)('keeps an identical newer %s draft until its own acknowledgement', async kind => {
    const {controller,state,read} = harness(); const old = deferred(); const current = deferred();
    const submit = (save: () => Promise<boolean>) => kind === 'planner'
      ? controller.submitPlanner('expectedMinutes','task-a','25',save)
      : controller.submitAttention('task-a',[{id:'attention-a',text:'same draft',level:'info'}],save);
    const first = submit(()=>old.promise); const second = submit(()=>current.promise);
    old.resolve(true); await first;
    expect(kind === 'planner' ? read()?.expectedMinutes : read()?.attentionRows?.[0].text)
      .toBe(kind === 'planner' ? '25' : 'same draft');
    expect(kind === 'planner' ? state.plannerSaveState() : state.attentionSaveState()).toBe('saving');
    current.resolve(false); await second;
    expect(kind === 'planner' ? state.plannerSaveState() : state.attentionSaveState()).toBe('failed');
  });
  it('retains a failed field when another field succeeds', async () => {
    const {controller,state,read} = harness();
    await controller.submitPlanner('expectedMinutes','task-a','25',async()=>false);
    await controller.submitPlanner('waitMinutes','task-a','10',async()=>true);
    expect(state.plannerSaveState()).toBe('failed'); expect(read()?.expectedMinutes).toBe('25');
    expect(read()?.waitMinutes).toBeUndefined();
    await controller.submitPlanner('expectedMinutes','task-a','25',async()=>true);
    expect(state.plannerSaveState()).toBe('idle'); expect(read()?.expectedMinutes).toBeUndefined();
  });
  it('keeps saving while an independent field remains pending', async () => {
    const {controller,state} = harness(); const pending = deferred();
    const first = controller.submitPlanner('expectedMinutes','task-a','25',()=>pending.promise);
    await controller.submitPlanner('waitMinutes','task-a','10',async()=>true);
    expect(state.plannerSaveState()).toBe('saving'); pending.resolve(true); await first;
    expect(state.plannerSaveState()).toBe('idle');
  });

  it.each(['task', 'user', 'project-generation'] as const)('fences late acknowledgements after %s ABA and preserves recoverable drafts', async changed => {
    const {controller,state,read,task,owner,setUser} = harness(); const old = deferred(); const fresh = deferred();
    const first = controller.submitPlanner('expectedMinutes','task-a','25',()=>old.promise);
    if (changed === 'user') { setUser('user-b'); controller.readDraft(task.id); setUser('user-a'); }
    if (changed === 'task') { task.id = 'task-b'; owner.taskId = 'task-b'; controller.readDraft(task.id); task.id = 'task-a'; owner.taskId = 'task-a'; }
    if (changed === 'project-generation') { owner.generation += 1; controller.retireCurrentOwner(); }
    controller.readDraft(task.id);
    const second = controller.submitPlanner('expectedMinutes','task-a','25',()=>fresh.promise);
    old.resolve(true); await first;
    expect(state.plannerSaveState()).toBe('saving'); expect(read()?.expectedMinutes).toBe('25');
    fresh.resolve(false); await second;
    expect(state.plannerSaveState()).toBe('failed'); expect(read()?.expectedMinutes).toBe('25');
  });
});
