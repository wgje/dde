import { beforeEach, describe, expect, it, type Mock } from 'vitest';

import type { Project, Task } from '../models';
import type { ConflictResolutionService } from './conflict-resolution.service';

export interface ConflictResolutionStrategiesSpecContext {
  service(): ConflictResolutionService;
  createTestProject(overrides?: Partial<Project>): Project;
  createTestTask(overrides?: Partial<Task>): Task;
  mockSyncService: {
    update: Mock;
    getTombstoneIdsWithStatus: Mock;
  };
  mockLayoutService: {
    validateAndFixTree: Mock;
  };
  mockToastService: {
    info: Mock;
    success: Mock;
    warning: Mock;
  };
}

export function registerConflictResolutionStrategySpecs(
  context: ConflictResolutionStrategiesSpecContext,
): void {
  let service: ConflictResolutionService;
  const {
    createTestProject,
    createTestTask,
    mockSyncService,
    mockLayoutService,
    mockToastService,
  } = context;

  beforeEach(() => {
    service = context.service();
  });

  describe('冲突解决策略', () => {
    describe('local 策略', () => {
      it('应该使用本地版本并递增版本号', async () => {
        const localProject = createTestProject({ id: 'proj-1', version: 5 });
        const remoteProject = createTestProject({ id: 'proj-1', version: 7 });

        const result = await service.resolveConflict('proj-1', 'local', localProject, remoteProject);

        expect(result.ok).toBe(true);
        if (result.ok) {
          // LWW: max(local, remote) + 1 = max(5, 7) + 1 = 8
          expect(result.value.version).toBe(8);
        }
        expect(mockSyncService.update).not.toHaveBeenCalledWith({ hasConflict: false, conflictData: null });
      });

      it('远端永久 tombstone 阻止 local 原 ID 覆盖并返回结构化失败', async () => {
        const taskId = 'task-tombstone-local';
        const localProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: taskId, title: 'Local deleted task' })],
        });
        const remoteProject = createTestProject({ id: 'proj-1' });
        mockSyncService.getTombstoneIdsWithStatus.mockResolvedValueOnce({
          ids: new Set([taskId]),
          deletedAtByTaskId: new Map([[taskId, Date.now()]]),
          fromRemote: true,
          localCacheOnly: false,
          timestamp: Date.now(),
        });

        const result = await service.resolveConflict('proj-1', 'local', localProject, remoteProject);

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe('SYNC_CONFLICT');
          expect(result.error.details).toMatchObject({
            failureKind: 'remote-tombstone-blocked',
            uiCode: 'TASK_REMOTE_TOMBSTONE_BLOCKED',
            action: 'local',
            taskIds: [taskId],
            requiredDecision: 'choose-cloud-deletion-or-export-local',
          });
        }
        expect(mockSyncService.update).not.toHaveBeenCalledWith({ hasConflict: false, conflictData: null });
      });

      it('版本为 undefined 时应该使用 1', async () => {
        const localProject = createTestProject({ id: 'proj-1', version: undefined });

        const result = await service.resolveConflict('proj-1', 'local', localProject);

        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value.version).toBe(1);
        }
      });
    });

    describe('remote 策略', () => {
      it('应该使用远程版本', async () => {
        const localProject = createTestProject({ id: 'proj-1', version: 5 });
        const remoteProject = createTestProject({
          id: 'proj-1',
          version: 7,
          name: 'Remote Name',
        });

        const result = await service.resolveConflict('proj-1', 'remote', localProject, remoteProject);

        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value.name).toBe('Remote Name');
        }
        expect(mockSyncService.update).not.toHaveBeenCalledWith({ hasConflict: false, conflictData: null });
      });

      it('remote 选择应完成并采用新鲜远端项目，不复活 tombstoned 本地任务', async () => {
        const taskId = 'task-tombstone-remote-choice';
        const localProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: taskId, title: 'Local deleted task' })],
        });
        const remoteProject = createTestProject({ id: 'proj-1', tasks: [createTestTask({ id: 'remote-live' })] });
        mockSyncService.getTombstoneIdsWithStatus.mockResolvedValueOnce({
          ids: new Set([taskId]),
          deletedAtByTaskId: new Map([[taskId, Date.now()]]),
          fromRemote: true,
          localCacheOnly: false,
          timestamp: Date.now(),
        });

        const result = await service.resolveConflict('proj-1', 'remote', localProject, remoteProject);

        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value.tasks.map(task => task.id)).toEqual(['remote-live']);
          expect(result.value.tasks.some(task => task.id === taskId)).toBe(false);
        }
      });

      it('远程项目为空时应该返回错误', async () => {
        const localProject = createTestProject({ id: 'proj-1' });

        const result = await service.resolveConflict('proj-1', 'remote', localProject);

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.message).toContain('远程项目数据不存在');
        }
      });
    });

    describe('durable completion boundary', () => {
      it('durable 尚未完成时策略层不得清除 active conflict 或弹出成功提示', async () => {
        const localProject = createTestProject({ id: 'proj-1', version: 5 });
        const remoteProject = createTestProject({ id: 'proj-1', version: 7 });

        const result = await service.resolveConflict('proj-1', 'local', localProject, remoteProject);

        expect(result.ok).toBe(true);
        expect(mockSyncService.update).not.toHaveBeenCalledWith({ hasConflict: false, conflictData: null });
        expect(mockToastService.success).not.toHaveBeenCalledWith('已使用本地版本', expect.anything());
      });

      it('durable 尚未完成时合并策略不得提前清除冲突或宣告合并完成', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          version: 5,
          tasks: [createTestTask({ id: 'task-1', title: 'Local Task' })],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          version: 7,
          tasks: [createTestTask({ id: 'task-2', title: 'Remote Task' })],
        });

        const result = await service.resolveConflict('proj-1', 'merge', localProject, remoteProject);

        expect(result.ok).toBe(true);
        expect(mockSyncService.update).not.toHaveBeenCalledWith({ hasConflict: false, conflictData: null });
        expect(mockToastService.success).not.toHaveBeenCalledWith('已保留两者', expect.anything());
        expect(mockToastService.info).not.toHaveBeenCalledWith('智能合并完成', expect.anything());
      });

      it('durable 尚未完成时保留两者不得提前清除冲突或宣告成功', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          version: 5,
          tasks: [createTestTask({ id: 'task-1', title: 'Local Task' })],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          version: 7,
          tasks: [createTestTask({ id: 'task-1', title: 'Remote Task' })],
        });

        const result = await service.resolveKeepBoth('proj-1', localProject, remoteProject);

        expect(result.ok).toBe(true);
        expect(mockSyncService.update).not.toHaveBeenCalledWith({ hasConflict: false, conflictData: null });
        expect(mockToastService.success).not.toHaveBeenCalled();
      });
      it('保留两者遇到永久 tombstone 时明确失败，不静默删除本地任务', async () => {
        const taskId = 'task-tombstone-keep-both';
        const localProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: taskId, title: 'Local deleted task' })],
        });
        const remoteProject = createTestProject({ id: 'proj-1' });
        mockSyncService.getTombstoneIdsWithStatus.mockResolvedValueOnce({
          ids: new Set([taskId]),
          deletedAtByTaskId: new Map([[taskId, Date.now()]]),
          fromRemote: true,
          localCacheOnly: false,
          timestamp: Date.now(),
        });

        const result = await service.resolveKeepBoth('proj-1', localProject, remoteProject);

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.details).toMatchObject({
            failureKind: 'remote-tombstone-blocked',
            action: 'merge',
            taskIds: [taskId],
          });
        }
      });

      it('保留两者遇到连接身份冲突时返回结构化失败并保全两端', async () => {
        const tasks = ['task-a', 'task-b', 'task-c'].map(id => createTestTask({ id }));
        const localProject = createTestProject({
          id: 'proj-1', tasks,
          connections: [{ id: 'conn-1', source: 'task-a', target: 'task-b', identityVersion: 2 }],
        });
        const remoteProject = createTestProject({
          id: 'proj-1', tasks,
          connections: [{ id: 'conn-1', source: 'task-a', target: 'task-c', identityVersion: 2 }],
        });
        const before = structuredClone({ localProject, remoteProject });

        await expect(service.resolveKeepBoth('proj-1', localProject, remoteProject)).resolves.toMatchObject({
          ok: false,
          error: {
            code: 'SYNC_CONFLICT',
            details: {
              failureKind: 'strict-connection-merge-blocked',
              projectId: 'proj-1', action: 'merge', originalEvidenceRetained: true,
              requiredDecision: 'local-remote-or-export',
            },
          },
        });
        expect({ localProject, remoteProject }).toEqual(before);
        expect(mockSyncService.update).not.toHaveBeenCalled();
        expect(mockToastService.success).not.toHaveBeenCalled();
      });

      it('durable 尚未完成时逐任务方案不得提前清除冲突', async () => {
        const localProject = createTestProject({ id: 'proj-1', version: 5 });
        const remoteProject = createTestProject({ id: 'proj-1', version: 7 });
        const result = await service.resolveConflictWithPlan(
          'proj-1',
          { taskChoices: {}, appliedBy: 'system' },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(true);
        expect(mockSyncService.update).not.toHaveBeenCalledWith({ hasConflict: false, conflictData: null });
      });

      it('remote 策略返回失败时不得清除 active conflict', async () => {
        const localProject = createTestProject({ id: 'proj-1' });

        const result = await service.resolveConflict('proj-1', 'remote', localProject);

        expect(result.ok).toBe(false);
        expect(mockSyncService.update).not.toHaveBeenCalledWith({ hasConflict: false, conflictData: null });
      });

      it('策略构造不得弹出策略级成功 toast，保留信息性修复提示', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: 'task-1' })],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: 'task-1', title: 'Different Title' })],
        });
        mockLayoutService.validateAndFixTree.mockReturnValueOnce({
          project: localProject,
          issues: ['Fixed orphan task'],
        });

        await service.resolveConflict('proj-1', 'merge', localProject, remoteProject);

        expect(mockToastService.success).not.toHaveBeenCalled();
        expect(mockToastService.info).toHaveBeenCalled();
      });
    });

    describe('merge 策略', () => {
      it('应该合并双方的更改', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          version: 5,
          tasks: [createTestTask({ id: 'task-1', title: 'Local Task' })],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          version: 7,
          tasks: [createTestTask({ id: 'task-2', title: 'Remote Task' })],
        });

        const result = await service.resolveConflict('proj-1', 'merge', localProject, remoteProject);

        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value.tasks.length).toBe(2);
          expect(result.value.version).toBe(8); // max(5, 7) + 1
        }
      });

      it('远程项目为空时应该返回错误', async () => {
        const localProject = createTestProject({ id: 'proj-1' });

        const result = await service.resolveConflict('proj-1', 'merge', localProject);

        expect(result.ok).toBe(false);
      });

      it('合并有问题时应该显示提示', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: 'task-1' })],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: 'task-1', title: 'Different Title' })],
        });

        mockLayoutService.validateAndFixTree.mockReturnValueOnce({
          project: { ...localProject },
          issues: ['Fixed orphan task'],
        });

        await service.resolveConflict('proj-1', 'merge', localProject, remoteProject);

        expect(mockToastService.info).toHaveBeenCalled();
      });
    });

    describe('逐任务计划策略', () => {
      it('逐任务 local 选择遇到永久 tombstone 时明确失败', async () => {
        const taskId = 'task-tombstone-plan-local';
        const localProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: taskId, title: 'Local deleted task' })],
        });
        const remoteProject = createTestProject({ id: 'proj-1' });
        mockSyncService.getTombstoneIdsWithStatus.mockResolvedValueOnce({
          ids: new Set([taskId]),
          deletedAtByTaskId: new Map([[taskId, Date.now()]]),
          fromRemote: true,
          localCacheOnly: false,
          timestamp: Date.now(),
        });

        const result = await service.resolveConflictWithPlan(
          'proj-1',
          { taskChoices: { [taskId]: 'local' }, appliedBy: 'user' },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.details).toMatchObject({
            failureKind: 'remote-tombstone-blocked',
            action: 'plan',
            taskIds: [taskId],
          });
        }
      });

      it('逐任务 remote 选择仍可通过 tombstone 删除原任务', async () => {
        const taskId = 'task-tombstone-plan-remote';
        const localProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: taskId, title: 'Local deleted task' })],
        });
        const remoteProject = createTestProject({ id: 'proj-1' });
        mockSyncService.getTombstoneIdsWithStatus.mockResolvedValueOnce({
          ids: new Set([taskId]),
          deletedAtByTaskId: new Map([[taskId, Date.now()]]),
          fromRemote: true,
          localCacheOnly: false,
          timestamp: Date.now(),
        });

        const result = await service.resolveConflictWithPlan(
          'proj-1',
          { taskChoices: { [taskId]: 'remote' }, appliedBy: 'user' },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value.tasks.some(task => task.id === taskId)).toBe(false);
      });

      it('应该按任务分别采用本地或云端版本', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          version: 2,
          tasks: [
            createTestTask({
              id: 'task-1',
              title: 'Local Task',
              content: 'local body',
              updatedAt: '2025-01-01T00:00:00.000Z',
            }),
            createTestTask({ id: 'task-2', title: 'Only Local' }),
          ],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          version: 3,
          tasks: [
            createTestTask({
              id: 'task-1',
              title: 'Remote Task',
              content: 'remote body',
              updatedAt: '2025-01-02T00:00:00.000Z',
            }),
            createTestTask({ id: 'task-3', title: 'Only Remote' }),
          ],
        });

        const result = await service.resolveConflictWithPlan(
          'proj-1',
          {
            taskChoices: {
              'task-1': 'remote',
              'task-2': 'local',
              'task-3': 'remote',
            },
            appliedBy: 'mixed',
          },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value.version).toBe(4);
          expect(result.value.tasks.find(task => task.id === 'task-1')?.title).toBe('Remote Task');
          expect(result.value.tasks.some(task => task.id === 'task-2')).toBe(true);
          expect(result.value.tasks.some(task => task.id === 'task-3')).toBe(true);
        }
        expect(mockSyncService.update).not.toHaveBeenCalledWith({ hasConflict: false, conflictData: null });
      });

      it('显式选择版本时不应额外创建冲突副本', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({
            id: 'task-1',
            title: '原任务',
            content: 'Common prefix here 111222333444555666777888999000 unique local numbers',
            updatedAt: '2025-01-01T00:00:00.000Z',
          })],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({
            id: 'task-1',
            title: '原任务',
            content: 'Common prefix here @@##$$%%^^&&**()!!~~``|| unique remote symbols',
            updatedAt: '2025-01-02T00:00:00.000Z',
          })],
        });

        const result = await service.resolveConflictWithPlan(
          'proj-1',
          {
            taskChoices: { 'task-1': 'remote' },
            appliedBy: 'user',
          },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value.tasks.find(task => task.id === 'task-1')?.content).toContain('remote symbols');
          expect(result.value.tasks.filter(task => task.title.includes('(冲突副本)'))).toHaveLength(0);
        }
      });

      it('local-only 和 remote-only 任务也应支持按计划覆写', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: 'task-local-only', title: 'Only Local' })],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          tasks: [createTestTask({ id: 'task-remote-only', title: 'Only Remote' })],
        });

        const result = await service.resolveConflictWithPlan(
          'proj-1',
          {
            taskChoices: {
              'task-local-only': 'remote',
              'task-remote-only': 'local',
            },
            appliedBy: 'user',
          },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value.tasks.some(task => task.id === 'task-local-only')).toBe(false);
          expect(result.value.tasks.some(task => task.id === 'task-remote-only')).toBe(false);
        }
      });
    });

    describe('连接身份计划', () => {
      it('v1 端点冲突可按计划保留本地记录并丢弃未选候选', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          connections: [{
            id: 'conn-local', source: 'task-a', target: 'task-b',
            title: '本地连接', identityVersion: 1,
            localOnlyEvidence: { keep: true },
          } as never],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          connections: [{
            id: 'conn-remote', source: 'task-a', target: 'task-b',
            title: '云端连接', identityVersion: 1,
          }],
        });

        const result = await service.resolveConflictWithPlan(
          'proj-1',
          {
            taskChoices: {},
            connectionChoices: { 'conn-local': 'local' },
            appliedBy: 'user',
          },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value.connections).toEqual([
            expect.objectContaining({
              id: 'conn-local', title: '本地连接', identityVersion: 1,
              localOnlyEvidence: { keep: true },
            }),
          ]);
          expect(result.value.connections.some(connection => connection.id === 'conn-remote')).toBe(false);
        }
      });

      it('缺少连接侧选择时保持 strict fail-closed，并保留双边原件', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          connections: [{ id: 'conn-local', source: 'task-a', target: 'task-b', identityVersion: 1 }],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          connections: [{ id: 'conn-remote', source: 'task-a', target: 'task-b', identityVersion: 1 }],
        });

        const result = await service.resolveConflictWithPlan(
          'proj-1',
          { taskChoices: {}, appliedBy: 'system' },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error).toMatchObject({
            code: 'SYNC_CONFLICT',
            details: {
              failureKind: 'strict-connection-merge-blocked',
              originalEvidenceRetained: true,
            },
          });
        }
      });

      it('选择不存在的连接侧时返回 invalid plan，而不是静默删除记录', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          connections: [{ id: 'conn-local', source: 'task-a', target: 'task-b', identityVersion: 1 }],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          connections: [{ id: 'conn-remote', source: 'task-a', target: 'task-b', identityVersion: 1 }],
        });

        const result = await service.resolveConflictWithPlan(
          'proj-1',
          {
            taskChoices: {},
            connectionChoices: { 'conn-remote': 'local' },
            appliedBy: 'user',
          },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.details).toMatchObject({
            failureKind: 'invalid-connection-resolution-plan',
            originalEvidenceRetained: true,
          });
        }
      });

      it('活跃侧不能按计划覆盖另一侧同 ID tombstone', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          connections: [{ id: 'conn-1', source: 'task-a', target: 'task-b', title: '本地活跃', identityVersion: 2 }],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          connections: [{
            id: 'conn-1', source: 'task-a', target: 'task-b', title: '云端删除',
            identityVersion: 2, deletedAt: '2026-03-30T00:10:00.000Z',
          }],
        });

        const result = await service.resolveConflictWithPlan(
          'proj-1',
          {
            taskChoices: {},
            connectionChoices: { 'conn-1': 'local' },
            appliedBy: 'user',
          },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.details).toMatchObject({
            failureKind: 'invalid-connection-resolution-plan',
            originalEvidenceRetained: true,
          });
        }
      });

      it('同 ID 的端点冲突可按计划保留云端记录', async () => {
        const localProject = createTestProject({
          id: 'proj-1',
          connections: [{ id: 'conn-1', source: 'task-a', target: 'task-b', title: '本地', identityVersion: 2 }],
        });
        const remoteProject = createTestProject({
          id: 'proj-1',
          connections: [{ id: 'conn-1', source: 'task-a', target: 'task-c', title: '云端', identityVersion: 2 }],
        });

        const result = await service.resolveConflictWithPlan(
          'proj-1',
          {
            taskChoices: {},
            connectionChoices: { 'conn-1': 'remote' },
            appliedBy: 'user',
          },
          localProject,
          remoteProject,
        );

        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value.connections).toEqual([
            expect.objectContaining({ id: 'conn-1', source: 'task-a', target: 'task-c', title: '云端', identityVersion: 2 }),
          ]);
        }
      });
    });
  });
}
