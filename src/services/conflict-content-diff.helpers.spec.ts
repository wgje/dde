import { Injector, runInInjectionContext, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import type { Connection, Project, Task } from '../models';
import { SyncStateService } from '../app/core/services/sync/sync-state.service';
import { TaskSyncOperationsService } from '../app/core/services/sync/task-sync-operations.service';
import { ProjectSaveFlightCoordinatorService } from '../app/core/services/sync/project-save-flight-coordinator.service';
import { mockSentryLazyLoaderService } from '../test-setup.mocks';
import { BlackBoxSyncService } from './black-box-sync.service';
import { ChangeTrackerService } from './change-tracker.service';
import { ConflictDetectionService } from './conflict-detection.service';
import { ConflictResolutionService } from './conflict-resolution.service';
import { LayoutService } from './layout.service';
import { LoggerService } from './logger.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { ToastService } from './toast.service';
import {
  analyzeConflictContent,
  buildConflictProjectContentProjection,
  getConflictTaskContentDiffs,
  getSelectableConflictTaskIds,
  isConflictProjectContentAligned,
} from './conflict-content-diff.helpers';
import { isConflictProjectContentAligned as authoritativeIsAligned } from './project-operation-conflict-project-state';

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: overrides.id ?? 'task-1',
    title: overrides.title ?? '任务一',
    content: overrides.content ?? '内容',
    stage: overrides.stage ?? 1,
    parentId: overrides.parentId ?? null,
    order: overrides.order ?? 1,
    rank: overrides.rank ?? 1000,
    status: overrides.status ?? 'active',
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    createdDate: overrides.createdDate ?? '2026-03-30T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-03-30T00:00:00.000Z',
    displayId: overrides.displayId ?? '1',
    ...overrides,
  };
}

function createConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: overrides.id ?? 'conn-1',
    source: overrides.source ?? 'task-1',
    target: overrides.target ?? 'task-2',
    title: overrides.title ?? '关系',
    description: overrides.description ?? '说明',
    updatedAt: overrides.updatedAt ?? '2026-03-30T00:00:00.000Z',
    ...overrides,
  };
}

function createProject(overrides: Partial<Project> = {}): Project {
  return {
    id: overrides.id ?? 'project-1',
    name: overrides.name ?? '项目',
    description: overrides.description ?? '说明',
    createdDate: overrides.createdDate ?? '2026-03-30T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-03-30T00:00:00.000Z',
    version: overrides.version ?? 1,
    tasks: overrides.tasks ?? [createTask()],
    connections: overrides.connections ?? [],
    ...overrides,
  };
}

function createConflictResolutionHarness(): ConflictResolutionService {
  const syncStub = {
    syncState: signal({
      isSyncing: false, isOnline: true, offlineMode: false, sessionExpired: false,
      syncError: null, hasConflict: false, conflictData: null,
    }),
    update: vi.fn(),
    save: vi.fn().mockResolvedValue({ success: true }),
    getTombstoneIds: vi.fn().mockResolvedValue(new Set<string>()),
    getTombstoneIdsWithStatus: vi.fn().mockResolvedValue({
      ids: new Set<string>(), fromRemote: true, localCacheOnly: false, timestamp: Date.now(),
    }),
  };
  const baseInjector = Injector.create({
    providers: [
      { provide: SyncStateService, useValue: syncStub },
      { provide: TaskSyncOperationsService, useValue: syncStub },
      { provide: ProjectSaveFlightCoordinatorService, useValue: syncStub },
      {
        provide: LayoutService,
        useValue: {
          validateAndFixTree: vi.fn((project: Project) => ({ project, issues: [] as string[] })),
          rebalance: vi.fn((project: Project) => project),
        },
      },
      { provide: ToastService, useValue: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } },
      {
        provide: LoggerService,
        useValue: { category: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
      },
      {
        provide: ChangeTrackerService,
        useValue: {
          getLockedFields: vi.fn(() => []), lockTaskField: vi.fn(), unlockTaskField: vi.fn(),
          clearProjectFieldLocks: vi.fn(), isTaskFieldLocked: vi.fn(() => false),
        },
      },
      { provide: SentryLazyLoaderService, useValue: mockSentryLazyLoaderService },
      { provide: BlackBoxSyncService, useValue: { pullChanges: vi.fn() } },
    ],
  });
  const conflictDetection = runInInjectionContext(baseInjector, () => new ConflictDetectionService());
  const injector = Injector.create({
    parent: baseInjector,
    providers: [{ provide: ConflictDetectionService, useValue: conflictDetection }],
  });
  return runInInjectionContext(injector, () => new ConflictResolutionService());
}

