import { Injector, runInInjectionContext, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '../../models';
import { ProjectStateService } from '../../services/project-state.service';
import { TaskOperationAdapterService } from '../../services/task-operation-adapter.service';
import { ToastService } from '../../services/toast.service';
import { TrashModalComponent } from '../../app/shared/modals/trash-modal.component';
import type { TaskRestoreOutcome } from '../../services/task-operation-trash-adapter.controller';

function createContext() {
  const task: Task = {
    id: '00000000-0000-4000-8000-000000000101', title: '恢复目标', content: '保留正文',
    status: 'archived', stage: 1, order: 0, parentId: null, rank: 0, x: 0, y: 0,
    createdDate: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z',
    displayId: '1', deletedAt: '2026-12-06T01:00:00.000Z',
    deletedMeta: { parentId: null, stage: 1, order: 0, rank: 0, x: 0, y: 0, parkingMeta: null },
  };
  const adapter = {
    previewRestoreTask: vi.fn().mockResolvedValue({ kind: 'legacy' }),
    restoreTaskWithOutcome: vi.fn<(taskId: string, operationId?: string | null) => Promise<TaskRestoreOutcome>>()
      .mockResolvedValue({ status: 'success' }),
    updateTaskStatus: vi.fn().mockResolvedValue(true),
    permanentlyDeleteTaskWithOutcome: vi.fn().mockResolvedValue({ status: 'success' }),
    emptyTrash: vi.fn().mockResolvedValue(true),
  };
  const toast = { success: vi.fn(), warning: vi.fn() };
  const state = {
    deletedTasks: signal([task]), tasks: signal([task]),
    activeProject: vi.fn(() => ({ id: 'project-a', tasks: [task] })),
  };
  const injector = Injector.create({ providers: [
    { provide: ProjectStateService, useValue: state },
    { provide: TaskOperationAdapterService, useValue: adapter },
    { provide: ToastService, useValue: toast },
  ] });
  const component = runInInjectionContext(injector, () => new TrashModalComponent());
  let publishUi = true;
  component.projectOwner = Object.freeze({ projectId: 'project-a', generation: 1 });
  component.canPublishUi = () => publishUi;
  return { component, task, adapter, toast, state, revokeOwner: () => { publishUi = false; } };
}

describe('trash action settlement real-component regression', () => {
  it('control: a durable restore still publishes one success', async () => {
    const { component, task, adapter, toast } = createContext();
    await component.restoreTask(task);
    expect(adapter.restoreTaskWithOutcome).toHaveBeenCalledOnce();
    expect(toast.success).toHaveBeenCalledOnce();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('contains a rejected restore and reports failure without claiming success', async () => {
    const { component, task, adapter, toast } = createContext();
    adapter.restoreTaskWithOutcome.mockRejectedValueOnce(new Error('durable write rejected'));
    await expect(component.restoreTask(task)).resolves.toBeUndefined();
    expect(adapter.restoreTaskWithOutcome).toHaveBeenCalledWith(task.id, null);
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('contains a rejected unarchive and reports failure without claiming success', async () => {
    const { component, task, adapter, toast } = createContext();
    adapter.updateTaskStatus.mockRejectedValueOnce(new Error('durable write rejected'));
    await expect(component.unarchiveTask(task)).resolves.toBeUndefined();
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('does not leave an empty-trash false result silently unresolved', async () => {
    const { component, adapter, toast } = createContext();
    component.showEmptyConfirm.set(true);
    adapter.emptyTrash.mockResolvedValueOnce(false);
    await component.executeEmptyTrash();
    expect(component.showEmptyConfirm()).toBe(true);
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('settles two pending permanent-delete clicks as a single operation', async () => {
    const { component, task, adapter, toast } = createContext();
    let settle!: (outcome: { status: string }) => void;
    const pending = new Promise<{ status: string }>(resolve => { settle = resolve; });
    adapter.permanentlyDeleteTaskWithOutcome.mockImplementation(() => pending);
    component.confirmDeleteTask.set(task);
    const first = component.executePermanentDelete();
    const second = component.executePermanentDelete();
    settle({ status: 'success' });
    await Promise.all([first, second]);
    expect(adapter.permanentlyDeleteTaskWithOutcome).toHaveBeenCalledOnce();
    expect(toast.success).toHaveBeenCalledOnce();
  });

  it('contains a late rejection without publishing to a revoked owner', async () => {
    const { component, task, adapter, toast, revokeOwner } = createContext();
    let reject!: (reason: Error) => void;
    const pending = new Promise<TaskRestoreOutcome>((_resolve, fail) => { reject = fail; });
    adapter.restoreTaskWithOutcome.mockImplementation(() => pending);
    const result = component.restoreTask(task);
    await vi.waitFor(() => expect(adapter.restoreTaskWithOutcome).toHaveBeenCalledOnce());
    revokeOwner();
    reject(new Error('old-owner durable write rejected'));
    await expect(result).resolves.toBeUndefined();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });
  it('releases a failed task action so an explicit retry can succeed', async () => {
    const { component, task, adapter, toast } = createContext();
    adapter.restoreTaskWithOutcome.mockRejectedValueOnce(new Error('first write failed'));
    await expect(component.restoreTask(task)).resolves.toBeUndefined();
    await expect(component.restoreTask(task)).resolves.toBeUndefined();
    expect(adapter.restoreTaskWithOutcome).toHaveBeenCalledTimes(2);
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(toast.success).toHaveBeenCalledOnce();
  });

  it('contains an empty-trash rejection and preserves its confirmation for retry', async () => {
    const { component, adapter, toast } = createContext();
    component.showEmptyConfirm.set(true);
    adapter.emptyTrash.mockRejectedValueOnce(new Error('empty write failed'));
    await expect(component.executeEmptyTrash()).resolves.toBeUndefined();
    expect(component.showEmptyConfirm()).toBe(true);
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('does not let an old-owner completion unlock a new-owner pending action', async () => {
    const { component, task, adapter, toast } = createContext();
    let settleOld!: (value: { status: string }) => void;
    let settleNew!: (value: { status: string }) => void;
    const oldPending = new Promise<{ status: string }>(resolve => { settleOld = resolve; });
    const newPending = new Promise<{ status: string }>(resolve => { settleNew = resolve; });
    adapter.permanentlyDeleteTaskWithOutcome
      .mockImplementationOnce(() => oldPending)
      .mockImplementationOnce(() => newPending);
    component.confirmDeleteTask.set(task);
    const oldAction = component.executePermanentDelete();
    component.projectOwner = Object.freeze({ projectId: 'project-a', generation: 2 });
    component.canPublishUi = () => true;
    component.confirmDeleteTask.set(task);
    const newAction = component.executePermanentDelete();
    const dispatchedWhileOldPending = adapter.permanentlyDeleteTaskWithOutcome.mock.calls.length;
    settleOld({ status: 'success' });
    await oldAction;
    expect(component.confirmDeleteTask()).toBe(task);
    expect(toast.success).not.toHaveBeenCalled();
    const duplicate = component.executePermanentDelete();
    expect(adapter.permanentlyDeleteTaskWithOutcome).toHaveBeenCalledTimes(2);
    settleNew({ status: 'success' });
    await Promise.all([newAction, duplicate]);
    expect(dispatchedWhileOldPending).toBe(2);
    expect(toast.success).toHaveBeenCalledOnce();
    expect(component.confirmDeleteTask()).toBeNull();
  });

  it('does not close a new-owner empty-trash confirmation after an old success', async () => {
    const { component, adapter, toast } = createContext();
    let settle!: (value: boolean) => void;
    adapter.emptyTrash.mockImplementationOnce(() => new Promise<boolean>(resolve => { settle = resolve; }));
    component.showEmptyConfirm.set(true);
    const oldAction = component.executeEmptyTrash();
    component.projectOwner = Object.freeze({ projectId: 'project-a', generation: 2 });
    component.canPublishUi = () => true;
    component.showEmptyConfirm.set(true);
    settle(true);
    await oldAction;
    expect(component.showEmptyConfirm()).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });
  it('does not dismiss a later confirmation for another task in the same owner', async () => {
    const { component, task, adapter, toast, state } = createContext();
    const other = { ...task, id: '00000000-0000-4000-8000-000000000102', title: '另一个任务' };
    state.activeProject.mockReturnValue({ id: 'project-a', tasks: [task, other] });
    let settle!: (value: { status: string }) => void;
    adapter.permanentlyDeleteTaskWithOutcome.mockImplementationOnce(
      () => new Promise<{ status: string }>(resolve => { settle = resolve; }),
    );
    component.confirmDeleteTask.set(task);
    const action = component.executePermanentDelete();
    component.confirmPermanentDelete(other);
    settle({ status: 'success' });
    await action;
    expect(toast.success).toHaveBeenCalledOnce();
    expect(component.confirmDeleteTask()).toBe(other);
  });

  it('does not dispatch a conflicting permanent delete while the same task restore is pending', async () => {
    const { component, task, adapter } = createContext();
    let settle!: (value: TaskRestoreOutcome) => void;
    adapter.restoreTaskWithOutcome.mockImplementationOnce(() => new Promise<TaskRestoreOutcome>(resolve => { settle = resolve; }));
    const restoring = component.restoreTask(task);
    await vi.waitFor(() => expect(adapter.restoreTaskWithOutcome).toHaveBeenCalledOnce());
    component.confirmDeleteTask.set(task);
    const deleting = component.executePermanentDelete();
    settle({ status: 'operation-failure' });
    await Promise.all([restoring, deleting]);
    expect(adapter.restoreTaskWithOutcome).toHaveBeenCalledOnce();
    expect(adapter.permanentlyDeleteTaskWithOutcome).not.toHaveBeenCalled();
    expect(component.confirmDeleteTask()).toBe(task);
  });
});
