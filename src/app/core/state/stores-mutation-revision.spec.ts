import { describe, expect, it } from 'vitest';
import { ConnectionStore, ProjectStore, TaskStore } from './stores';
import type { Connection, Project, Task } from '../../../models';

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    content: `content-${id}`,
    stage: 1,
    parentId: null,
    order: 0,
    rank: 0,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: '2026-07-15T00:00:00.000Z',
    updatedAt: '2026-07-15T00:00:00.000Z',
    displayId: '1',
    ...overrides,
  };
}

function connection(id: string, overrides: Partial<Connection> = {}): Connection {
  return {
    id,
    source: 'task-1',
    target: 'task-2',
    updatedAt: '2026-07-15T00:00:00.000Z',
    ...overrides,
  };
}

function project(id: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: `Project ${id}`,
    description: '',
    createdDate: '2026-07-15T00:00:00.000Z',
    updatedAt: '2026-07-15T00:00:00.000Z',
    tasks: [],
    connections: [],
    ...overrides,
  };
}

describe('store mutationRevision', () => {
  it('tracks TaskStore entity, ownership, bulk, removal and clear writes while skipping exact no-ops', () => {
    const store = new TaskStore();
    const original = task('task-1');
    expect(store.mutationRevision).toBe(0);

    store.setTask(original, 'project-a');
    expect(store.mutationRevision).toBe(1);

    store.setTask({ ...original }, 'project-a');
    expect(store.mutationRevision).toBe(1);

    store.bulkSetTasks([original], 'project-a');
    expect(store.mutationRevision).toBe(1);

    // Ownership-only bulk update: entity revision is unchanged, project changes.
    store.bulkSetTasks([original], 'project-b');
    expect(store.getTaskProjectId(original.id)).toBe('project-b');
    expect(store.mutationRevision).toBe(2);

    store.bulkSetTasks([original], 'project-b');
    expect(store.mutationRevision).toBe(2);

    store.removeTask(original.id, 'project-b');
    expect(store.mutationRevision).toBe(3);
    store.removeTask(original.id, 'project-b');
    expect(store.mutationRevision).toBe(3);

    const setTasksBatch = [task('task-2'), task('task-3')];
    store.setTasks(setTasksBatch, 'project-a');
    expect(store.mutationRevision).toBe(4);
    store.setTasks(setTasksBatch, 'project-a');
    expect(store.mutationRevision).toBe(4);

    store.bulkRemoveTasks(['task-2', 'task-3'], 'project-a');
    expect(store.mutationRevision).toBe(5);
    store.bulkRemoveTasks(['task-2', 'task-3'], 'project-a');
    expect(store.mutationRevision).toBe(5);

    const multiProjectEntries = [
      { projectId: 'project-a', tasks: [task('task-4')] },
    ];
    store.setTasksForMultipleProjects(multiProjectEntries);
    expect(store.mutationRevision).toBe(6);
    store.setTasksForMultipleProjects(multiProjectEntries);
    expect(store.mutationRevision).toBe(6);

    store.clearProject('project-a');
    expect(store.mutationRevision).toBe(7);

    store.setTasksForMultipleProjects([
      { projectId: 'project-a', tasks: [task('task-5')] },
      { projectId: 'project-b', tasks: [task('task-6')] },
    ]);
    expect(store.mutationRevision).toBe(8);

    store.clearProjectsExcept(new Set(['project-a']));
    expect(store.getTask('task-6')).toBeUndefined();
    expect(store.mutationRevision).toBe(9);

    store.clear();
    expect(store.mutationRevision).toBe(10);
  });

  it('advances TaskStore mutationRevision across ABA restoreState and empty clear', () => {
    const store = new TaskStore();
    const original = task('task-1');
    const updated = { ...original, title: 'updated', updatedAt: '2026-07-15T00:01:00.000Z' };

    store.setTask(original, 'project-a');
    const snapshot = store.captureState();
    store.setTask(updated, 'project-a');
    expect(store.mutationRevision).toBe(2);

    store.restoreState(snapshot);
    expect(store.getTask(original.id)?.title).toBe(original.title);
    expect(store.mutationRevision).toBe(3);

    store.restoreState(snapshot);
    expect(store.mutationRevision).toBe(4);

    store.clear();
    const afterClear = store.mutationRevision;
    store.clear();
    expect(store.mutationRevision).toBeGreaterThan(afterClear);
  });

  it('tracks ConnectionStore entity, ownership, bulk, removal and clear writes while skipping exact no-ops', () => {
    const store = new ConnectionStore();
    const original = connection('connection-1');
    expect(store.mutationRevision).toBe(0);

    store.setConnection(original, 'project-a');
    expect(store.mutationRevision).toBe(1);

    store.setConnection({ ...original }, 'project-a');
    expect(store.mutationRevision).toBe(1);

    store.bulkSetConnections([original], 'project-a');
    expect(store.mutationRevision).toBe(1);

    store.bulkSetConnections([original], 'project-b');
    expect(store.getConnectionProjectId(original.id)).toBe('project-b');
    expect(store.mutationRevision).toBe(2);

    store.bulkSetConnections([original], 'project-b');
    expect(store.mutationRevision).toBe(2);

    store.removeConnection(original.id, 'project-b');
    expect(store.mutationRevision).toBe(3);
    store.removeConnection(original.id, 'project-b');
    expect(store.mutationRevision).toBe(3);

    const setConnectionsBatch = [connection('connection-2'), connection('connection-3')];
    store.setConnections(setConnectionsBatch, 'project-a');
    expect(store.mutationRevision).toBe(4);
    store.setConnections(setConnectionsBatch, 'project-a');
    expect(store.mutationRevision).toBe(4);

    store.bulkRemoveConnections(['connection-2', 'connection-3'], 'project-a');
    expect(store.mutationRevision).toBe(5);
    store.bulkRemoveConnections(['connection-2', 'connection-3'], 'project-a');
    expect(store.mutationRevision).toBe(5);

    const multiProjectEntries = [
      { projectId: 'project-a', connections: [connection('connection-4')] },
    ];
    store.setConnectionsForMultipleProjects(multiProjectEntries);
    expect(store.mutationRevision).toBe(6);
    store.setConnectionsForMultipleProjects(multiProjectEntries);
    expect(store.mutationRevision).toBe(6);

    store.clearProject('project-a');
    expect(store.mutationRevision).toBe(7);

    store.setConnectionsForMultipleProjects([
      { projectId: 'project-a', connections: [connection('connection-5')] },
      { projectId: 'project-b', connections: [connection('connection-6')] },
    ]);
    expect(store.mutationRevision).toBe(8);

    store.clearProjectsExcept(new Set(['project-a']));
    expect(store.getConnection('connection-6')).toBeUndefined();
    expect(store.mutationRevision).toBe(9);

    store.clear();
    expect(store.mutationRevision).toBe(10);
  });

  it('advances ConnectionStore mutationRevision across ABA restoreState and empty clear', () => {
    const store = new ConnectionStore();
    const original = connection('connection-1');
    const updated = { ...original, description: 'updated', updatedAt: '2026-07-15T00:01:00.000Z' };

    store.setConnection(original, 'project-a');
    const snapshot = store.captureState();
    store.setConnection(updated, 'project-a');
    expect(store.mutationRevision).toBe(2);

    store.restoreState(snapshot);
    expect(store.getConnection(original.id)).toEqual(original);
    expect(store.mutationRevision).toBe(3);

    store.restoreState(snapshot);
    expect(store.mutationRevision).toBe(4);

    store.clear();
    const afterClear = store.mutationRevision;
    store.clear();
    expect(store.mutationRevision).toBeGreaterThan(afterClear);
  });

  it('tracks ProjectStore metadata and full writes while exact no-ops do not advance revision', () => {
    const store = new ProjectStore();
    const original = project('project-1');
    expect(store.mutationRevision).toBe(0);

    store.setProject(original);
    expect(store.mutationRevision).toBe(1);

    store.setProject({ ...original });
    expect(store.mutationRevision).toBe(1);

    store.bulkSetProjects([original]);
    expect(store.mutationRevision).toBe(1);

    const renamed = {
      ...original,
      name: 'Renamed project',
      updatedAt: '2026-07-15T00:01:00.000Z',
    };
    store.setProject(renamed);
    expect(store.getProject(original.id)?.name).toBe('Renamed project');
    expect(store.mutationRevision).toBe(2);

    store.bulkSetProjects([renamed]);
    expect(store.mutationRevision).toBe(2);

    const second = project('project-2');
    store.setProjects([renamed, second]);
    expect(store.mutationRevision).toBe(3);
    store.setProjects([renamed, second]);
    expect(store.mutationRevision).toBe(3);

    store.removeProject(second.id);
    expect(store.getProject(second.id)).toBeUndefined();
    expect(store.mutationRevision).toBe(4);
    store.removeProject(second.id);
    expect(store.mutationRevision).toBe(4);

    store.bulkSetProjects([project('project-3')]);
    expect(store.mutationRevision).toBe(5);

    store.bulkRemoveProjects(['project-3']);
    expect(store.mutationRevision).toBe(6);

    store.clear();
    expect(store.mutationRevision).toBe(7);
  });

  it('does not advance ProjectStore revision for activeProjectId selection-only changes', () => {
    const store = new ProjectStore();
    store.setProject(project('project-1'));
    store.setProject(project('project-2'));
    const beforeSelection = store.mutationRevision;

    store.activeProjectId.set('project-1');
    expect(store.activeProjectId()).toBe('project-1');
    expect(store.mutationRevision).toBe(beforeSelection);

    store.activeProjectId.set('project-2');
    expect(store.mutationRevision).toBe(beforeSelection);
  });

  it('advances ProjectStore mutationRevision across ABA restoreState and removal/cascade paths', () => {
    const store = new ProjectStore();
    const taskStore = new TaskStore();
    const connectionStore = new ConnectionStore();
    const original = project('project-1');
    const updated = {
      ...original,
      description: 'updated metadata',
      updatedAt: '2026-07-15T00:02:00.000Z',
    };

    store.setProject(original);
    taskStore.setTask(task('task-1'), original.id);
    connectionStore.setConnection(connection('connection-1'), original.id);
    const snapshot = store.captureState();
    store.setProject(updated);
    expect(store.mutationRevision).toBe(2);

    store.restoreState(snapshot);
    expect(store.getProject(original.id)?.description).toBe(original.description);
    expect(store.mutationRevision).toBe(3);

    store.restoreState(snapshot);
    expect(store.mutationRevision).toBe(4);

    const taskBefore = taskStore.mutationRevision;
    const connectionBefore = connectionStore.mutationRevision;
    const projectBefore = store.mutationRevision;
    store.removeProjectCascade(original.id, taskStore, connectionStore);
    expect(taskStore.mutationRevision).toBeGreaterThan(taskBefore);
    expect(connectionStore.mutationRevision).toBeGreaterThan(connectionBefore);
    expect(store.mutationRevision).toBeGreaterThan(projectBefore);
  });

  it('advances revision when empty batches first materialize project index keys', () => {
    const taskStore = new TaskStore();
    expect(taskStore.mutationRevision).toBe(0);

    taskStore.setTasks([], 'task-empty');
    expect(taskStore.captureState().tasksByProject.has('task-empty')).toBe(true);
    expect(taskStore.mutationRevision).toBe(1);

    taskStore.setTasks([], 'task-empty');
    expect(taskStore.mutationRevision).toBe(1);

    taskStore.setTasksForMultipleProjects([{ projectId: 'task-multi-empty', tasks: [] }]);
    expect(taskStore.captureState().tasksByProject.has('task-multi-empty')).toBe(true);
    expect(taskStore.mutationRevision).toBe(2);

    taskStore.setTasksForMultipleProjects([{ projectId: 'task-multi-empty', tasks: [] }]);
    expect(taskStore.mutationRevision).toBe(2);

    const connectionStore = new ConnectionStore();
    expect(connectionStore.mutationRevision).toBe(0);

    connectionStore.setConnections([], 'connection-empty');
    expect(connectionStore.captureState().connectionsByProject.has('connection-empty')).toBe(true);
    expect(connectionStore.mutationRevision).toBe(1);

    connectionStore.setConnections([], 'connection-empty');
    expect(connectionStore.mutationRevision).toBe(1);

    connectionStore.setConnectionsForMultipleProjects([
      { projectId: 'connection-multi-empty', connections: [] },
    ]);
    expect(connectionStore.captureState().connectionsByProject.has('connection-multi-empty')).toBe(true);
    expect(connectionStore.mutationRevision).toBe(2);

    connectionStore.setConnectionsForMultipleProjects([
      { projectId: 'connection-multi-empty', connections: [] },
    ]);
    expect(connectionStore.mutationRevision).toBe(2);
  });

  it('preserves unchanged task and connection references in mixed bulk updates', () => {
    const taskStore = new TaskStore();
    const stableTask = task('task-stable');
    const changedTask = task('task-changed');
    taskStore.setTasks([stableTask, changedTask], 'project-a');
    const stableTaskRef = taskStore.getTask(stableTask.id);

    taskStore.bulkSetTasks([
      { ...stableTask },
      { ...changedTask, title: 'Changed task', updatedAt: '2026-07-15T00:01:00.000Z' },
    ], 'project-a');

    expect(taskStore.getTask(stableTask.id)).toBe(stableTaskRef);
    expect(taskStore.getTask(changedTask.id)?.title).toBe('Changed task');

    const connectionStore = new ConnectionStore();
    const stableConnection = connection('connection-stable');
    const changedConnection = connection('connection-changed');
    connectionStore.setConnections([stableConnection, changedConnection], 'project-a');
    const stableConnectionRef = connectionStore.getConnection(stableConnection.id);

    connectionStore.bulkSetConnections([
      { ...stableConnection },
      { ...changedConnection, title: 'Changed connection', updatedAt: '2026-07-15T00:01:00.000Z' },
    ], 'project-a');

    expect(connectionStore.getConnection(stableConnection.id)).toBe(stableConnectionRef);
    expect(connectionStore.getConnection(changedConnection.id)?.title).toBe('Changed connection');
  });

  it('preserves sequential last-input semantics for duplicate project ids in bulkSetProjects', () => {
    const store = new ProjectStore();
    const original = project('project-1');
    store.setProject(original);
    const renamed = {
      ...original,
      name: 'Renamed duplicate',
      updatedAt: '2026-07-15T00:01:00.000Z',
    };
    const before = store.mutationRevision;

    store.bulkSetProjects([renamed, original]);

    expect(store.getProject(original.id)).toBe(original);
    expect(store.mutationRevision).toBe(before + 1);
  });

});
