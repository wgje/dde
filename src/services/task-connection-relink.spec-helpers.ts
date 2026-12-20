import { expect, it } from 'vitest';

import type { Connection, Project } from '../models';
import { CONNECTION_RELATION_AMBIGUOUS } from './task-connection.service';
import { createProject, type TaskConnectionServiceSpecContext } from './task-connection.service.spec-helpers';

const BASE_CONNECTION_UPDATED_AT = '2026-04-10T00:00:00.000Z';

export interface TaskConnectionRelinkSpecContext {
  service: TaskConnectionServiceSpecContext['service'];
  recorder: TaskConnectionServiceSpecContext['recorder'];
  getActiveProject(): Project;
  setActiveProject(project: Project): void;
}

export function registerTaskConnectionRelinkSpecs(
  getContext: () => TaskConnectionRelinkSpecContext,
): void {
  it('relinkCrossTreeConnection 按原关系 ID 原地重连并只推进 updatedAt', async () => {
    const relation = {
      id: 'conn-1',
      source: 'task-1',
      target: 'task-2',
      title: 'keep-title',
      description: 'keep-body',
      updatedAt: BASE_CONNECTION_UPDATED_AT,
      futureMeta: { keep: true },
    } as unknown as Connection;
    const { service, recorder, getActiveProject, setActiveProject } = getContext();
    setActiveProject(createProject([relation]));

    const saved = await service.relinkCrossTreeConnection('task-1', 'task-2', 'task-3', 'task-4', 'conn-1');
    const activeProject = getActiveProject();

    expect(saved).toBe(true);
    expect(recorder.recordAndUpdateDurably).toHaveBeenCalledWith(expect.any(Function), {
      updateType: 'structure',
    });
    expect(recorder.recordAndUpdate).not.toHaveBeenCalled();
    expect(activeProject.connections).toHaveLength(1);
    expect(activeProject.connections[0]).toMatchObject({
      id: 'conn-1',
      source: 'task-3',
      target: 'task-4',
      title: 'keep-title',
      description: 'keep-body',
      futureMeta: { keep: true },
    });
    expect(activeProject.connections[0].deletedAt).toBeUndefined();
    expect(activeProject.connections[0].updatedAt).not.toBe(BASE_CONNECTION_UPDATED_AT);
  });

  it('relinkCrossTreeConnection 目标端点已有平行 active 关系时不取消也不收口', async () => {
    const oldRelation = { id: 'conn-old', source: 'task-1', target: 'task-2', updatedAt: BASE_CONNECTION_UPDATED_AT };
    const targetA = { id: 'conn-target-a', source: 'task-3', target: 'task-4', updatedAt: '2026-04-10T02:00:00.000Z' };
    const targetB = { id: 'conn-target-b', source: 'task-3', target: 'task-4', updatedAt: '2026-04-10T03:00:00.000Z' };
    const { service, getActiveProject, setActiveProject } = getContext();
    setActiveProject(createProject([oldRelation, targetA, targetB]));

    const saved = await service.relinkCrossTreeConnectionDurably(
      'task-1', 'task-2', 'task-3', 'task-4', 'conn-old',
    );
    const activeProject = getActiveProject();

    expect(saved).toBe(true);
    expect(activeProject.connections).toHaveLength(3);
    expect(activeProject.connections.find(c => c.id === 'conn-old')).toEqual(
      expect.objectContaining({ source: 'task-3', target: 'task-4' }),
    );
    expect(activeProject.connections.find(c => c.id === 'conn-old')?.deletedAt).toBeUndefined();
    expect(activeProject.connections.find(c => c.id === 'conn-target-a')).toEqual(targetA);
    expect(activeProject.connections.find(c => c.id === 'conn-target-b')).toEqual(targetB);
  });

  it('relinkCrossTreeConnection 不吞并同端点软删历史', async () => {
    const oldRelation = { id: 'conn-1', source: 'task-1', target: 'task-2', updatedAt: BASE_CONNECTION_UPDATED_AT };
    const deletedTarget = {
      id: 'conn-deleted',
      source: 'task-3',
      target: 'task-4',
      deletedAt: '2026-04-10T01:00:00.000Z',
      updatedAt: '2026-04-10T01:00:00.000Z',
    };
    const { service, getActiveProject, setActiveProject } = getContext();
    setActiveProject(createProject([oldRelation, deletedTarget]));

    const saved = await service.relinkCrossTreeConnectionDurably(
      'task-1', 'task-2', 'task-3', 'task-4', 'conn-1',
    );

    expect(saved).toBe(true);
    expect(getActiveProject().connections).toHaveLength(2);
    expect(getActiveProject().connections.find(c => c.id === 'conn-1')).toEqual(
      expect.objectContaining({ source: 'task-3', target: 'task-4' }),
    );
    expect(getActiveProject().connections.find(c => c.id === 'conn-deleted')).toEqual(deletedTarget);
  });

  it('relinkCrossTreeConnection 缺少关系 ID 且旧端点多条 active 时抛出 typed ambiguity 且零变更', async () => {
    const first = { id: 'relation-a', source: 'old-source', target: 'old-target', updatedAt: BASE_CONNECTION_UPDATED_AT };
    const second = { id: 'relation-b', source: 'old-source', target: 'old-target', updatedAt: BASE_CONNECTION_UPDATED_AT };
    const { service, recorder, getActiveProject, setActiveProject } = getContext();
    setActiveProject(createProject([first, second]));

    await expect(service.relinkCrossTreeConnectionDurably(
      'old-source', 'old-target', 'new-source', 'new-target',
    )).rejects.toMatchObject({ code: CONNECTION_RELATION_AMBIGUOUS });

    expect(recorder.recordAndUpdateDurably).not.toHaveBeenCalled();
    expect(getActiveProject().connections).toEqual([first, second]);
  });

  it('relinkCrossTreeConnection 在新端点非法时不应删除旧关系或恢复无效目标', async () => {
    const oldRelation = { id: 'conn-old', source: 'task-1', target: 'task-2', updatedAt: BASE_CONNECTION_UPDATED_AT };
    const invalidDeleted = {
      id: 'conn-invalid-deleted',
      source: 'task-3',
      target: 'task-3',
      deletedAt: '2026-04-10T01:00:00.000Z',
      updatedAt: '2026-04-10T01:00:00.000Z',
    };
    const { service, recorder, getActiveProject, setActiveProject } = getContext();
    setActiveProject(createProject([oldRelation, invalidDeleted]));

    const saved = await service.relinkCrossTreeConnection('task-1', 'task-2', 'task-3', 'task-3');

    expect(saved).toBe(false);
    expect(recorder.recordAndUpdateDurably).not.toHaveBeenCalled();
    expect(getActiveProject().connections).toEqual([oldRelation, invalidDeleted]);
  });

  it('relinkCrossTreeConnection 不应重连到已删除任务', async () => {
    const oldRelation = { id: 'conn-old', source: 'task-1', target: 'task-2', updatedAt: BASE_CONNECTION_UPDATED_AT };
    const { service, recorder, getActiveProject, setActiveProject } = getContext();
    const project = createProject([oldRelation]);
    project.tasks = project.tasks.map(task => (
      task.id === 'task-4'
        ? { ...task, deletedAt: '2026-04-10T01:00:00.000Z' }
        : task
    ));
    setActiveProject(project);

    const saved = await service.relinkCrossTreeConnection('task-1', 'task-2', 'task-3', 'task-4');

    expect(saved).toBe(false);
    expect(recorder.recordAndUpdateDurably).not.toHaveBeenCalled();
    expect(getActiveProject().connections).toEqual([oldRelation]);
  });

  it('relinkCrossTreeConnection 只改变关系端点，不把 parentId 结构改写成业务连线', async () => {
    const oldRelation = { id: 'conn-old', source: 'task-3', target: 'task-4', updatedAt: BASE_CONNECTION_UPDATED_AT };
    const { service, recorder, getActiveProject, setActiveProject } = getContext();
    const project = createProject([oldRelation]);
    project.tasks = project.tasks.map(task => (
      task.id === 'task-2'
        ? { ...task, parentId: 'task-1' }
        : task
    ));
    setActiveProject(project);

    const saved = await service.relinkCrossTreeConnection('task-3', 'task-4', 'task-1', 'task-2');

    expect(saved).toBe(true);
    expect(recorder.recordAndUpdateDurably).toHaveBeenCalledTimes(1);
    expect(getActiveProject().connections).toHaveLength(1);
    expect(getActiveProject().connections[0]).toMatchObject({
      id: 'conn-old', source: 'task-1', target: 'task-2', updatedAt: expect.any(String),
    });
    expect(getActiveProject().tasks.find(task => task.id === 'task-2')?.parentId).toBe('task-1');
  });

  it('relinkCrossTreeConnection 队列失败时不提交成功状态', async () => {
    const oldRelation = { id: 'conn-old', source: 'task-1', target: 'task-2', updatedAt: BASE_CONNECTION_UPDATED_AT };
    const { service, recorder, getActiveProject, setActiveProject } = getContext();
    setActiveProject(createProject([oldRelation]));
    recorder.recordAndUpdateDurably.mockResolvedValueOnce(false);

    const saved = await service.relinkCrossTreeConnectionDurably(
      'task-1', 'task-2', 'task-3', 'task-4', 'conn-old',
    );

    expect(saved).toBe(false);
    expect(recorder.recordAndUpdateDurably).toHaveBeenCalledTimes(1);
    expect(getActiveProject().connections).toEqual([oldRelation]);
  });
}
