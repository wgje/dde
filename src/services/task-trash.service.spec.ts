/**
 * TaskTrashService 单元测试
 * 
 * 模式：Injector 隔离模式（无 TestBed 依赖）
 * 
 * 测试覆盖：
 * - 软删除任务（移动到回收站）
 * - 永久删除任务
 * - 从回收站恢复任务
 * - 清空回收站
 * - keepChildren 参数（保留子任务）
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { Injector, runInInjectionContext } from '@angular/core';
import { TaskTrashService } from './task-trash.service';
import { captureTaskStructureRecoveryReceipt } from './task-structure-recovery';
import { sanitizeProjectForExport } from './export-build.utils';
import { convertExportTaskToTask } from './import-task-conversion.helpers';
import { LoggerService } from './logger.service';
import { LayoutService } from './layout.service';
import { ParkingService } from './parking.service';
import { TombstoneService } from '../core-bridge';
import { Project, Task } from '../models';
import { ProjectStateService } from './project-state.service';
import { AuthService } from './auth.service';
import { TaskRecordTrackingService } from './task-record-tracking.service';
import { TaskStructureManifestRecoveryService } from './task-structure-manifest-recovery.service';
import type { TaskStructureRestorePlan } from './task-structure-keep-children-plan';
import { createDeferred, createProject, createTask } from './task-trash.service.spec-helpers';

function crossDeviceFixture(): {
  project: Project;
  rootId: string;
  childId: string;
  connectionId: string;
  plan: TaskStructureRestorePlan;
} {
  const rootId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const connectionId = crypto.randomUUID();
  const deletedAt = '2026-12-07T10:00:00.000Z';
  const root = createTask({
    id: rootId, parentId: null, stage: null, order: 0, rank: 10000,
    x: 0, y: 0, shortId: 'R', deletedAt, title: 'root', content: 'root body',
  });
  const child = createTask({
    id: childId, parentId: null, stage: 1, order: 1, rank: 20000,
    x: 10, y: 20, shortId: 'C', title: 'child', content: 'child body',
  });
  const project = createProject([root, child]);
  project.id = crypto.randomUUID();
  project.connections = [{
    id: connectionId, source: rootId, target: childId,
    title: 'keep relation title', description: 'keep relation description',
    deletedAt, updatedAt: deletedAt,
  }];
  const plan: TaskStructureRestorePlan = {
    version: 1, kind: 'keep-children-restore', projectId: project.id,
    deletedTaskId: rootId, operationId: crypto.randomUUID(),
    members: [
      {
        taskId: rootId,
        pre: { parentId: null, stage: null, order: 0, rank: 10000, x: 0, y: 0, shortId: 'R', deletedAt, parkingMeta: null },
        post: { parentId: null, stage: 1, order: 0, rank: 10000, x: 0, y: 0, shortId: 'R', deletedAt: null, parkingMeta: null },
      },
      {
        taskId: childId,
        pre: { parentId: null, stage: 1, order: 1, rank: 20000, x: 10, y: 20, shortId: 'C', deletedAt: null, parkingMeta: null },
        post: { parentId: rootId, stage: 2, order: 1, rank: 20000, x: 10, y: 20, shortId: 'C', deletedAt: null, parkingMeta: null },
      },
    ],
    connectionIds: [connectionId],
    connections: [{ id: connectionId, deletedAt }],
  };
  return { project, rootId, childId, connectionId, plan };
}

describe('TaskTrashService', () => {
  let service: TaskTrashService;
  let mockLogger: { category: ReturnType<typeof vi.fn> };
  let mockLayoutService: Partial<LayoutService>;
  let mockParkingService: { handleTaskSoftDelete: ReturnType<typeof vi.fn> };
  let mockTombstoneService: { clearLocalTombstones: ReturnType<typeof vi.fn> };
  let currentProject: Project | null;
  let recordAndUpdateCalls: number;
  let recordAndUpdate: ReturnType<typeof vi.fn>;
  let recordAndUpdateDurably: ReturnType<typeof vi.fn>;
  let recordAndUpdateDurablyOptions: Record<string, unknown> | undefined;
  let manifestRecovery: { loadRestorePlan: ReturnType<typeof vi.fn> };
  let ownerGeneration: number;
  let authUserId: string | null;
  let authFence: string;
  
  beforeEach(() => {
    currentProject = null;
    recordAndUpdateCalls = 0;
    recordAndUpdateDurablyOptions = undefined;
    ownerGeneration = 1;
    authUserId = null;
    authFence = 'auth:none:0';
    
    const loggerMock = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    mockLogger = {
      category: vi.fn().mockReturnValue(loggerMock),
    };
    
    // LayoutService mock - rebalance 直接返回传入的项目
    mockLayoutService = {
      rebalance: vi.fn().mockImplementation((p: Project) => p),
    };
    
    const mockProjectState = {
      activeProject: () => currentProject,
      getTask: vi.fn((taskId: string) => currentProject?.tasks.find(t => t.id === taskId) ?? null),
      captureActiveProjectOwner: () => ({ projectId: currentProject?.id ?? null, generation: ownerGeneration }),
      isActiveProjectOwnerCurrent: (owner: { projectId: string | null; generation: number }) =>
        owner.projectId === currentProject?.id && owner.generation === ownerGeneration,
    };
    
    recordAndUpdate = vi.fn((mutator: (p: Project) => Project) => {
        recordAndUpdateCalls++;
        if (currentProject) {
          currentProject = mutator(currentProject);
        }
        return Promise.resolve(true);
      });
    const mockRecorder = {
      recordAndUpdate,
      recordAndUpdateDebounced: (mutator: (p: Project) => Project) => {
        if (currentProject) {
          currentProject = mutator(currentProject);
        }
      },
      recordAndUpdateDurably: recordAndUpdateDurably = vi.fn(async (
        mutator: (p: Project) => Project,
        options: Record<string, unknown> = {},
      ) => {
        recordAndUpdateDurablyOptions = options;
        if (currentProject) {
          currentProject = mutator(currentProject);
        }
        return true;
      }),
    };
    manifestRecovery = { loadRestorePlan: vi.fn() };

    mockParkingService = {
      handleTaskSoftDelete: vi.fn(),
    };

    mockTombstoneService = {
      clearLocalTombstones: vi.fn(),
    };
    
    const injector = Injector.create({
      providers: [
        { provide: LoggerService, useValue: mockLogger },
        { provide: LayoutService, useValue: mockLayoutService },
        { provide: ProjectStateService, useValue: mockProjectState },
        { provide: TaskRecordTrackingService, useValue: mockRecorder },
        { provide: ParkingService, useValue: mockParkingService },
        { provide: TombstoneService, useValue: mockTombstoneService },
        { provide: AuthService, useValue: {
          currentUserId: () => authUserId,
          captureAuthIdentityFence: () => authFence,
        } },
        { provide: TaskStructureManifestRecoveryService, useValue: manifestRecovery },
      ],
    });
    
    service = runInInjectionContext(injector, () => new TaskTrashService());
  });
  
  describe('初始状态', () => {
    it('无活动项目时删除返回空结果', async () => {
      currentProject = null;
      const result = await service.deleteTask('task-1');
      expect(result.deletedTaskIds.size).toBe(0);
      expect(result.deletedConnectionIds).toHaveLength(0);
    });
    
    it('任务不存在时返回空结果', async () => {
      currentProject = createProject([]);
      const result = await service.deleteTask('non-existent');
      expect(result.deletedTaskIds.size).toBe(0);
    });
  });
  
  describe('软删除任务', () => {
    it('删除单个任务应设置 deletedAt', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-23T01:20:00.000Z'));

      const task = createTask({ id: 'task-1', title: 'Root Task' });
      currentProject = createProject([task]);

      try {
        const result = await service.deleteTask('task-1');

        expect(result.deletedTaskIds.has('task-1')).toBe(true);
        expect(result.deletedTaskIds.size).toBe(1);

        const deletedTask = currentProject.tasks.find(t => t.id === 'task-1');
        expect(deletedTask?.deletedAt).toBeDefined();
        expect(deletedTask?.updatedAt).toBe('2026-04-23T01:20:00.000Z');
        expect(deletedTask?.stage).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
    
    it('级联删除应包含所有子任务', async () => {
      const root = createTask({ id: 'root', title: 'Root' });
      const child1 = createTask({ id: 'child1', parentId: 'root', title: 'Child 1' });
      const child2 = createTask({ id: 'child2', parentId: 'root', title: 'Child 2' });
      const grandchild = createTask({ id: 'grandchild', parentId: 'child1', title: 'Grandchild' });
      currentProject = createProject([root, child1, child2, grandchild]);
      
      const result = await service.deleteTask('root');
      
      expect(result.deletedTaskIds.size).toBe(4);
      expect(result.deletedTaskIds.has('root')).toBe(true);
      expect(result.deletedTaskIds.has('child1')).toBe(true);
      expect(result.deletedTaskIds.has('child2')).toBe(true);
      expect(result.deletedTaskIds.has('grandchild')).toBe(true);
    });
    
    it('keepChildren=true 时应保留子任务', async () => {
      const root = createTask({ id: 'root', parentId: null, title: 'Root' });
      const child = createTask({ id: 'child', parentId: 'root', title: 'Child' });
      currentProject = createProject([root, child]);
      
      const result = await service.deleteTask('root', true);
      
      // 只删除根任务
      expect(result.deletedTaskIds.size).toBe(1);
      expect(result.deletedTaskIds.has('root')).toBe(true);
      expect(result.deletedTaskIds.has('child')).toBe(false);
      
      // 子任务应提升到被删除任务的父级
      const childTask = currentProject.tasks.find(t => t.id === 'child');
      expect(childTask?.parentId).toBeNull();
      expect(childTask?.stage).toBe(1);
    });
    
    it('keeps earlier connection tombstones out of a keep-children deletion receipt', async () => {
      const root = createTask({ id: 'root' });
      const child = createTask({ id: 'child', parentId: 'root', stage: 2 });
      const external = createTask({ id: 'external' });
      const earlier = {
        id: 'older-link', source: 'root', target: 'child', title: 'Earlier link',
        updatedAt: '2026-04-01T00:00:00.000Z', deletedAt: '2026-04-01T00:00:00.000Z',
      };
      const externalLink = {
        id: 'external-link', source: 'root', target: 'external', description: 'External relation',
      };
      currentProject = { ...createProject([root, child, external]), syncSource: 'local-only', connections: [earlier, externalLink] };

      const result = await service.deleteTaskDurably(root.id, true);

      expect(result.saved).toBe(true);
      expect(result.deletedConnectionIds).toEqual([externalLink.id]);
      expect(currentProject.connections).toEqual([earlier]);
      expect(currentProject.tasks.find(task => task.id === root.id)?.deletedMeta?.structureRecovery?.connections)
        .toEqual([externalLink]);
    });

    it('删除任务应同时删除相关连接', async () => {
      const task1 = createTask({ id: 'task1' });
      const task2 = createTask({ id: 'task2' });
      const task3 = createTask({ id: 'task3' });
      currentProject = createProject([task1, task2, task3]);
      currentProject.connections = [
        { id: 'conn1', source: 'task1', target: 'task2' },
        { id: 'conn2', source: 'task2', target: 'task3' },
      ];
      
      const result = await service.deleteTask('task2');
      
      expect(result.deletedConnectionIds).toContain('conn1');
      expect(result.deletedConnectionIds).toContain('conn2');
      expect(currentProject.connections).toHaveLength(0);
    });

    it('deleteTaskDurably 本地持久化失败时不得更新项目状态', async () => {
      const task = createTask({ id: 'task-1', title: 'Root Task', deletedAt: null });
      currentProject = createProject([task]);
      recordAndUpdateDurably.mockResolvedValueOnce(false);

      const result = await service.deleteTaskDurably('task-1');

      expect(result.saved).toBe(false);
      expect(result.deletedTaskIds).toEqual(new Set(['task-1']));
      expect(recordAndUpdateDurably).toHaveBeenCalledTimes(1);
      expect(recordAndUpdateCalls).toBe(0);
      expect(currentProject.tasks.find(t => t.id === 'task-1')?.deletedAt).toBeNull();
    });

    it('deleteTask 默认入口应等待 durable 写入成功后再触发停泊联动', async () => {
      const queueWrite = createDeferred<boolean>();
      const task = createTask({ id: 'task-1', title: 'Root Task', deletedAt: null });
      currentProject = createProject([task]);
      recordAndUpdateDurably.mockImplementationOnce((mutator: (p: Project) => Project) => {
        void queueWrite.promise.then((saved) => {
          if (saved && currentProject) {
            currentProject = mutator(currentProject);
          }
        });
        return queueWrite.promise;
      });

      const resultPromise = service.deleteTask('task-1');

      expect(mockParkingService.handleTaskSoftDelete).not.toHaveBeenCalled();
      expect(currentProject.tasks.find(t => t.id === 'task-1')?.deletedAt).toBeNull();

      queueWrite.resolve(true);
      const result = await resultPromise;

      expect(result.saved).toBe(true);
      expect(result.deletedTaskIds).toEqual(new Set(['task-1']));
      expect(mockParkingService.handleTaskSoftDelete).toHaveBeenCalledWith('task-1');
      expect(currentProject.tasks.find(t => t.id === 'task-1')?.deletedAt).toBeTruthy();
    });

    it('deleteTask 默认入口 durable 写入失败时不得触发停泊联动或提交 UI 删除', async () => {
      const task = createTask({ id: 'task-1', title: 'Root Task', deletedAt: null });
      currentProject = createProject([task]);
      recordAndUpdateDurably.mockResolvedValueOnce(false);

      const result = await service.deleteTask('task-1');

      expect(result.saved).toBe(false);
      expect(result.deletedTaskIds).toEqual(new Set(['task-1']));
      expect(mockParkingService.handleTaskSoftDelete).not.toHaveBeenCalled();
      expect(currentProject.tasks.find(t => t.id === 'task-1')?.deletedAt).toBeNull();
    });

    it('批量删除父子重叠选择应只写入一次并保留原始恢复元数据', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-23T02:00:00.000Z'));

      const root = createTask({ id: 'root', stage: 1, order: 1, rank: 100, parentId: null });
      const child = createTask({ id: 'child', stage: 2, order: 7, rank: 700, parentId: 'root' });
      const grandchild = createTask({ id: 'grandchild', stage: 3, order: 9, rank: 900, parentId: 'child' });
      currentProject = createProject([root, child, grandchild]);
      currentProject.connections = [
        { id: 'conn-root-child', source: 'root', target: 'child' },
        { id: 'conn-child-grandchild', source: 'child', target: 'grandchild' },
      ];

      try {
        const result = await service.deleteTasksBatch(['root', 'child', 'child']);

        expect(recordAndUpdateDurably).toHaveBeenCalledTimes(1);
        expect(result.deletedTaskIds).toEqual(new Set(['root', 'child', 'grandchild']));
        expect(result.deletedConnectionIds).toEqual(['conn-root-child', 'conn-child-grandchild']);
        expect(currentProject.connections).toHaveLength(0);

        const deletedChild = currentProject.tasks.find(task => task.id === 'child');
        expect(deletedChild?.deletedAt).toBe('2026-04-23T02:00:00.000Z');
        expect(deletedChild?.deletedMeta).toMatchObject({ parentId: 'root', stage: 2, order: 7, rank: 700 });
        expect(deletedChild?.stage).toBeNull();
        expect(deletedChild?.deletedConnections?.map(connection => connection.id).sort()).toEqual([
          'conn-child-grandchild',
          'conn-root-child',
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('deleteTasksBatchDurably 应通过本地持久化路径批量删除', async () => {
      const root = createTask({ id: 'root', stage: 1, parentId: null });
      const child = createTask({ id: 'child', stage: 2, parentId: 'root' });
      currentProject = createProject([root, child]);

      const result = await service.deleteTasksBatchDurably(['root']);

      expect(result.saved).toBe(true);
      expect(recordAndUpdateDurably).toHaveBeenCalledTimes(1);
      expect(result.deletedTaskIds).toEqual(new Set(['root', 'child']));
      expect(currentProject.tasks.every(task => task.deletedAt)).toBe(true);
    });

    it('deleteTasksBatch 默认入口应等待 durable 写入成功后再触发停泊联动', async () => {
      const queueWrite = createDeferred<boolean>();
      const root = createTask({ id: 'root', stage: 1, parentId: null, deletedAt: null });
      const child = createTask({ id: 'child', stage: 2, parentId: 'root', deletedAt: null });
      currentProject = createProject([root, child]);
      recordAndUpdateDurably.mockImplementationOnce((mutator: (p: Project) => Project) => {
        void queueWrite.promise.then((saved) => {
          if (saved && currentProject) {
            currentProject = mutator(currentProject);
          }
        });
        return queueWrite.promise;
      });

      const resultPromise = service.deleteTasksBatch(['root']);

      expect(mockParkingService.handleTaskSoftDelete).not.toHaveBeenCalled();
      expect(currentProject.tasks.every(task => task.deletedAt === null)).toBe(true);

      queueWrite.resolve(true);
      const result = await resultPromise;

      expect(result.saved).toBe(true);
      expect(result.deletedTaskIds).toEqual(new Set(['root', 'child']));
      expect(mockParkingService.handleTaskSoftDelete).toHaveBeenCalledWith('root');
      expect(mockParkingService.handleTaskSoftDelete).toHaveBeenCalledWith('child');
      expect(currentProject.tasks.every(task => !!task.deletedAt)).toBe(true);
    });

    it('deleteTasksBatch 默认入口 durable 写入失败时不得触发停泊联动或提交 UI 删除', async () => {
      const root = createTask({ id: 'root', stage: 1, parentId: null, deletedAt: null });
      const child = createTask({ id: 'child', stage: 2, parentId: 'root', deletedAt: null });
      currentProject = createProject([root, child]);
      recordAndUpdateDurably.mockResolvedValueOnce(false);

      const result = await service.deleteTasksBatch(['root']);

      expect(result.saved).toBe(false);
      expect(result.deletedTaskIds).toEqual(new Set(['root', 'child']));
      expect(mockParkingService.handleTaskSoftDelete).not.toHaveBeenCalled();
      expect(currentProject.tasks.every(task => task.deletedAt === null)).toBe(true);
    });

    it('恢复批量删除的父任务应恢复子树内保存的连接', async () => {
      const root = createTask({ id: 'root', stage: 1, parentId: null });
      const child = createTask({ id: 'child', stage: 1, parentId: 'root' });
      const grandchild = createTask({ id: 'grandchild', stage: 1, parentId: 'child' });
      currentProject = createProject([root, child, grandchild]);
      currentProject.connections = [
        { id: 'conn-root-child', source: 'root', target: 'child' },
        { id: 'conn-child-grandchild', source: 'child', target: 'grandchild' },
      ];

      await service.deleteTasksBatch(['root']);
      const restoreResult = await service.restoreTask('root');

      expect(restoreResult.restoredTaskIds).toEqual(new Set(['root', 'child', 'grandchild']));
      expect(restoreResult.restoredConnectionIds.sort()).toEqual([
        'conn-child-grandchild',
        'conn-root-child',
      ]);
      expect(currentProject.connections.map(connection => connection.id).sort()).toEqual([
        'conn-child-grandchild',
        'conn-root-child',
      ]);
      expect(currentProject.tasks.every(task => task.deletedAt === null)).toBe(true);
    });
  });
  
  describe('永久删除任务', () => {
    it('永久删除应从列表中移除任务', async () => {
      const task = createTask({ id: 'task-1' });
      currentProject = createProject([task]);
      
      const result = await service.permanentlyDeleteTask('task-1');
      
      expect(result.saved).toBe(true);
      expect(result.deletedTaskIds.has('task-1')).toBe(true);
      expect(currentProject.tasks.find(t => t.id === 'task-1')).toBeUndefined();
    });
    
    it('永久删除应级联删除子任务', async () => {
      const root = createTask({ id: 'root' });
      const child = createTask({ id: 'child', parentId: 'root' });
      currentProject = createProject([root, child]);
      
      const result = await service.permanentlyDeleteTask('root');
      
      expect(result.saved).toBe(true);
      expect(result.deletedTaskIds.size).toBe(2);
      expect(currentProject.tasks).toHaveLength(0);
    });

    it('permanent delete indexes a wide subtree once instead of rescanning every task', async () => {
      const size = 400;
      let parentReads = 0;
      const tasks = Array.from({ length: size }, (_, index) => {
        const task = createTask({ id: index === 0 ? 'root' : 'child-' + index,
          deletedAt: index === 1 ? '2026-12-07T00:00:00.000Z' : null });
        Object.defineProperty(task, 'parentId', {
          enumerable: true,
          get: () => { parentReads++; return index === 0 ? null : 'root'; },
        });
        return task;
      });
      currentProject = createProject(tasks);
      const result = await service.permanentlyDeleteTaskDurably('root');
      expect(result.saved).toBe(true);
      expect(result.deletedTaskIds.size).toBe(size);
      expect(currentProject.tasks).toHaveLength(0);
      expect(parentReads).toBeLessThanOrEqual(size * 4);
    });

    it('permanentlyDeleteTaskDurably 应等待本地持久化后移除任务', async () => {
      const task = createTask({ id: 'task-1' });
      currentProject = createProject([task]);

      const result = await service.permanentlyDeleteTaskDurably('task-1');

      expect(result.saved).toBe(true);
      expect(recordAndUpdateDurably).toHaveBeenCalledTimes(1);
      expect(currentProject.tasks).toHaveLength(0);
    });

    it('permanentlyDeleteTask 默认入口应等待 durable 写入成功后再移除任务', async () => {
      const queueWrite = createDeferred<boolean>();
      const task = createTask({ id: 'task-1' });
      currentProject = createProject([task]);
      recordAndUpdateDurably.mockImplementationOnce((mutator: (p: Project) => Project) => {
        void queueWrite.promise.then((saved) => {
          if (saved && currentProject) {
            currentProject = mutator(currentProject);
          }
        });
        return queueWrite.promise;
      });

      const resultPromise = service.permanentlyDeleteTask('task-1');

      expect(recordAndUpdateCalls).toBe(0);
      expect(currentProject.tasks.find(t => t.id === 'task-1')).toBeDefined();

      queueWrite.resolve(true);
      const result = await resultPromise;

      expect(result.saved).toBe(true);
      expect(result.deletedTaskIds).toEqual(new Set(['task-1']));
      expect(recordAndUpdateCalls).toBe(0);
      expect(currentProject.tasks.find(t => t.id === 'task-1')).toBeUndefined();
    });

    it('permanentlyDeleteTask 默认入口 durable 写入失败时不得提交 UI 删除', async () => {
      const task = createTask({ id: 'task-1' });
      currentProject = createProject([task]);
      recordAndUpdateDurably.mockResolvedValueOnce(false);

      const result = await service.permanentlyDeleteTask('task-1');

      expect(result.saved).toBe(false);
      expect(result.deletedTaskIds).toEqual(new Set(['task-1']));
      expect(recordAndUpdateCalls).toBe(0);
      expect(currentProject.tasks.find(t => t.id === 'task-1')).toBeDefined();
    });
  });
  
  describe('恢复任务', () => {
    it('恢复任务应清除 deletedAt', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-23T01:30:00.000Z'));

      const task = createTask({ 
        id: 'task-1', 
        deletedAt: new Date().toISOString(),
        stage: null 
      });
      // 模拟 deletedMeta
      (task as any).deletedMeta = { parentId: null, stage: 1, order: 0, rank: 10000, x: 100, y: 100 };
      currentProject = createProject([task]);

      try {
        const result = await service.restoreTask('task-1');

        expect(result.restoredTaskIds.has('task-1')).toBe(true);
        const restoredTask = currentProject.tasks.find(t => t.id === 'task-1');
        expect(restoredTask?.deletedAt).toBeNull();
        expect(restoredTask?.updatedAt).toBe('2026-04-23T01:30:00.000Z');
        expect(restoredTask?.stage).toBe(1);
        expect(mockTombstoneService.clearLocalTombstones).toHaveBeenCalledWith('project-1', ['task-1']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('软删除并恢复任务应保留 parkingMeta 快照', async () => {
      const parkingMeta = {
        state: 'parked' as const,
        parkedAt: '2026-04-23T00:00:00.000Z',
        lastVisitedAt: '2026-04-23T00:05:00.000Z',
        contextSnapshot: null,
        reminder: null,
        pinned: true,
      };
      const task = createTask({
        id: 'task-parked',
        stage: 2,
        parkingMeta,
      });
      currentProject = createProject([task]);

      const deleteResult = await service.deleteTask('task-parked');

      expect(deleteResult.deletedTaskIds.has('task-parked')).toBe(true);
      const deletedTask = currentProject.tasks.find(t => t.id === 'task-parked');
      expect(deletedTask?.parkingMeta).toBeNull();
      expect(deletedTask?.deletedMeta).toMatchObject({
        stage: 2,
        parkingMeta,
      });

      const restoreResult = await service.restoreTask('task-parked');

      expect(restoreResult.restoredTaskIds.has('task-parked')).toBe(true);
      const restoredTask = currentProject.tasks.find(t => t.id === 'task-parked');
      expect(restoredTask?.parkingMeta).toEqual(parkingMeta);
      expect(restoredTask?.deletedMeta).toBeUndefined();
      expect(restoredTask?.stage).toBe(2);
    });

    it('恢复 title 和 content 都为空的任务应设置默认 title', async () => {
      const task = createTask({ 
        id: 'task-empty', 
        title: '',
        content: '',
        deletedAt: new Date().toISOString(),
        stage: null 
      });
      // 模拟 deletedMeta
      (task as any).deletedMeta = { parentId: null, stage: 1, order: 0, rank: 10000, x: 100, y: 100 };
      currentProject = createProject([task]);
      
      const result = await service.restoreTask('task-empty');
      
      expect(result.restoredTaskIds.has('task-empty')).toBe(true);
      const restoredTask = currentProject.tasks.find(t => t.id === 'task-empty');
      expect(restoredTask?.title).toBe('新任务');
      expect(restoredTask?.deletedAt).toBeNull();
    });

    it('恢复有 content 的任务不应修改空 title', async () => {
      const task = createTask({ 
        id: 'task-content', 
        title: '',
        content: '有内容',
        deletedAt: new Date().toISOString(),
        stage: null 
      });
      (task as any).deletedMeta = { parentId: null, stage: 1, order: 0, rank: 10000, x: 100, y: 100 };
      currentProject = createProject([task]);
      
      await service.restoreTask('task-content');
      
      const restoredTask = currentProject.tasks.find(t => t.id === 'task-content');
      expect(restoredTask?.title).toBe('');
      expect(restoredTask?.content).toBe('有内容');
    });

    it('缺少 deletedMeta 时应拒绝恢复并保留回收站中的原任务', async () => {
      const task = createTask({
        id: 'task-missing-deleted-meta',
        deletedAt: '2026-04-23T01:00:00.000Z',
        stage: null,
        parentId: null,
        deletedMeta: undefined,
      });
      currentProject = createProject([task]);

      const result = await service.restoreTask('task-missing-deleted-meta');

      expect(result.saved).toBe(false);
      expect(result.blockedReason).toBe('missing-deleted-meta');
      expect(result.blockedTaskIds).toEqual(new Set(['task-missing-deleted-meta']));
      expect(result.restoredTaskIds).toEqual(new Set());
      expect(recordAndUpdateDurably).not.toHaveBeenCalled();
      expect(mockLayoutService.rebalance).not.toHaveBeenCalled();
      expect(mockTombstoneService.clearLocalTombstones).not.toHaveBeenCalled();
      expect(currentProject.tasks[0]).toEqual(task);
    });

    it('restoreTaskDurably 本地持久化成功后才清理本地 tombstone', async () => {
      const task = createTask({
        id: 'task-1',
        deletedAt: new Date().toISOString(),
        stage: null
      });
      (task as any).deletedMeta = { parentId: null, stage: 1, order: 0, rank: 10000, x: 100, y: 100 };
      currentProject = createProject([task]);

      const result = await service.restoreTaskDurably('task-1');

      expect(result.saved).toBe(true);
      expect(recordAndUpdateDurably).toHaveBeenCalledTimes(1);
      expect(currentProject.tasks.find(t => t.id === 'task-1')?.deletedAt).toBeNull();
      expect(mockTombstoneService.clearLocalTombstones).toHaveBeenCalledWith('project-1', ['task-1']);
    });

    it('restoreTask 默认入口应等待 durable 写入成功后再清理本地 tombstone', async () => {
      const queueWrite = createDeferred<boolean>();
      const task = createTask({
        id: 'task-1',
        deletedAt: new Date().toISOString(),
        stage: null,
      });
      (task as any).deletedMeta = { parentId: null, stage: 1, order: 0, rank: 10000, x: 100, y: 100 };
      currentProject = createProject([task]);
      recordAndUpdateDurably.mockImplementationOnce((mutator: (p: Project) => Project) => {
        void queueWrite.promise.then((saved) => {
          if (saved && currentProject) {
            currentProject = mutator(currentProject);
          }
        });
        return queueWrite.promise;
      });

      const resultPromise = service.restoreTask('task-1');

      expect(mockTombstoneService.clearLocalTombstones).not.toHaveBeenCalled();
      expect(currentProject.tasks.find(t => t.id === 'task-1')?.deletedAt).toBeTruthy();

      queueWrite.resolve(true);
      const result = await resultPromise;

      expect(result.saved).toBe(true);
      expect(result.restoredTaskIds).toEqual(new Set(['task-1']));
      expect(mockTombstoneService.clearLocalTombstones).toHaveBeenCalledWith('project-1', ['task-1']);
      expect(currentProject.tasks.find(t => t.id === 'task-1')?.deletedAt).toBeNull();
    });

    it('archives the exact local receipt after restoring a root without pulling back a moved child', async () => {
      const initialRoot = createTask({ content: 'keep root content' });
      const initialChild = createTask({ parentId: initialRoot.id, stage: 2 });
      const otherParent = createTask();
      const deletedAt = '2026-12-11T01:00:00.000Z';
      const root = { ...initialRoot, stage: null, deletedAt, structureToken: crypto.randomUUID() };
      const promoted = { ...initialChild, parentId: null, stage: 1, structureToken: crypto.randomUUID() };
      const receipt = captureTaskStructureRecoveryReceipt({
        ownerUserId: 'local-user', projectId: 'project-1', projectGeneration: 1,
        operationId: crypto.randomUUID(), deletedTaskId: root.id, createdAt: deletedAt,
        before: [initialRoot, initialChild], after: [root, promoted], connections: [],
        postStructureTokens: { [root.id]: root.structureToken, [promoted.id]: promoted.structureToken },
      });
      const moved = { ...promoted, parentId: otherParent.id, stage: 2, structureToken: crypto.randomUUID() };
      currentProject = { ...createProject([{
        ...root, deletedMeta: { parentId: null, stage: 1, order: root.order, rank: root.rank, x: root.x, y: root.y,
          structureRecovery: receipt },
      }, moved, otherParent]), syncSource: 'local-only' };

      await expect(service.previewRestoreTask(root.id)).resolves.toEqual({ kind: 'standalone', operationId: receipt.operationId });
      await expect(service.restoreStandaloneTaskDurably(root.id, receipt.operationId)).resolves.toBe(true);
      expect(currentProject.tasks[1]).toBe(moved);
      expect(currentProject.tasks[0].deletedMeta).toBeUndefined();
      const exported = sanitizeProjectForExport(currentProject, () => []).tasks.find(task => task.id === root.id)!;
      expect(convertExportTaskToTask(exported).lastTaskOnlyRestore?.receipt).toEqual(receipt);
      expect(recordAndUpdateDurablyOptions).toHaveProperty('structureRecoveryConsumption.operationId', receipt.operationId);
    });

    it('offers standalone restore when local receipt connection evidence collides', async () => {
      const rootId = crypto.randomUUID();
      const childId = crypto.randomUUID();
      const connectionId = crypto.randomUUID();
      const deletedAt = '2026-12-11T02:00:00.000Z';
      const rootBefore = createTask({
        id: rootId, parentId: null, stage: 1, order: 0, rank: 10000,
        x: 0, y: 0, shortId: 'R', content: 'root body', deletedAt: null,
      });
      const childBefore = createTask({
        id: childId, parentId: rootId, stage: 2, order: 1, rank: 20000,
        x: 10, y: 20, shortId: 'C', content: 'child body', deletedAt: null,
      });
      const connection = {
        id: connectionId, source: rootId, target: childId,
        title: 'original relation', description: 'original body',
        deletedAt: null, updatedAt: deletedAt,
      };
      const rootAfter = { ...rootBefore, deletedAt, structureToken: crypto.randomUUID() };
      const childAfter = { ...childBefore, parentId: null, stage: 1, structureToken: crypto.randomUUID() };
      const receipt = captureTaskStructureRecoveryReceipt({
        ownerUserId: 'local-user', projectId: 'project-1', projectGeneration: 1,
        operationId: crypto.randomUUID(), deletedTaskId: rootId, createdAt: deletedAt,
        before: [rootBefore, childBefore], after: [rootAfter, childAfter], connections: [connection],
        postStructureTokens: { [rootId]: rootAfter.structureToken, [childId]: childAfter.structureToken },
      });
      const collidingConnection = {
        ...connection, title: 'colliding relation', deletedAt, updatedAt: deletedAt,
      };
      currentProject = {
        ...createProject([{
          ...rootAfter,
          deletedMeta: { parentId: null, stage: 1, order: rootAfter.order, rank: rootAfter.rank, x: rootAfter.x, y: rootAfter.y,
            structureRecovery: receipt },
        }, childAfter]),
        connections: [collidingConnection],
        syncSource: 'local-only',
      };

      await expect(service.previewRestoreTask(rootId)).resolves.toEqual({ kind: 'standalone', operationId: receipt.operationId });
    });

    it('safely restores a historical task with no structure evidence into the unassigned area', async () => {
      const root = createTask({ id: 'legacy-root', title: '原任务', content: '原内容',
        parentId: 'missing-parent', deletedAt: '2026-11-01T00:00:00.000Z' });
      const child = createTask({ id: 'deleted-child', parentId: root.id, deletedAt: root.deletedAt });
      currentProject = { ...createProject([root, child]), syncSource: 'local-only' };

      await expect(service.previewRestoreTask(root.id)).resolves.toEqual({ kind: 'standalone' });
      await expect(service.restoreStandaloneTaskDurably(root.id)).resolves.toBe(true);
      expect(currentProject.tasks).toEqual([
        expect.objectContaining({ id: root.id, title: root.title, content: root.content,
          deletedAt: null, parentId: null, stage: null }),
        child,
      ]);
      expect(mockTombstoneService.clearLocalTombstones).toHaveBeenCalledWith(currentProject.id, [root.id]);
      await expect(service.restoreStandaloneTaskDurably(root.id)).resolves.toBe(false);
    });

    it('restoreTask 默认入口 durable 写入失败时不得清理 tombstone 或提交 UI 恢复', async () => {
      const task = createTask({
        id: 'task-1',
        deletedAt: new Date().toISOString(),
        stage: null,
      });
      (task as any).deletedMeta = { parentId: null, stage: 1, order: 0, rank: 10000, x: 100, y: 100 };
      currentProject = createProject([task]);
      recordAndUpdateDurably.mockResolvedValueOnce(false);

      const result = await service.restoreTask('task-1');

      expect(result.saved).toBe(false);
      expect(result.restoredTaskIds).toEqual(new Set(['task-1']));
      expect(mockTombstoneService.clearLocalTombstones).not.toHaveBeenCalled();
      expect(currentProject.tasks.find(t => t.id === 'task-1')?.deletedAt).toBeTruthy();
    });
  });

  describe('跨设备结构恢复', () => {
    it('previews effects without writing and fences the confirmed manifest operation', async () => {
      const { project, rootId, plan } = crossDeviceFixture();
      currentProject = project;
      manifestRecovery.loadRestorePlan.mockResolvedValue({
        operationId: plan.operationId, projectId: project.id, deletedTaskId: rootId,
        manifestDigest: 'c'.repeat(64), restorePlan: plan,
      });

      await expect(service.previewRestoreTask(rootId)).resolves.toEqual({
        kind: 'structure', operationId: plan.operationId, taskTitles: ['root', 'child'], connectionCount: 1,
      });
      expect(recordAndUpdateDurably).not.toHaveBeenCalled();
      await expect(service.restoreTaskDurably(rootId, crypto.randomUUID()))
        .resolves.toMatchObject({ saved: false, blockedReason: 'structure-recovery-rejected' });
      expect(recordAndUpdateDurably).not.toHaveBeenCalled();
      await expect(service.restoreTaskDurably(rootId, plan.operationId)).resolves.toMatchObject({ saved: true });
    });

    it('restores only the deleted root from a valid manifest after another device moves its child', async () => {
      const { project, rootId, childId, plan } = crossDeviceFixture();
      const newParentId = crypto.randomUUID();
      const root = { ...project.tasks[0], structureRevision: '5' };
      const child = { ...project.tasks[1], parentId: newParentId, stage: 2, content: 'latest child edit', structureRevision: '8' };
      currentProject = { ...project, tasks: [root, child, createTask({ id: newParentId })] };
      plan.localStructureRevisions = { [rootId]: '5', [childId]: '7' };
      manifestRecovery.loadRestorePlan.mockResolvedValue({
        operationId: plan.operationId, projectId: project.id, deletedTaskId: rootId,
        manifestDigest: 'c'.repeat(64), restorePlan: plan,
      });

      await expect(service.previewRestoreTask(rootId)).resolves.toEqual({ kind: 'standalone', operationId: plan.operationId });
      await expect(service.restoreStandaloneTaskDurably(rootId, crypto.randomUUID())).resolves.toBe(false);
      await expect(service.restoreStandaloneTaskDurably(rootId, plan.operationId)).resolves.toBe(true);
      expect(currentProject.tasks[0]).toMatchObject({ id: rootId, content: root.content, deletedAt: null, parentId: null, stage: null });
      expect(currentProject.tasks[1]).toBe(child);
      expect(currentProject.connections).toBe(project.connections);
      expect(recordAndUpdateDurablyOptions).toMatchObject({ structureTaskOnlyRestore: {
        operationId: plan.operationId, deletedTaskId: rootId, expectedDeletedAt: root.deletedAt,
      } });
      expect(recordAndUpdateDurablyOptions).not.toHaveProperty('structureRestore');
      expect(mockTombstoneService.clearLocalTombstones).toHaveBeenCalledExactlyOnceWith(project.id, [rootId]);
    });

    it('offers standalone restore when a manifest connection is missing', async () => {
      const { project, rootId, childId, plan } = crossDeviceFixture();
      const missingConnectionId = crypto.randomUUID();
      plan.localStructureRevisions = { [rootId]: '5', [childId]: '7' };
      plan.connectionIds = [missingConnectionId];
      plan.connections = [{ id: missingConnectionId, deletedAt: '2026-12-07T10:00:00.000Z' }];
      currentProject = {
        ...project,
        tasks: [{ ...project.tasks[0], structureRevision: '5' }, { ...project.tasks[1], structureRevision: '7' }],
      };
      manifestRecovery.loadRestorePlan.mockResolvedValue({
        operationId: plan.operationId, projectId: project.id, deletedTaskId: rootId,
        manifestDigest: 'c'.repeat(64), restorePlan: plan,
      });
      await expect(service.previewRestoreTask(rootId)).resolves.toEqual({ kind: 'standalone', operationId: plan.operationId });
    });

    it('offers standalone restore when a manifest connection tombstone is ambiguous', async () => {
      const { project, rootId, childId, plan } = crossDeviceFixture();
      plan.localStructureRevisions = { [rootId]: '5', [childId]: '7' };
      plan.connections = [{ id: plan.connectionIds[0], deletedAt: '2026-12-07T10:00:00.001Z' }];
      currentProject = {
        ...project,
        tasks: [{ ...project.tasks[0], structureRevision: '5' }, { ...project.tasks[1], structureRevision: '7' }],
      };
      manifestRecovery.loadRestorePlan.mockResolvedValue({
        operationId: plan.operationId, projectId: project.id, deletedTaskId: rootId,
        manifestDigest: 'c'.repeat(64), restorePlan: plan,
      });
      await expect(service.previewRestoreTask(rootId)).resolves.toEqual({ kind: 'standalone', operationId: plan.operationId });
    });

    it('offers task-only recovery when the saved connection differs from its post-delete snapshot', async () => {
      const { project, rootId, childId, connectionId, plan } = crossDeviceFixture();
      plan.localStructureRevisions = { [rootId]: '5', [childId]: '7' };
      const current = project.connections[0];
      const post = {
        projectId: project.id, source: rootId, target: childId,
        title: current.title ?? null, description: 'description at deletion',
        updatedAt: current.updatedAt ?? null, deletedAt: current.deletedAt ?? null, identityVersion: null,
      };
      plan.connections = [{ id: connectionId, deletedAt: post.deletedAt, post, pre: { ...post, deletedAt: null } }];
      currentProject = {
        ...project,
        tasks: [{ ...project.tasks[0], structureRevision: '5' }, { ...project.tasks[1], structureRevision: '7' }],
      };
      manifestRecovery.loadRestorePlan.mockResolvedValue({ restorePlan: plan });

      await expect(service.previewRestoreTask(rootId)).resolves.toEqual({ kind: 'standalone', operationId: plan.operationId });
      expect(recordAndUpdateDurably).not.toHaveBeenCalled();
      expect(currentProject.connections[0]).toBe(current);
    });

    it('refuses both recovery modes if the deleted root revision has changed', async () => {
      const { project, rootId, childId, plan } = crossDeviceFixture();
      plan.localStructureRevisions = { [rootId]: '5', [childId]: '7' };
      currentProject = { ...project, tasks: [{ ...project.tasks[0], structureRevision: '6' }, project.tasks[1]] };
      manifestRecovery.loadRestorePlan.mockResolvedValue({ restorePlan: plan });
      await expect(service.previewRestoreTask(rootId)).resolves.toEqual({ kind: 'blocked', reason: 'structure-recovery-rejected' });
      await expect(service.restoreStandaloneTaskDurably(rootId, plan.operationId)).resolves.toBe(false);
    });

    it('refuses a restore preview when deletion changes during manifest lookup', async () => {
      const { project, rootId } = crossDeviceFixture();
      currentProject = project;
      const lookup = createDeferred<unknown>();
      manifestRecovery.loadRestorePlan.mockReturnValueOnce(lookup.promise);

      const preview = service.previewRestoreTask(rootId);
      currentProject = {
        ...project,
        tasks: project.tasks.map(task => task.id === rootId
          ? { ...task, deletedAt: '2026-12-11T00:00:00.000Z' } : task),
      };
      lookup.resolve(null);

      await expect(preview).resolves.toEqual({ kind: 'blocked', reason: 'structure-recovery-rejected' });
      expect(recordAndUpdateDurably).not.toHaveBeenCalled();
    });

    it('无本地收据时按服务端 manifest 恢复原拓扑并发出精确 outbox 计划', async () => {
      const { project, rootId, childId, connectionId, plan } = crossDeviceFixture();
      currentProject = project;
      manifestRecovery.loadRestorePlan.mockResolvedValueOnce({
        operationId: plan.operationId, projectId: project.id, deletedTaskId: rootId,
        manifestDigest: 'c'.repeat(64), restorePlan: plan,
      });

      const result = await service.restoreTaskDurably(rootId);

      expect(result.saved).toBe(true);
      expect(result.restoredTaskIds).toEqual(new Set([rootId, childId]));
      expect(result.restoredConnectionIds).toEqual([connectionId]);
      expect(recordAndUpdateDurablyOptions).toMatchObject({
        structureRestore: { operationId: plan.operationId, deletedTaskId: rootId },
      });
      expect(currentProject.tasks.find(task => task.id === rootId)).toMatchObject({
        stage: 1, deletedAt: null, content: 'root body',
      });
      expect(currentProject.tasks.find(task => task.id === childId)).toMatchObject({
        parentId: rootId, stage: 2, content: 'child body',
      });
      expect(currentProject.connections[0]).toMatchObject({
        id: connectionId, deletedAt: null, title: 'keep relation title',
        description: 'keep relation description',
      });
      expect(mockTombstoneService.clearLocalTombstones).toHaveBeenCalledWith(
        project.id, [rootId, childId],
      );
    });

    it('manifest 查询网络失败时保持回收站原样且不写 durable/outbox', async () => {
      const { project, rootId } = crossDeviceFixture();
      currentProject = project;
      manifestRecovery.loadRestorePlan.mockRejectedValueOnce(new Error('network down'));

      const result = await service.restoreTaskDurably(rootId);

      expect(result.saved).toBe(false);
      expect(result.blockedReason).toBe('structure-recovery-rejected');
      expect(recordAndUpdateDurably).not.toHaveBeenCalled();
      expect(mockTombstoneService.clearLocalTombstones).not.toHaveBeenCalled();
      expect(currentProject.tasks.find(task => task.id === rootId)?.deletedAt).toBeTruthy();
    });

    it('manifest 不存在时拒绝恢复，不用当前拓扑猜造结构', async () => {
      const { project, rootId } = crossDeviceFixture();
      currentProject = project;
      manifestRecovery.loadRestorePlan.mockResolvedValueOnce(null);

      const result = await service.restoreTaskDurably(rootId);

      expect(result.saved).toBe(false);
      expect(result.blockedReason).toBe('missing-deleted-meta');
      expect(result.blockedTaskIds).toEqual(new Set([rootId]));
      expect(recordAndUpdateDurably).not.toHaveBeenCalled();
    });

    it('双击只允许一次 manifest 查询和一次 durable 恢复', async () => {
      const { project, rootId, plan } = crossDeviceFixture();
      currentProject = project;
      const lookup = createDeferred<unknown>();
      manifestRecovery.loadRestorePlan.mockReturnValueOnce(lookup.promise);

      const first = service.restoreTaskDurably(rootId);
      const second = await service.restoreTaskDurably(rootId);
      expect(second.saved).toBe(false);
      expect(manifestRecovery.loadRestorePlan).toHaveBeenCalledTimes(1);
      expect(recordAndUpdateDurably).not.toHaveBeenCalled();

      lookup.resolve({
        operationId: plan.operationId, projectId: project.id, deletedTaskId: rootId,
        manifestDigest: 'c'.repeat(64), restorePlan: plan,
      });
      expect((await first).saved).toBe(true);
      expect(recordAndUpdateDurably).toHaveBeenCalledTimes(1);
      expect(manifestRecovery.loadRestorePlan).toHaveBeenCalledTimes(1);
    });

    it('owner/auth incarnation changes isolate dedup while the old finally cannot release the new restore', async () => {
      const { project, rootId } = crossDeviceFixture();
      currentProject = project;
      authUserId = 'owner-a';
      authFence = 'auth:owner-a:1';
      const oldLookup = createDeferred<unknown>();
      const newLookup = createDeferred<unknown>();
      manifestRecovery.loadRestorePlan
        .mockReturnValueOnce(oldLookup.promise)
        .mockReturnValueOnce(newLookup.promise);

      const oldRestore = service.restoreTaskDurably(rootId);
      authUserId = 'owner-b';
      authFence = 'auth:owner-b:1';
      ownerGeneration = 2;
      const newRestore = service.restoreTaskDurably(rootId);

      expect(manifestRecovery.loadRestorePlan).toHaveBeenCalledTimes(2);
      oldLookup.resolve(null);
      await oldRestore;

      const blockedWhileNewRuns = await service.restoreTaskDurably(rootId);
      expect(blockedWhileNewRuns.saved).toBe(false);
      expect(manifestRecovery.loadRestorePlan).toHaveBeenCalledTimes(2);

      newLookup.resolve(null);
      await newRestore;
      expect(recordAndUpdateDurably).not.toHaveBeenCalled();
    });

    it('manifest 返回期间 owner generation 变化时不得写本地或入队', async () => {
      const { project, rootId, plan } = crossDeviceFixture();
      currentProject = project;
      manifestRecovery.loadRestorePlan.mockImplementationOnce(async () => {
        ownerGeneration = 2;
        return {
          operationId: plan.operationId, projectId: project.id, deletedTaskId: rootId,
          manifestDigest: 'c'.repeat(64), restorePlan: plan,
        };
      });

      const result = await service.restoreTaskDurably(rootId);

      expect(result.saved).toBe(false);
      expect(result.blockedReason).toBe('structure-recovery-rejected');
      expect(recordAndUpdateDurably).not.toHaveBeenCalled();
      expect(currentProject.tasks.find(task => task.id === rootId)?.deletedAt).toBeTruthy();
    });

    it('查询后本地结构已移动时拒绝 stale plan', async () => {
      const { project, rootId, childId, plan } = crossDeviceFixture();
      currentProject = project;
      manifestRecovery.loadRestorePlan.mockImplementationOnce(async () => {
        currentProject = {
          ...currentProject!,
          tasks: currentProject!.tasks.map(task => task.id === childId
            ? { ...task, parentId: crypto.randomUUID() } : task),
        };
        return {
          operationId: plan.operationId, projectId: project.id, deletedTaskId: rootId,
          manifestDigest: 'c'.repeat(64), restorePlan: plan,
        };
      });

      const result = await service.restoreTaskDurably(rootId);

      expect(result.saved).toBe(false);
      expect(result.blockedReason).toBe('structure-recovery-rejected');
      expect(result.structureRefusal).toBe('stale-structural-change');
      expect(currentProject.tasks.find(task => task.id === rootId)?.deletedAt).toBeTruthy();
      expect(mockTombstoneService.clearLocalTombstones).not.toHaveBeenCalled();
    });

    it('查询后仅内容编辑时恢复结构并保留编辑内容', async () => {
      const { project, rootId, childId, plan } = crossDeviceFixture();
      currentProject = project;
      manifestRecovery.loadRestorePlan.mockImplementationOnce(async () => {
        currentProject = {
          ...currentProject!,
          tasks: currentProject!.tasks.map(task => task.id === childId
            ? { ...task, content: 'edited after delete' } : task),
        };
        return {
          operationId: plan.operationId, projectId: project.id, deletedTaskId: rootId,
          manifestDigest: 'c'.repeat(64), restorePlan: plan,
        };
      });

      const result = await service.restoreTaskDurably(rootId);

      expect(result.saved).toBe(true);
      expect(currentProject.tasks.find(task => task.id === childId)).toMatchObject({
        parentId: rootId, content: 'edited after delete', deletedAt: null,
      });
    });
  });
  
  describe('获取回收站任务', () => {
    it('应返回所有已删除的任务', () => {
      const activeTask = createTask({ id: 'active', deletedAt: null });
      const deletedTask = createTask({ id: 'deleted', deletedAt: new Date().toISOString() });
      currentProject = createProject([activeTask, deletedTask]);
      
      const trashTasks = service.getTrashTasks();
      
      expect(trashTasks).toHaveLength(1);
      expect(trashTasks[0].id).toBe('deleted');
    });
    
    it('无活动项目时返回空数组', () => {
      currentProject = null;
      const trashTasks = service.getTrashTasks();
      expect(trashTasks).toHaveLength(0);
    });
  });
  
  describe('清空回收站', () => {
    it('应永久删除所有回收站任务', async () => {
      const activeTask = createTask({ id: 'active', deletedAt: null });
      const deletedTask1 = createTask({ id: 'deleted1', deletedAt: new Date().toISOString() });
      const deletedTask2 = createTask({ id: 'deleted2', deletedAt: new Date().toISOString() });
      currentProject = createProject([activeTask, deletedTask1, deletedTask2]);
      
      const result = await service.emptyTrash();
      
      expect(result.saved).toBe(true);
      expect(result.deletedTaskIds.size).toBe(2);
      expect(currentProject.tasks).toHaveLength(1);
      expect(currentProject.tasks[0].id).toBe('active');
    });

    it('emptyTrashDurably 应通过本地持久化路径清空回收站', async () => {
      const activeTask = createTask({ id: 'active', deletedAt: null });
      const deletedTask = createTask({ id: 'deleted', deletedAt: new Date().toISOString() });
      currentProject = createProject([activeTask, deletedTask]);

      const result = await service.emptyTrashDurably();

      expect(result.saved).toBe(true);
      expect(recordAndUpdateDurably).toHaveBeenCalledTimes(1);
      expect(result.deletedTaskIds).toEqual(new Set(['deleted']));
      expect(currentProject.tasks.map(task => task.id)).toEqual(['active']);
    });

    it('emptyTrash 默认入口应等待 durable 写入成功后再移除任务', async () => {
      const queueWrite = createDeferred<boolean>();
      const activeTask = createTask({ id: 'active', deletedAt: null });
      const deletedTask = createTask({ id: 'deleted', deletedAt: new Date().toISOString() });
      currentProject = createProject([activeTask, deletedTask]);
      recordAndUpdateDurably.mockImplementationOnce((mutator: (p: Project) => Project) => {
        void queueWrite.promise.then((saved) => {
          if (saved && currentProject) {
            currentProject = mutator(currentProject);
          }
        });
        return queueWrite.promise;
      });

      const resultPromise = service.emptyTrash();

      expect(recordAndUpdateCalls).toBe(0);
      expect(currentProject.tasks.map(task => task.id)).toEqual(['active', 'deleted']);

      queueWrite.resolve(true);
      const result = await resultPromise;

      expect(result.saved).toBe(true);
      expect(result.deletedTaskIds).toEqual(new Set(['deleted']));
      expect(recordAndUpdateCalls).toBe(0);
      expect(currentProject.tasks.map(task => task.id)).toEqual(['active']);
    });

    it('emptyTrash 默认入口 durable 写入失败时不得提交 UI 删除', async () => {
      const activeTask = createTask({ id: 'active', deletedAt: null });
      const deletedTask = createTask({ id: 'deleted', deletedAt: new Date().toISOString() });
      currentProject = createProject([activeTask, deletedTask]);
      recordAndUpdateDurably.mockResolvedValueOnce(false);

      const result = await service.emptyTrash();

      expect(result.saved).toBe(false);
      expect(result.deletedTaskIds).toEqual(new Set(['deleted']));
      expect(recordAndUpdateCalls).toBe(0);
      expect(currentProject.tasks.map(task => task.id)).toEqual(['active', 'deleted']);
    });
  });

  describe('自动清理回收站', () => {
    it('cleanupOldTrashItems 默认入口应通过 durable 写入清理过期任务', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-15T00:00:00.000Z'));
      const activeTask = createTask({ id: 'active', deletedAt: null });
      const recentDeletedTask = createTask({ id: 'recent', deletedAt: '2026-06-01T00:00:00.000Z' });
      const expiredDeletedTask = createTask({ id: 'expired', deletedAt: '2026-05-01T00:00:00.000Z' });
      currentProject = createProject([activeTask, recentDeletedTask, expiredDeletedTask]);

      try {
        const cleanedCount = await service.cleanupOldTrashItems();

        expect(cleanedCount).toBe(1);
        expect(recordAndUpdateDurably).toHaveBeenCalledTimes(1);
        expect(recordAndUpdateCalls).toBe(0);
        expect(currentProject.tasks.map(task => task.id)).toEqual(['active', 'recent']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('cleanupOldTrashItems 默认入口 durable 写入失败时不得提交 UI 清理', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-15T00:00:00.000Z'));
      const expiredDeletedTask = createTask({ id: 'expired', deletedAt: '2026-05-01T00:00:00.000Z' });
      currentProject = createProject([expiredDeletedTask]);
      recordAndUpdateDurably.mockResolvedValueOnce(false);

      try {
        const cleanedCount = await service.cleanupOldTrashItems();

        expect(cleanedCount).toBe(0);
        expect(recordAndUpdateDurably).toHaveBeenCalledTimes(1);
        expect(recordAndUpdateCalls).toBe(0);
        expect(currentProject.tasks.map(task => task.id)).toEqual(['expired']);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
