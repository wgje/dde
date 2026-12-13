import { beforeEach, describe, expect, it } from 'vitest';

import type { Connection, Project } from '../models';
import { CONNECTION_RELATION_AMBIGUOUS, TaskConnectionService } from './task-connection.service';
import {
  createProject,
  createTaskConnectionServiceSpecContext,
  type TaskConnectionServiceSpecContext,
} from './task-connection.service.spec-helpers';
import {
  registerTaskConnectionRelinkSpecs,
  type TaskConnectionRelinkSpecContext,
} from './task-connection-relink.spec-helpers';

const BASE_CONNECTION_UPDATED_AT = '2026-04-10T00:00:00.000Z';

describe('TaskConnectionService', () => {
  let service: TaskConnectionService;
  let activeProject: Project;
  let recorder: TaskConnectionServiceSpecContext['recorder'];
  let connectionIdentityCapability: TaskConnectionServiceSpecContext['connectionIdentityCapability'];

  beforeEach(() => {
    activeProject = createProject();
    const context = createTaskConnectionServiceSpecContext({
      getActiveProject: () => activeProject,
      setActiveProject: project => {
        activeProject = project;
      },
    });

    service = context.service;
    recorder = context.recorder;
    connectionIdentityCapability = context.connectionIdentityCapability;
  });

  function getRelinkSpecContext(): TaskConnectionRelinkSpecContext {
    return {
      service,
      recorder,
      getActiveProject: () => activeProject,
      setActiveProject: project => {
        activeProject = project;
      },
    };
  }

  it('addCrossTreeConnection 创建新连接时应走本地持久化路径并写入 updatedAt', async () => {
    const saved = await service.addCrossTreeConnection('task-1', 'task-2');

    expect(saved).toBe(true);
    expect(recorder.recordAndUpdateDurably).toHaveBeenCalledWith(expect.any(Function), {
      updateType: 'structure',
    });
    expect(recorder.recordAndUpdate).not.toHaveBeenCalled();
    expect(activeProject.connections).toHaveLength(1);
    expect(activeProject.connections[0]).toEqual(expect.objectContaining({
      source: 'task-1',
      target: 'task-2',
      updatedAt: expect.any(String),
      identityVersion: 1,
    }));
    expect(connectionIdentityCapability.currentWriteVersion).toHaveBeenCalled();
    expect(connectionIdentityCapability.warm).not.toHaveBeenCalled();
  });

  it('addCrossTreeConnection 仅在服务端显式 dual/hard 能力下写 v2', async () => {
    connectionIdentityCapability.currentWriteVersion.mockReturnValueOnce(2);

    const saved = await service.addCrossTreeConnection('task-1', 'task-2');

    expect(saved).toBe(true);
    expect(activeProject.connections[0]).toEqual(expect.objectContaining({
      source: 'task-1',
      target: 'task-2',
      identityVersion: 2,
    }));
  });

  it('addCrossTreeConnection 默认入口本地持久化失败时不提交 UI 连接', async () => {
    recorder.recordAndUpdateDurably.mockResolvedValueOnce(false);

    const saved = await service.addCrossTreeConnection('task-1', 'task-2');

    expect(saved).toBe(false);
    expect(recorder.recordAndUpdate).not.toHaveBeenCalled();
    expect(activeProject.connections).toHaveLength(0);
  });

  it('addCrossTreeConnection 每次新增都生成独立关系 ID，不合并同端点关系', async () => {
    await service.addCrossTreeConnection('task-1', 'task-2');
    await service.addCrossTreeConnection('task-1', 'task-2');

    expect(activeProject.connections).toHaveLength(2);
    const [first, second] = activeProject.connections;
    expect(first.id).toBeTruthy();
    expect(second.id).toBeTruthy();
    expect(first.id).not.toBe(second.id);
    expect(first).toMatchObject({ source: 'task-1', target: 'task-2' });
    expect(second).toMatchObject({ source: 'task-1', target: 'task-2' });
  });

  it('addCrossTreeConnection 遇到软删历史时应保留历史并创建新的活跃连接', async () => {
    const deleted = {
      id: 'conn-1',
      source: 'task-1',
      target: 'task-2',
      deletedAt: '2026-04-10T01:00:00.000Z',
      updatedAt: BASE_CONNECTION_UPDATED_AT,
    };
    activeProject = createProject([deleted]);

    await service.addCrossTreeConnection('task-1', 'task-2');

    expect(activeProject.connections).toHaveLength(2);
    expect(activeProject.connections.find(c => c.id === 'conn-1')).toEqual(deleted);
    const created = activeProject.connections.find(c => c.id !== 'conn-1');
    expect(created).toEqual(expect.objectContaining({
      source: 'task-1',
      target: 'task-2',
      updatedAt: expect.any(String),
    }));
    expect(created?.deletedAt).toBeUndefined();
  });

  it('addCrossTreeConnection 同端点已有 active+deleted 历史时保留全部原行并新增独立关系', async () => {
    const deleted = {
      id: 'conn-deleted',
      source: 'task-1',
      target: 'task-2',
      deletedAt: '2026-04-10T01:00:00.000Z',
      updatedAt: '2026-04-10T01:00:00.000Z',
    };
    const active = {
      id: 'conn-active',
      source: 'task-1',
      target: 'task-2',
      title: 'existing',
      updatedAt: '2026-04-10T02:00:00.000Z',
    };
    activeProject = createProject([deleted, active]);

    const saved = await service.addCrossTreeConnection('task-1', 'task-2');

    expect(saved).toBe(true);
    expect(activeProject.connections).toHaveLength(3);
    expect(activeProject.connections.find(c => c.id === 'conn-deleted')).toEqual(deleted);
    expect(activeProject.connections.find(c => c.id === 'conn-active')).toEqual(active);
    const created = activeProject.connections.find(c => !['conn-deleted', 'conn-active'].includes(c.id));
    expect(created).toMatchObject({ source: 'task-1', target: 'task-2', updatedAt: expect.any(String) });
    expect(created?.deletedAt).toBeUndefined();
  });

  it('addCrossTreeConnection 同端点已有多条 active 时继续新增，不推测 tombstone', async () => {
    const first = { id: 'conn-active-old', source: 'task-1', target: 'task-2', updatedAt: '2026-04-10T01:00:00.000Z' };
    const second = { id: 'conn-active-new', source: 'task-1', target: 'task-2', updatedAt: '2026-04-10T02:00:00.000Z' };
    activeProject = createProject([first, second]);

    const saved = await service.addCrossTreeConnection('task-1', 'task-2');

    expect(saved).toBe(true);
    expect(activeProject.connections).toHaveLength(3);
    expect(activeProject.connections.find(c => c.id === 'conn-active-old')).toEqual(first);
    expect(activeProject.connections.find(c => c.id === 'conn-active-new')).toEqual(second);
    const created = activeProject.connections.find(c => !['conn-active-old', 'conn-active-new'].includes(c.id));
    expect(created).toMatchObject({ source: 'task-1', target: 'task-2', updatedAt: expect.any(String) });
    expect(created?.deletedAt).toBeUndefined();
  });

  it('addCrossTreeConnection 恢复前应先校验端点，避免恢复 self-link', async () => {
    const deletedSelfLink = {
      id: 'conn-self-deleted',
      source: 'task-1',
      target: 'task-1',
      deletedAt: '2026-04-10T01:00:00.000Z',
      updatedAt: BASE_CONNECTION_UPDATED_AT,
    };
    activeProject = createProject([deletedSelfLink]);

    const saved = await service.addCrossTreeConnection('task-1', 'task-1');

    expect(saved).toBe(false);
    expect(activeProject.connections).toEqual([deletedSelfLink]);
  });

  it('addCrossTreeConnection 不应连接已删除任务', async () => {
    activeProject = createProject();
    activeProject.tasks = activeProject.tasks.map(task => (
      task.id === 'task-2'
        ? { ...task, deletedAt: '2026-04-10T01:00:00.000Z' }
        : task
    ));

    const saved = await service.addCrossTreeConnection('task-1', 'task-2');

    expect(saved).toBe(false);
    expect(activeProject.connections).toHaveLength(0);
  });

  it('addCrossTreeConnection 允许与 parentId 端点重合的独立业务关联', async () => {
    activeProject = createProject();
    activeProject.tasks = activeProject.tasks.map(task => (
      task.id === 'task-2'
        ? { ...task, parentId: 'task-1' }
        : task
    ));

    const saved = await service.addCrossTreeConnection('task-1', 'task-2', 'reference');

    expect(saved).toBe(true);
    expect(activeProject.connections).toHaveLength(1);
    expect(activeProject.connections[0]).toMatchObject({
      source: 'task-1',
      target: 'task-2',
      relationKind: 'reference',
    });
    expect(activeProject.tasks.find(task => task.id === 'task-2')?.parentId).toBe('task-1');
  });

  it('addCrossTreeConnection 在持久化阶段端点失效时返回 false 且零变更', async () => {
    recorder.recordAndUpdateDurably.mockImplementationOnce(async (mutator: (project: Project) => Project) => {
      activeProject = {
        ...activeProject,
        tasks: activeProject.tasks.map(task => (
          task.id === 'task-2' ? { ...task, deletedAt: '2026-04-10T03:00:00.000Z' } : task
        )),
      };
      activeProject = mutator(activeProject);
      return true;
    });

    const saved = await service.addCrossTreeConnection('task-1', 'task-2');

    expect(saved).toBe(false);
    expect(activeProject.connections).toHaveLength(0);
  });

  it('removeConnection 软删时应走本地持久化路径并刷新 updatedAt', async () => {
    activeProject = createProject([
      {
        id: 'conn-1',
        source: 'task-1',
        target: 'task-2',
        updatedAt: BASE_CONNECTION_UPDATED_AT,
      },
    ]);

    const saved = await service.removeConnection('task-1', 'task-2');

    expect(saved).toBe(true);
    expect(recorder.recordAndUpdateDurably).toHaveBeenCalledWith(expect.any(Function), {
      updateType: 'structure',
    });
    expect(recorder.recordAndUpdate).not.toHaveBeenCalled();
    expect(activeProject.connections[0].deletedAt).toBeTruthy();
    expect(activeProject.connections[0].updatedAt).toBeTruthy();
    expect(activeProject.connections[0].updatedAt).not.toBe(BASE_CONNECTION_UPDATED_AT);
  });

  it('removeConnection 默认入口本地持久化失败时不提交 UI 软删', async () => {
    activeProject = createProject([
      {
        id: 'conn-1',
        source: 'task-1',
        target: 'task-2',
        updatedAt: BASE_CONNECTION_UPDATED_AT,
      },
    ]);
    recorder.recordAndUpdateDurably.mockResolvedValueOnce(false);

    const saved = await service.removeConnection('task-1', 'task-2');

    expect(saved).toBe(false);
    expect(recorder.recordAndUpdate).not.toHaveBeenCalled();
    expect(activeProject.connections[0].deletedAt).toBeUndefined();
  });

  it('removeConnection 遇到同端点 active+deleted 混排时只应软删 active 记录', async () => {
    const deleted = {
      id: 'conn-deleted',
      source: 'task-1',
      target: 'task-2',
      deletedAt: '2026-04-10T01:00:00.000Z',
      updatedAt: '2026-04-10T01:00:00.000Z',
    };
    const active = {
      id: 'conn-active',
      source: 'task-1',
      target: 'task-2',
      updatedAt: '2026-04-10T02:00:00.000Z',
    };
    activeProject = createProject([deleted, active]);

    await service.removeConnection('task-1', 'task-2');

    expect(activeProject.connections.find(c => c.id === 'conn-deleted')).toEqual(deleted);
    expect(activeProject.connections.find(c => c.id === 'conn-active')?.deletedAt).toBeTruthy();
  });

  it('removeConnection 缺少关系 ID 且同端点多条 active 时抛出 typed ambiguity 且零变更', async () => {
    const first = { id: 'conn-active-old', source: 'task-1', target: 'task-2', updatedAt: '2026-04-10T01:00:00.000Z' };
    const second = { id: 'conn-active-new', source: 'task-1', target: 'task-2', updatedAt: '2026-04-10T02:00:00.000Z' };
    activeProject = createProject([first, second]);

    await expect(service.removeConnection('task-1', 'task-2'))
      .rejects.toMatchObject({ code: CONNECTION_RELATION_AMBIGUOUS });

    expect(recorder.recordAndUpdateDurably).not.toHaveBeenCalled();
    expect(activeProject.connections).toEqual([first, second]);
  });

  it('removeConnection 指定陈旧关系 ID 时零变更', async () => {
    const relation = { id: 'relation-a', source: 'task-1', target: 'task-2', updatedAt: BASE_CONNECTION_UPDATED_AT };
    activeProject = createProject([relation]);

    const saved = await service.removeConnectionDurably('task-1', 'task-2', 'relation-stale');

    expect(saved).toBe(false);
    expect(recorder.recordAndUpdateDurably).not.toHaveBeenCalled();
    expect(activeProject.connections).toEqual([relation]);
  });

  it('removeConnection 按关系 ID 只软删目标关系并保留同端点其他关系', async () => {
    activeProject = createProject([
      { id: 'relation-a', source: 'task-1', target: 'task-2', title: 'A', updatedAt: '2026-04-10T01:00:00.000Z' },
      { id: 'relation-b', source: 'task-1', target: 'task-2', title: 'B', updatedAt: '2026-04-10T02:00:00.000Z' },
    ]);

    const saved = await service.removeConnectionDurably('task-1', 'task-2', 'relation-a');

    expect(saved).toBe(true);
    expect(activeProject.connections.find(c => c.id === 'relation-a')?.deletedAt).toEqual(expect.any(String));
    expect(activeProject.connections.find(c => c.id === 'relation-b')).toEqual(
      expect.objectContaining({ title: 'B', updatedAt: '2026-04-10T02:00:00.000Z' }),
    );
    expect(activeProject.connections.find(c => c.id === 'relation-b')?.deletedAt).toBeUndefined();
  });

  it('updateConnectionContent 更新内容时应走本地持久化路径并刷新 updatedAt', async () => {
    activeProject = createProject([
      {
        id: 'conn-1',
        source: 'task-1',
        target: 'task-2',
        title: 'Old',
        description: 'Old description',
        updatedAt: BASE_CONNECTION_UPDATED_AT,
      },
    ]);

    const saved = await service.updateConnectionContent('task-1', 'task-2', 'New', 'New description');

    expect(saved).toBe(true);
    expect(recorder.recordAndUpdateDurably).toHaveBeenCalledWith(expect.any(Function), {
      updateType: 'structure',
    });
    expect(recorder.recordAndUpdateDebounced).not.toHaveBeenCalled();
    expect(activeProject.connections[0]).toEqual(expect.objectContaining({
      title: 'New',
      description: 'New description',
      updatedAt: expect.any(String),
    }));
    expect(activeProject.connections[0].updatedAt).not.toBe(BASE_CONNECTION_UPDATED_AT);
  });

  it('updateConnectionContent 显式关联类型时按关系 ID 写入 relationKind', async () => {
    activeProject = createProject([
      {
        id: 'conn-1',
        source: 'task-1',
        target: 'task-2',
        title: 'Old',
        description: 'Old description',
        updatedAt: BASE_CONNECTION_UPDATED_AT,
      },
    ]);

    const saved = await service.updateConnectionContent(
      'task-1', 'task-2', 'Old', 'Old description', 'conn-1', 'dependency',
    );

    expect(saved).toBe(true);
    expect(activeProject.connections[0]).toMatchObject({ relationKind: 'dependency' });
  });

  it('refuses classification without a connection ID even when the endpoints are unique', async () => {
    const connection = { id: 'conn-1', source: 'task-1', target: 'task-2', title: 'Existing' };
    activeProject = createProject([connection]);

    await expect(service.updateConnectionContent(
      'task-1', 'task-2', 'Existing', '', undefined, 'dependency',
    )).resolves.toBe(false);
    expect(recorder.recordAndUpdateDurably).not.toHaveBeenCalled();
    expect(activeProject.connections[0]).toBe(connection);
  });

  it('updateConnectionContent 未显式分类时保留 legacy undefined，不自动推断', async () => {
    activeProject = createProject([
      {
        id: 'conn-1',
        source: 'task-1',
        target: 'task-2',
        title: 'Old',
        description: 'Old description',
        updatedAt: BASE_CONNECTION_UPDATED_AT,
      },
    ]);

    const saved = await service.updateConnectionContent('task-1', 'task-2', 'New', 'New description', 'conn-1');

    expect(saved).toBe(true);
    expect(activeProject.connections[0].relationKind).toBeUndefined();
  });

  it('updateConnectionContent 默认入口本地持久化失败时不提交 UI 内容变更', async () => {
    activeProject = createProject([
      {
        id: 'conn-1',
        source: 'task-1',
        target: 'task-2',
        title: 'Old',
        description: 'Old description',
        updatedAt: BASE_CONNECTION_UPDATED_AT,
      },
    ]);
    recorder.recordAndUpdateDurably.mockResolvedValueOnce(false);

    const saved = await service.updateConnectionContent('task-1', 'task-2', 'New', 'New description');

    expect(saved).toBe(false);
    expect(recorder.recordAndUpdateDebounced).not.toHaveBeenCalled();
    expect(activeProject.connections[0]).toEqual(expect.objectContaining({
      title: 'Old',
      description: 'Old description',
    }));
  });

  it('updateConnectionContent 遇到同端点 active+deleted 混排时只应改 active 记录', async () => {
    const deleted = {
      id: 'conn-deleted',
      source: 'task-1',
      target: 'task-2',
      title: 'Deleted title',
      description: 'Deleted description',
      deletedAt: '2026-04-10T01:00:00.000Z',
      updatedAt: '2026-04-10T01:00:00.000Z',
    };
    activeProject = createProject([
      deleted,
      {
        id: 'conn-active',
        source: 'task-1',
        target: 'task-2',
        title: 'Active title',
        description: 'Active description',
        updatedAt: '2026-04-10T02:00:00.000Z',
      },
    ]);

    await service.updateConnectionContent('task-1', 'task-2', 'New title', 'New description');

    expect(activeProject.connections.find(c => c.id === 'conn-deleted')).toEqual(deleted);
    expect(activeProject.connections.find(c => c.id === 'conn-active')).toEqual(expect.objectContaining({
      title: 'New title',
      description: 'New description',
    }));
  });

  it('updateConnectionContent 缺少关系 ID 且同端点多条 active 时抛出 typed ambiguity 且零变更', async () => {
    const first = { id: 'conn-active-old', source: 'task-1', target: 'task-2', title: 'Old title', updatedAt: '2026-04-10T01:00:00.000Z' };
    const second = { id: 'conn-active-new', source: 'task-1', target: 'task-2', title: 'Newer title', updatedAt: '2026-04-10T02:00:00.000Z' };
    activeProject = createProject([first, second]);

    await expect(service.updateConnectionContent('task-1', 'task-2', 'Merged title', 'Merged description'))
      .rejects.toMatchObject({ code: CONNECTION_RELATION_AMBIGUOUS });

    expect(recorder.recordAndUpdateDurably).not.toHaveBeenCalled();
    expect(activeProject.connections).toEqual([first, second]);
  });

  it('updateConnectionContent 指定关系 ID 时只更新该关系内容并保留未知字段', async () => {
    const first = {
      id: 'relation-a',
      source: 'task-1',
      target: 'task-2',
      title: 'A',
      description: 'first',
      updatedAt: BASE_CONNECTION_UPDATED_AT,
      futureMeta: { keep: true },
    } as unknown as Connection;
    const second = {
      id: 'relation-b',
      source: 'task-1',
      target: 'task-2',
      title: 'B',
      description: 'second',
      updatedAt: BASE_CONNECTION_UPDATED_AT,
    };
    activeProject = createProject([first, second]);

    const saved = await service.updateConnectionContentDurably('task-1', 'task-2', 'changed', 'changed', 'relation-a');

    expect(saved).toBe(true);
    expect(activeProject.connections).toHaveLength(2);
    expect(activeProject.connections[0]).toMatchObject({
      id: 'relation-a',
      title: 'changed',
      description: 'changed',
      futureMeta: { keep: true },
    });
    expect(activeProject.connections[0].updatedAt).not.toBe(BASE_CONNECTION_UPDATED_AT);
    expect(activeProject.connections[1]).toEqual(second);
  });

  it('updateConnectionContent 指定陈旧关系 ID 时零变更', async () => {
    const relation = { id: 'relation-a', source: 'task-1', target: 'task-2', title: 'A', updatedAt: BASE_CONNECTION_UPDATED_AT };
    activeProject = createProject([relation]);

    const saved = await service.updateConnectionContentDurably('task-1', 'task-2', 'changed', 'changed', 'relation-stale');

    expect(saved).toBe(false);
    expect(recorder.recordAndUpdateDurably).not.toHaveBeenCalled();
    expect(activeProject.connections).toEqual([relation]);
  });

  it('updateConnectionContent 按关系 ID 只更新目标关系并保留同端点其他内容', async () => {
    activeProject = createProject([
      { id: 'relation-a', source: 'task-1', target: 'task-2', title: 'A title', description: 'A description', updatedAt: '2026-04-10T01:00:00.000Z' },
      { id: 'relation-b', source: 'task-1', target: 'task-2', title: 'B title', description: 'B description', updatedAt: '2026-04-10T02:00:00.000Z' },
    ]);

    const saved = await service.updateConnectionContentDurably(
      'task-1', 'task-2', 'A updated', 'A updated description', 'relation-a',
    );

    expect(saved).toBe(true);
    expect(activeProject.connections.find(c => c.id === 'relation-a')).toEqual(expect.objectContaining({
      title: 'A updated',
      description: 'A updated description',
    }));
    expect(activeProject.connections.find(c => c.id === 'relation-b')).toEqual(expect.objectContaining({
      title: 'B title',
      description: 'B description',
      updatedAt: '2026-04-10T02:00:00.000Z',
    }));
  });

  registerTaskConnectionRelinkSpecs(getRelinkSpecContext);
});
