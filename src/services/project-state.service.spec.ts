/**
 * ProjectStateService 单元测试 (Vitest + Injector 隔离模式)
 * 
 * 测试覆盖：
 * 1. taskConnectionsMap - 连接关系缓存计算
 * 2. getTaskConnections - O(1) 查找
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { ProjectStateService, TaskConnectionInfo } from './project-state.service';
import { Task, Project, Connection } from '../models';
import { LayoutService } from './layout.service';
import { UiStateService } from './ui-state.service';
import { TaskStore, ProjectStore, ConnectionStore } from '../app/core/state/stores';

// ========== 辅助函数 ==========

const createTask = (overrides: Partial<Task> = {}): Task => ({
  id: crypto.randomUUID(),
  title: '测试任务',
  content: '',
  stage: 1,
  parentId: null,
  order: 1,
  rank: 1000,
  status: 'active',
  x: 0,
  y: 0,
  createdDate: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  displayId: '1',
  hasIncompleteTask: false,
  ...overrides,
});

const createConnection = (source: string, target: string, description?: string): Connection => ({
  id: crypto.randomUUID(),
  source,
  target,
  description,
});

const createProject = (overrides: Partial<Project> = {}): Project => ({
  id: 'proj-1',
  name: '测试项目',
  description: '',
  createdDate: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  tasks: [],
  connections: [],
  version: 1,
  ...overrides,
});

// ========== Mock 服务 ==========

let mockProjectsSignal = signal<Project[]>([]);
let mockActiveProjectIdSignal = signal<string | null>(null);
let mockTasksMap = new Map<string, Task>();
let mockConnectionsMap = new Map<string, Connection>();

const mockTaskStore = {
  getTasksByProject: vi.fn((projectId: string) => {
    const project = mockProjectsSignal().find(p => p.id === projectId);
    return project?.tasks || [];
  }),
  getTask: vi.fn((id: string) => mockTasksMap.get(id)),
  setTasks: vi.fn(),
  clear: vi.fn(),
};

const mockProjectStore = {
  projects: () => mockProjectsSignal(),
  activeProjectId: mockActiveProjectIdSignal,
  getProject: vi.fn((id: string) => mockProjectsSignal().find(project => project.id === id)),
  activeProject: () => {
    const id = mockActiveProjectIdSignal();
    return mockProjectsSignal().find(p => p.id === id) || null;
  },
  setProjects: vi.fn((projects: Project[]) => {
    mockProjectsSignal.set(projects);
  }),
  clear: vi.fn(),
};

const mockConnectionStore = {
  getConnectionsByProject: vi.fn((projectId: string) => {
    const project = mockProjectsSignal().find(item => item.id === projectId);
    return project?.connections || [];
  }),
  getConnection: vi.fn((id: string) => mockConnectionsMap.get(id)),
  setConnections: vi.fn(),
  clear: vi.fn(),
};

const mockLayoutService = {};
const mockUiStateService = {
  filterMode: vi.fn(() => 'all'),
};

describe('ProjectStateService - taskConnectionsMap', () => {
  let service: ProjectStateService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTasksMap.clear();
    mockConnectionsMap.clear();
    mockProjectsSignal.set([]);
    mockActiveProjectIdSignal.set(null);
    
    const injector = Injector.create({
      providers: [
        { provide: TaskStore, useValue: mockTaskStore },
        { provide: ProjectStore, useValue: mockProjectStore },
        { provide: ConnectionStore, useValue: mockConnectionStore },
        { provide: LayoutService, useValue: mockLayoutService },
        { provide: UiStateService, useValue: mockUiStateService },
      ],
    });

    service = runInInjectionContext(injector, () => new ProjectStateService());
  });

  it('publishes activeProjectId as read-only state', () => {
    expect(service.activeProjectId()).toBeNull();
    expect('set' in service.activeProjectId).toBe(false);
  });

  it('runs registered project-owner retirement synchronously before a real project change', () => {
    mockActiveProjectIdSignal.set('project-a');
    const observed: { nextId: string | null; previousId: string | null; visibleId: string | null }[] = [];
    service.registerBeforeActiveProjectChange((previousId, nextId) => {
      observed.push({ previousId, nextId, visibleId: service.activeProjectId() });
    });

    service.setActiveProjectId('project-b');

    expect(observed).toEqual([{ previousId: 'project-a', nextId: 'project-b', visibleId: 'project-a' }]);
    expect(service.activeProjectId()).toBe('project-b');
  });

  it('preserves duplicate owners and supports listener retirement', () => {
    mockActiveProjectIdSignal.set('project-a');
    const listener = vi.fn();
    const unregister = service.registerBeforeActiveProjectChange(listener);

    service.setActiveProjectId('project-a');
    expect(listener).not.toHaveBeenCalled();

    unregister();
    service.setActiveProjectId('project-b');
    expect(listener).not.toHaveBeenCalled();
  });

  it('invalidates captured owners before publishing a real project change', () => {
    service.setActiveProjectId('project-a');
    const ownerA = service.captureActiveProjectOwner();
    service.setActiveProjectId('project-a');
    expect(service.isActiveProjectOwnerCurrent(ownerA)).toBe(true);

    let retiredBeforePublish = false;
    service.registerBeforeActiveProjectChange(() => {
      retiredBeforePublish ||= !service.isActiveProjectOwnerCurrent(ownerA)
        && service.activeProjectId() === 'project-a';
    });
    service.setActiveProjectId('project-b');
    service.setActiveProjectId('project-a');

    expect(retiredBeforePublish).toBe(true);
    expect(service.isActiveProjectOwnerCurrent(ownerA)).toBe(false);
    expect(service.isActiveProjectOwnerCurrent(service.captureActiveProjectOwner())).toBe(true);
  });

  it('should return empty Map when no active project', () => {
    mockActiveProjectIdSignal.set(null);
    
    const result = service.taskConnectionsMap();
    
    expect(result.size).toBe(0);
  });

  it('should return empty TaskConnectionInfo for non-existent task', () => {
    const project = createProject({ id: 'proj-1', tasks: [], connections: [] });
    mockProjectsSignal.set([project]);
    mockActiveProjectIdSignal.set('proj-1');
    
    const result = service.getTaskConnections('non-existent-id');
    
    expect(result).toEqual({ outgoing: [], incoming: [] });
  });

  it('should correctly compute outgoing connections', () => {
    const task1 = createTask({ id: 'task-1', title: 'Task 1' });
    const task2 = createTask({ id: 'task-2', title: 'Task 2' });
    const conn = createConnection('task-1', 'task-2', '依赖关系');
    
    const project = createProject({
      id: 'proj-1',
      tasks: [task1, task2],
      connections: [conn],
    });
    mockProjectsSignal.set([project]);
    mockActiveProjectIdSignal.set('proj-1');
    
    const result = service.getTaskConnections('task-1');
    
    expect(result.outgoing).toHaveLength(1);
    expect(result.outgoing[0].targetId).toBe('task-2');
    expect(result.outgoing[0].targetTask?.title).toBe('Task 2');
    expect(result.outgoing[0].description).toBe('依赖关系');
    expect(result.incoming).toHaveLength(0);
  });

  it('should correctly compute incoming connections', () => {
    const task1 = createTask({ id: 'task-1', title: 'Task 1' });
    const task2 = createTask({ id: 'task-2', title: 'Task 2' });
    const conn = createConnection('task-1', 'task-2');
    
    const project = createProject({
      id: 'proj-1',
      tasks: [task1, task2],
      connections: [conn],
    });
    mockProjectsSignal.set([project]);
    mockActiveProjectIdSignal.set('proj-1');
    
    const result = service.getTaskConnections('task-2');
    
    expect(result.incoming).toHaveLength(1);
    expect(result.incoming[0].sourceId).toBe('task-1');
    expect(result.incoming[0].sourceTask?.title).toBe('Task 1');
    expect(result.outgoing).toHaveLength(0);
  });

  it('keeps a persisted relation whose endpoints coincide with parentId', () => {
    const parentTask = createTask({ id: 'parent', title: 'Parent' });
    const childTask = createTask({ id: 'child', title: 'Child', parentId: 'parent' });
    const parentChildConn = { ...createConnection('parent', 'child'), relationKind: 'reference' as const };
    
    const project = createProject({
      id: 'proj-1',
      tasks: [parentTask, childTask],
      connections: [parentChildConn],
    });
    mockProjectsSignal.set([project]);
    mockActiveProjectIdSignal.set('proj-1');
    
    const parentResult = service.getTaskConnections('parent');
    const childResult = service.getTaskConnections('child');
    
    expect(parentResult.outgoing).toEqual([
      expect.objectContaining({ connectionId: parentChildConn.id, targetId: 'child', relationKind: 'reference' }),
    ]);
    expect(childResult.incoming).toEqual([
      expect.objectContaining({ connectionId: parentChildConn.id, sourceId: 'parent', relationKind: 'reference' }),
    ]);
  });

  it('keeps both same-endpoint business relation and a separate cross-tree relation', () => {
    const parentTask = createTask({ id: 'parent', title: 'Parent' });
    const childTask = createTask({ id: 'child', title: 'Child', parentId: 'parent' });
    const siblingTask = createTask({ id: 'sibling', title: 'Sibling' });
    
    const parentChildConn = { ...createConnection('parent', 'child'), relationKind: 'reference' as const };
    const crossConn = createConnection('child', 'sibling', '跨树依赖');
    
    const project = createProject({
      id: 'proj-1',
      tasks: [parentTask, childTask, siblingTask],
      connections: [parentChildConn, crossConn],
    });
    mockProjectsSignal.set([project]);
    mockActiveProjectIdSignal.set('proj-1');
    
    const childResult = service.getTaskConnections('child');
    
    expect(childResult.incoming).toEqual([
      expect.objectContaining({ connectionId: parentChildConn.id, sourceId: 'parent' }),
    ]);
    expect(childResult.outgoing).toHaveLength(1);
    expect(childResult.outgoing[0].targetId).toBe('sibling');
  });

  it('should handle multiple connections for same task', () => {
    const task1 = createTask({ id: 'task-1' });
    const task2 = createTask({ id: 'task-2' });
    const task3 = createTask({ id: 'task-3' });
    
    const conn1 = createConnection('task-1', 'task-2', '连接1');
    const conn2 = createConnection('task-1', 'task-3', '连接2');
    const conn3 = createConnection('task-2', 'task-1', '反向连接');
    
    const project = createProject({
      id: 'proj-1',
      tasks: [task1, task2, task3],
      connections: [conn1, conn2, conn3],
    });
    mockProjectsSignal.set([project]);
    mockActiveProjectIdSignal.set('proj-1');
    
    const result = service.getTaskConnections('task-1');
    
    expect(result.outgoing).toHaveLength(2);
    expect(result.incoming).toHaveLength(1);
    expect(result.incoming[0].sourceId).toBe('task-2');
  });

  it('should return O(1) cached result on subsequent calls', () => {
    const task1 = createTask({ id: 'task-1' });
    const task2 = createTask({ id: 'task-2' });
    const conn = createConnection('task-1', 'task-2');
    
    const project = createProject({
      id: 'proj-1',
      tasks: [task1, task2],
      connections: [conn],
    });
    mockProjectsSignal.set([project]);
    mockActiveProjectIdSignal.set('proj-1');
    
    // 多次调用应返回相同的缓存对象
    const result1 = service.getTaskConnections('task-1');
    const result2 = service.getTaskConnections('task-1');
    
    expect(result1).toBe(result2); // 同一个对象引用
  });

  it('should handle connections with missing target task gracefully', () => {
    const task1 = createTask({ id: 'task-1' });
    // task-2 不存在，但连接指向它
    const orphanConn = createConnection('task-1', 'task-2-missing');
    
    const project = createProject({
      id: 'proj-1',
      tasks: [task1],
      connections: [orphanConn],
    });
    mockProjectsSignal.set([project]);
    mockActiveProjectIdSignal.set('proj-1');
    
    const result = service.getTaskConnections('task-1');
    
    // 连接仍然应该被记录，但 targetTask 为 undefined
    expect(result.outgoing).toHaveLength(1);
    expect(result.outgoing[0].targetId).toBe('task-2-missing');
    expect(result.outgoing[0].targetTask).toBeUndefined();
  });
});

describe('ProjectStateService - taskTodoStats', () => {
  let service: ProjectStateService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTasksMap.clear();
    mockConnectionsMap.clear();
    mockProjectsSignal.set([]);
    mockActiveProjectIdSignal.set(null);
    mockUiStateService.filterMode.mockReturnValue('all');

    const injector = Injector.create({
      providers: [
        { provide: TaskStore, useValue: mockTaskStore },
        { provide: ProjectStore, useValue: mockProjectStore },
        { provide: ConnectionStore, useValue: mockConnectionStore },
        { provide: LayoutService, useValue: mockLayoutService },
        { provide: UiStateService, useValue: mockUiStateService },
      ],
    });

    service = runInInjectionContext(injector, () => new ProjectStateService());
  });

  it('should count completed and pending markdown todos while excluding code blocks', () => {
    const task = createTask({
      id: 'task-1',
      displayId: '1',
      content: '- [ ] 待处理事项\n- [x] 已完成事项\n```md\n- [ ] 代码块中的待办不计入\n```',
    });

    mockProjectsSignal.set([
      createProject({
        id: 'proj-1',
        tasks: [task],
      }),
    ]);
    mockActiveProjectIdSignal.set('proj-1');

    expect(service.taskTodoStats()).toEqual({ total: 2, completed: 1, pending: 1 });
    expect(service.unfinishedItems()).toEqual([
      {
        taskId: 'task-1',
        taskDisplayId: '1',
        todoIndex: 0,
        text: '待处理事项',
      },
    ]);
  });

  it('should keep counting todos inside completed tasks because task blocks and todo items are independent', () => {
    const completedTask = createTask({
      id: 'task-2',
      displayId: '2',
      status: 'completed',
      content: '- [ ] 复核遗留项\n- [x] 已勾选项',
    });

    mockProjectsSignal.set([
      createProject({
        id: 'proj-1',
        tasks: [completedTask],
      }),
    ]);
    mockActiveProjectIdSignal.set('proj-1');

    expect(service.taskTodoStats()).toEqual({ total: 2, completed: 1, pending: 1 });
    expect(service.unfinishedItems()).toEqual([
      {
        taskId: 'task-2',
        taskDisplayId: '2',
        todoIndex: 0,
        text: '复核遗留项',
      },
    ]);
  });

  it('should keep taskTodoStats project scoped even when unfinishedItems follows the current root filter', () => {
    const rootTask = createTask({
      id: 'task-root',
      displayId: '1',
      content: '- [ ] 根任务待办',
    });
    const siblingTask = createTask({
      id: 'task-sibling',
      displayId: '2',
      content: '- [x] 兄弟任务待办',
    });

    mockTasksMap.set(rootTask.id, rootTask);
    mockTasksMap.set(siblingTask.id, siblingTask);
    mockProjectsSignal.set([
      createProject({
        id: 'proj-1',
        tasks: [rootTask, siblingTask],
      }),
    ]);
    mockActiveProjectIdSignal.set('proj-1');
    mockUiStateService.filterMode.mockReturnValue('task-root');

    expect(service.unfinishedItems()).toEqual([
      {
        taskId: 'task-root',
        taskDisplayId: '1',
        todoIndex: 0,
        text: '根任务待办',
      },
    ]);
    expect(service.taskTodoStats()).toEqual({ total: 2, completed: 1, pending: 1 });
  });

  it('should ignore todos inside an unclosed fenced code block', () => {
    const task = createTask({
      id: 'task-3',
      displayId: '3',
      content: '- [ ] 正常待办\n```md\n- [ ] 未闭合代码块中的待办',
    });

    mockProjectsSignal.set([
      createProject({
        id: 'proj-1',
        tasks: [task],
      }),
    ]);
    mockActiveProjectIdSignal.set('proj-1');

    expect(service.taskTodoStats()).toEqual({ total: 1, completed: 0, pending: 1 });
    expect(service.unfinishedItems()).toEqual([
      {
        taskId: 'task-3',
        taskDisplayId: '3',
        todoIndex: 0,
        text: '正常待办',
      },
    ]);
  });

  it('should assign stable todoIndex values to duplicate unfinished items in the same task', () => {
    const task = createTask({
      id: 'task-4',
      displayId: '4',
      content: '- [ ] 重复事项\n- [ ] 重复事项\n- [x] 已完成事项',
    });

    mockProjectsSignal.set([
      createProject({
        id: 'proj-1',
        tasks: [task],
      }),
    ]);
    mockActiveProjectIdSignal.set('proj-1');

    expect(service.unfinishedItems()).toEqual([
      {
        taskId: 'task-4',
        taskDisplayId: '4',
        todoIndex: 0,
        text: '重复事项',
      },
      {
        taskId: 'task-4',
        taskDisplayId: '4',
        todoIndex: 1,
        text: '重复事项',
      },
    ]);
    expect(service.taskTodoStats()).toEqual({ total: 3, completed: 1, pending: 2 });
  });
});