describe('conflict content diff helpers', () => {
  it.each(['tags', 'attachments'] as const)('treats omitted/null and empty %s as the same writable value across the shared pipeline', field => {
    const local = createTask({ [field]: undefined });
    const remote = createTask({ [field]: [] });
    const nullable = createTask({ [field]: null } as unknown as Partial<Task>);
    const localProject = createProject({ tasks: [local] });
    const remoteProject = createProject({ tasks: [remote] });
    expect(getConflictTaskContentDiffs(local, remote)).toEqual([]);
    expect(getConflictTaskContentDiffs(nullable, remote)).toEqual([]);
    expect(getSelectableConflictTaskIds([local], [remote])).toEqual([]);
    expect(analyzeConflictContent(localProject, remoteProject).aligned).toBe(true);
    expect(authoritativeIsAligned(localProject, remoteProject)).toBe(true);
    expect(buildConflictProjectContentProjection(localProject)).toEqual(buildConflictProjectContentProjection(remoteProject));
    expect(local[field]).toBeUndefined();
    expect(remote[field]).toEqual([]);
  });

  it('keeps real nonempty arrays and unsupported empty-looking values as differences', () => {
    const local = createTask();
    expect(getConflictTaskContentDiffs(local, createTask({ tags: ['one'] })).map(d => d.field)).toContain('tags');
    expect(getConflictTaskContentDiffs(local, createTask({ attachments: [{ id: 'attachment-one', name: 'file' }] } as Partial<Task>)).map(d => d.field)).toContain('attachments');
    expect(getConflictTaskContentDiffs(local, createTask({ tags: '' } as unknown as Partial<Task>)).map(d => d.field)).toContain('tags');
    expect(getConflictTaskContentDiffs({ ...local, futureValue: [] } as Task, local).map(d => d.field)).toContain('futureValue');
  });

  it('列出创建时间、完成时间、删除状态和恢复元数据等可裁决差异', () => {
    const local = createTask();
    const remote = createTask({
      createdDate: '2026-03-30T00:00:04.000Z',
      completedAt: '2026-03-30T00:01:00.000Z',
      deletedAt: '2026-03-30T00:02:00.000Z',
      deletedMeta: { parentId: null, stage: 1, order: 1, rank: 1000, x: 0, y: 0 },
      deletedConnections: [createConnection()],
    });

    const diffs = getConflictTaskContentDiffs(local, remote);

    expect(diffs.map(item => item.field)).toEqual(expect.arrayContaining([
      'createdDate', 'completedAt', 'deletedAt', 'deletedMeta', 'deletedConnections',
    ]));
    expect(diffs.find(item => item.field === 'createdDate')?.label).toBe('创建时间');
    expect(getSelectableConflictTaskIds([local], [remote])).toEqual([local.id]);
  });

  it('仅同步和派生元数据不同时保持同一任务，不制造假差异', () => {
    const local = createTask();
    const remote = createTask({
      updatedAt: '2026-03-30T00:09:00.000Z',
      structureRevision: '7',
      structureToken: 'token-7',
      shortId: 'NF-XYZ',
      displayId: 'changed',
      hasIncompleteTask: true,
    });

    expect(getConflictTaskContentDiffs(local, remote)).toEqual([]);
    expect(getSelectableConflictTaskIds([local], [remote])).toEqual([]);
    expect(isConflictProjectContentAligned(
      createProject({ tasks: [local] }),
      createProject({ tasks: [remote] }),
    )).toBe(true);
  });

  it('项目元数据、连接字段和单侧连接都进入同一当前差异投影', () => {
    const local = createProject({
      name: '本地项目',
      connections: [createConnection({ id: 'conn-1', title: '本地关系' })],
    });
    const remote = createProject({
      name: '云端项目',
      connections: [
        createConnection({ id: 'conn-1', title: '云端关系' }),
        createConnection({ id: 'conn-2', title: '仅云端关系' }),
      ],
    });

    const analysis = analyzeConflictContent(local, remote);

    expect(analysis.aligned).toBe(false);
    expect(analysis.aligned).toBe(authoritativeIsAligned(local, remote));
    expect(analysis.projectDiffs.map(diff => diff.field)).toEqual(expect.arrayContaining(['name']));
    expect(analysis.connectionDiffs.find(diff => diff.connectionId === 'conn-1')?.fields.map(field => field.field))
      .toEqual(['title']);
    expect(analysis.connectionDiffs.find(diff => diff.connectionId === 'conn-2')?.status).toBe('remote-only');
  });

  it('一致判断与当前差异投影在代表性输入上始终一致且不会出现无法解释的不一致', () => {
    const baseTask = createTask();
    const baseConnection = createConnection();
    const base = createProject({ tasks: [baseTask], connections: [baseConnection] });
    const cases: Array<[string, Project, Project]> = [
      ['identical', base, createProject({ tasks: [baseTask], connections: [baseConnection], updatedAt: '2026-03-30T05:00:00.000Z', version: 9 })],
      ['createdDate', base, createProject({ tasks: [{ ...baseTask, createdDate: '2026-03-30T00:00:05.000Z' }], connections: [baseConnection] })],
      ['completedAt', base, createProject({ tasks: [{ ...baseTask, completedAt: '2026-03-30T00:02:00.000Z' }], connections: [baseConnection] })],
      ['deletedAt', base, createProject({ tasks: [{ ...baseTask, deletedAt: '2026-03-30T00:02:00.000Z' }], connections: [baseConnection] })],
      ['projectName', base, createProject({ name: '另一个项目', tasks: [baseTask], connections: [baseConnection] })],
      ['connectionTitle', base, createProject({ tasks: [baseTask], connections: [{ ...baseConnection, title: '另一条关系' }] })],
      ['remoteOnlyConnection', base, createProject({ tasks: [baseTask], connections: [baseConnection, createConnection({ id: 'conn-2' })] })],
      ['syncMetadataOnly', base, createProject({
        tasks: [{ ...baseTask, updatedAt: '2026-03-30T00:10:00.000Z', structureRevision: '8' }],
        connections: [{ ...baseConnection, updatedAt: '2026-03-30T00:10:00.000Z' }],
        updatedAt: '2026-03-30T00:10:00.000Z',
        version: 12,
      })],
    ];

    for (const [name, local, remote] of cases) {
      const analysis = analyzeConflictContent(local, remote);
      expect(analysis.aligned, name).toBe(authoritativeIsAligned(local, remote));
      expect(isConflictProjectContentAligned(local, remote), name).toBe(analysis.aligned);
      if (!analysis.aligned) {
        const diffCount = analysis.projectDiffs.length + analysis.connectionDiffs.length + analysis.taskDiffs.length;
        expect(diffCount, name).toBeGreaterThan(0);
      }
    }
  });

  it('单侧任务可裁决且嵌套对象的键顺序不会制造差异', () => {
    const localTask = createTask({ id: 'local-only' });
    const localOnly = analyzeConflictContent(
      createProject({ tasks: [localTask] }),
      createProject({ tasks: [] }),
    );
    expect(localOnly.aligned).toBe(false);
    expect(localOnly.taskDiffs[0]).toMatchObject({ taskId: 'local-only', status: 'local-only' });
    expect(getSelectableConflictTaskIds([localTask], [])).toEqual(['local-only']);

    const leftMeta = { state: 'parked', pinned: true, parkedAt: null, lastVisitedAt: null, contextSnapshot: null, reminder: null } as Task['parkingMeta'];
    const rightMeta = { reminder: null, contextSnapshot: null, lastVisitedAt: null, parkedAt: null, pinned: true, state: 'parked' } as Task['parkingMeta'];
    const same = analyzeConflictContent(
      createProject({ tasks: [createTask({ id: 'same', parkingMeta: leftMeta })] }),
      createProject({ tasks: [createTask({ id: 'same', parkingMeta: rightMeta })] }),
    );
    expect(same.aligned).toBe(true);
    expect(same.taskDiffs).toEqual([]);
  });
  it('非法或重复任务 ID 会显式阻断一致判断', () => {
    const duplicate = createTask({ id: 'duplicate-task', title: '重复任务' });
    const duplicatePeer = createTask({ id: 'duplicate-task', title: '重复任务副本' });
    const local = createProject({ tasks: [duplicate, duplicatePeer] });
    const remote = createProject({ tasks: [duplicate, duplicatePeer] });

    const duplicateAnalysis = analyzeConflictContent(local, remote);

    expect(duplicateAnalysis.aligned).toBe(false);
    expect(duplicateAnalysis.blockingIssues).toEqual(expect.arrayContaining([
      expect.stringContaining('重复 ID：duplicate-task'),
    ]));
    expect(getSelectableConflictTaskIds(local.tasks, remote.tasks)).toContain('duplicate-task');
    expect(authoritativeIsAligned(local, remote)).toBe(false);

    const invalidTask = createTask({ id: ' ' });
    const invalidProject = createProject({ tasks: [invalidTask] });
    const invalidAnalysis = analyzeConflictContent(invalidProject, createProject({ tasks: [invalidTask] }));

    expect(invalidAnalysis.aligned).toBe(false);
    expect(invalidAnalysis.blockingIssues.join(' ')).toContain('有效 ID');
    expect(isConflictProjectContentAligned(invalidProject, invalidProject)).toBe(false);
  });

  it('显式选择本地或云端后五项隐藏字段都会实际进入解决结果', async () => {
    const service = createConflictResolutionHarness();
    const taskId = 'task-hidden-fields';
    const localDeletedConnection = createConnection({
      id: 'conn-local-hidden',
      source: taskId,
      target: 'target-local-hidden',
      title: '本地删除连接',
    });
    const remoteDeletedConnection = createConnection({
      id: 'conn-remote-hidden',
      source: taskId,
      target: 'target-remote-hidden',
      title: '云端删除连接',
    });
    const localTask = createTask({
      id: taskId,
      createdDate: '2026-03-30T00:00:01.000Z',
      completedAt: '2026-03-30T00:00:02.000Z',
      deletedAt: '2026-03-30T00:00:03.000Z',
      deletedMeta: { parentId: 'local-parent', stage: 1, order: 2, rank: 3000, x: 1, y: 2 },
      deletedConnections: [localDeletedConnection],
    });
    const remoteTask = createTask({
      id: taskId,
      createdDate: '2026-03-30T00:00:11.000Z',
      completedAt: '2026-03-30T00:00:12.000Z',
      deletedAt: '2026-03-30T00:00:13.000Z',
      deletedMeta: { parentId: null, stage: 2, order: 3, rank: 4000, x: 3, y: 4 },
      deletedConnections: [remoteDeletedConnection],
    });
    const local = createProject({ id: 'project-hidden-fields', tasks: [localTask] });
    const remote = createProject({ id: 'project-hidden-fields', tasks: [remoteTask] });

    expect(getConflictTaskContentDiffs(localTask, remoteTask).map(diff => diff.field))
      .toEqual(expect.arrayContaining([
        'createdDate', 'completedAt', 'deletedAt', 'deletedMeta', 'deletedConnections',
      ]));
    expect(getSelectableConflictTaskIds([localTask], [remoteTask])).toEqual([taskId]);

    const localResult = await service.resolveConflictWithPlan(
      local.id,
      { taskChoices: { [taskId]: 'local' }, connectionChoices: {}, appliedBy: 'mixed' },
      local,
      remote,
    );
    expect(localResult.ok).toBe(true);
    if (!localResult.ok) return;
    expect(localResult.value.tasks.find(task => task.id === taskId)).toMatchObject({
      createdDate: localTask.createdDate,
      completedAt: localTask.completedAt,
      deletedAt: localTask.deletedAt,
      deletedMeta: localTask.deletedMeta,
      deletedConnections: localTask.deletedConnections,
    });

    const remoteResult = await service.resolveConflictWithPlan(
      remote.id,
      { taskChoices: { [taskId]: 'remote' }, connectionChoices: {}, appliedBy: 'mixed' },
      local,
      remote,
    );
    expect(remoteResult.ok).toBe(true);
    if (!remoteResult.ok) return;
    expect(remoteResult.value.tasks.find(task => task.id === taskId)).toMatchObject({
      createdDate: remoteTask.createdDate,
      completedAt: remoteTask.completedAt,
      deletedAt: remoteTask.deletedAt,
      deletedMeta: remoteTask.deletedMeta,
      deletedConnections: remoteTask.deletedConnections,
    });
  });

  it('整项目 merge 沿用现有字段合并策略并保留隐藏字段', async () => {
    const service = createConflictResolutionHarness();
    const taskId = 'task-hidden-merge';
    const remoteDeletedConnection = createConnection({
      id: 'conn-remote-merge',
      source: taskId,
      target: 'target-remote-merge',
      title: '云端合并删除连接',
    });
    const localTask = createTask({
      id: taskId,
      updatedAt: '2026-03-30T00:00:01.000Z',
      createdDate: '2026-03-30T00:00:01.000Z',
      completedAt: '2026-03-30T00:00:02.000Z',
      deletedAt: null,
    });
    const remoteTask = createTask({
      id: taskId,
      updatedAt: '2026-03-30T00:00:11.000Z',
      createdDate: '2026-03-30T00:00:11.000Z',
      completedAt: '2026-03-30T00:00:12.000Z',
      deletedAt: '2026-03-30T00:00:13.000Z',
      deletedMeta: { parentId: null, stage: 2, order: 3, rank: 4000, x: 3, y: 4 },
      deletedConnections: [remoteDeletedConnection],
    });
    const local = createProject({ id: 'project-hidden-merge', tasks: [localTask] });
    const remote = createProject({ id: 'project-hidden-merge', tasks: [remoteTask] });

    const result = await service.resolveConflict(local.id, 'merge', local, remote);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.tasks.find(task => task.id === taskId)).toMatchObject({
      createdDate: remoteTask.createdDate,
      completedAt: remoteTask.completedAt,
      deletedAt: remoteTask.deletedAt,
      deletedMeta: remoteTask.deletedMeta,
      deletedConnections: remoteTask.deletedConnections,
    });
  });
});
