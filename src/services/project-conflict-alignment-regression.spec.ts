import { Injector } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import type { Connection, Project, Task } from '../models';
import type { RetryQueueItem } from '../core-bridge';
import { AuthService } from './auth.service';
import { ConflictStorageService } from './conflict-storage.service';
import { LoggerService } from './logger.service';
import { getSelectableConflictTaskIds } from '../app/shared/components/conflict-task-diff.component';
import type { ConflictFieldEvidence } from './conflict-resolution.types';
import {
  createProjectConflictRecordFingerprint,
  type ConflictRecord,
} from './conflict-storage.helpers';
import {
  buildConflictEvidenceExport,
  toConflictEvidenceSources,
} from './conflict-evidence-export';
import {
  captureConflictResolutionFingerprint,
} from './project-operation-conflict-fingerprint';
import {
  isConflictProjectContentAligned,
} from './project-operation-conflict-project-state';
import {
  createProject,
  createProjectOperationServiceSpecContext,
} from './project-operation.test-harness';
import {
  installRemoteSettlementStorage,
} from './project-operation-conflict-remote-settlement.test-harness';
import type {
  ProjectConflictResolutionSettlementInput,
} from './project-conflict-resolution-settlement.helpers';

const PROJECT_ID = 'project-conflict-regression';
const OWNER_ID = 'owner-conflict-regression';
const TASK_ID = 'task-conflict-regression';
const NOW = '2026-12-17T00:00:00.000Z';

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: 'Regression task',
    content: 'Content',
    stage: 1,
    parentId: null,
    order: 0,
    rank: 0,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: NOW,
    updatedAt: NOW,
    displayId: '1',
    ...overrides,
  };
}

function createConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: 'connection-conflict-regression',
    source: TASK_ID,
    target: 'task-conflict-peer',
    title: 'Connection',
    description: 'Connection description',
    identityVersion: 2,
    relationKind: 'dependency',
    ...overrides,
  };
}

function createConflictProject(overrides: Partial<Project> = {}): Project {
  return createProject({
    id: PROJECT_ID,
    name: 'Regression project',
    description: 'Project description',
    createdDate: NOW,
    updatedAt: NOW,
    version: 2,
    tasks: [createTask(), createTask({ id: 'task-conflict-peer', displayId: '2' })],
    connections: [],
    ...overrides,
  });
}

function taskWithField(field: keyof Task, value: unknown): Task {
  return createTask({ [field]: value } as Partial<Task>);
}

function createFieldConflicts(): ConflictFieldEvidence[] {
  return [
    {
      entityType: 'task',
      entityId: TASK_ID,
      field: 'createdDate',
      localValue: NOW,
      remoteValue: '2026-12-17T00:10:00.000Z',
      localUpdatedAt: NOW,
      remoteUpdatedAt: NOW,
      baseUpdatedAt: NOW,
      baseEvidence: 'unavailable',
      valueTruncated: false,
      source: 'project-sync',
    },
    {
      entityType: 'task',
      entityId: TASK_ID,
      field: 'completedAt',
      localValue: 'null',
      remoteValue: '2026-12-17T00:20:00.000Z',
      localUpdatedAt: NOW,
      remoteUpdatedAt: NOW,
      baseUpdatedAt: NOW,
      baseEvidence: 'unavailable',
      valueTruncated: false,
      source: 'project-sync',
    },
  ];
}

function createRetryRow(overrides: Partial<RetryQueueItem> = {}): RetryQueueItem {
  return {
    id: 'retry-row',
    type: 'task',
    operation: 'upsert',
    data: createTask(),
    retryCount: 0,
    createdAt: Date.parse(NOW),
    operationId: 'retry-operation',
    sourceUserId: OWNER_ID,
    ...overrides,
  };
}

function createConflictRecord(
  localProject: Project,
  remoteProject: Project,
  overrides: Partial<ConflictRecord> = {},
): ConflictRecord {
  const localEntity = localProject.tasks[0] ?? createTask();
  const remoteEntity = remoteProject.tasks[0] ?? createTask();
  return {
    projectId: PROJECT_ID,
    ownerUserId: OWNER_ID,
    localProject,
    remoteProject,
    remoteSnapshotFresh: true,
    conflictedAt: NOW,
    localVersion: localProject.version ?? 2,
    remoteVersion: remoteProject.version ?? 4,
    reason: 'version_mismatch',
    acknowledged: false,
    fieldConflicts: createFieldConflicts(),
    operationConflicts: [{
      actionId: 'action-conflict-1',
      actionType: 'task:update',
      entityType: 'task',
      entityId: TASK_ID,
      projectId: PROJECT_ID,
      operationId: 'operation-conflict-1',
      localEntity,
      remoteEntity,
      code: 'TASK_REMOTE_NEWER',
      message: 'Remote task is newer',
      conflictedAt: NOW,
      reason: 'remote-newer',
    }],
    ...overrides,
  };
}

type ServiceContext = ReturnType<typeof createProjectOperationServiceSpecContext>;

function settlementSpy(context: ServiceContext) {
  return (context.mockActionQueue as unknown as {
    settleResolvedProjectDeadLetters: ReturnType<typeof vi.fn>;
  }).settleResolvedProjectDeadLetters;
}

async function installServiceScenario(
  localProject: Project,
  remoteProject: Project,
  initial: ConflictRecord,
  configure?: (context: ServiceContext) => void,
) {
  const context = createProjectOperationServiceSpecContext();
  context.mockUserSession.currentUserId.mockReturnValue(OWNER_ID);
  context.mockUserSession.getCurrentSessionGeneration.mockReturnValue(1);
  context.mockUserSession.isSessionContextCurrent.mockReturnValue(true);
  context.mockAuth.currentUserId.mockReturnValue(OWNER_ID);
  context.mockAuth.captureAuthIdentityFence.mockReturnValue('auth-fence-regression');
  context.mockProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
  context.mockProjectState.getProject.mockReturnValue(localProject);
  context.mockProjectState.getProjectsWithCurrentData.mockReturnValue([localProject]);
  context.mockProjectState.projects.mockReturnValue([localProject]);
  context.mockSyncCoordinator.conflictData.mockReturnValue(null);
  context.mockSyncCoordinator.loadSingleProjectFromCloud.mockResolvedValue(remoteProject);

  const durable = await installRemoteSettlementStorage(
    {
      mockConflictStorage: context.mockConflictStorage,
      mockActionQueue: context.mockActionQueue,
    },
    initial,
  );
  configure?.(context);
  return { context, durable };
}

describe('project conflict alignment regression', () => {
  describe('task field projection', () => {
    it.each([
      ['createdDate', NOW, '2026-12-17T00:10:00.000Z'],
      ['completedAt', '2026-12-17T00:20:00.000Z', null],
      ['deletedAt', null, '2026-12-17T00:30:00.000Z'],
    ] as const)(
      'surfaces %s differences through the same conflict surface as the archive gate',
      (field, localValue, remoteValue) => {
        const local = createConflictProject({ tasks: [taskWithField(field, localValue)] });
        const remote = createConflictProject({ tasks: [taskWithField(field, remoteValue)] });

        expect(isConflictProjectContentAligned(local, remote)).toBe(false);
        expect(getSelectableConflictTaskIds(local.tasks, remote.tasks)).toEqual([TASK_ID]);
      },
    );
  });

  describe('aligned archive fail-closed guards', () => {
    const alignmentCases: Array<{
      name: string;
      local: Project;
      remote: Project;
    }> = [
      {
        name: 'a single-sided connection',
        local: createConflictProject({ connections: [createConnection()] }),
        remote: createConflictProject({ connections: [] }),
      },
      {
        name: 'connection business properties',
        local: createConflictProject({ connections: [createConnection({ title: 'Local relation', relationKind: 'dependency' })] }),
        remote: createConflictProject({ connections: [createConnection({ title: 'Remote relation', relationKind: 'reference' })] }),
      },
      {
        name: 'connection identity fields',
        local: createConflictProject({ connections: [createConnection({ identityVersion: 2, source: TASK_ID })] }),
        remote: createConflictProject({ connections: [createConnection({ identityVersion: 1, source: TASK_ID })] }),
      },
      {
        name: 'project metadata',
        local: createConflictProject({ description: 'Local project metadata' }),
        remote: createConflictProject({ description: 'Remote project metadata' }),
      },
      {
        name: 'task timestamp fields',
        local: createConflictProject({
          tasks: [createTask({ createdDate: NOW, completedAt: null, deletedAt: null })],
        }),
        remote: createConflictProject({
          tasks: [createTask({
            createdDate: '2026-12-17T00:10:00.000Z',
            completedAt: '2026-12-17T00:20:00.000Z',
            deletedAt: '2026-12-17T00:30:00.000Z',
          })],
        }),
      },
    ];

    it.each(alignmentCases)(
      'rejects aligned archive when $name differs and preserves the stored conflict',
      async ({ local, remote }) => {
        const initial = createConflictRecord(local, remote);
        const { context, durable } = await installServiceScenario(local, remote, initial);

        const resolved = await context.projectConflict.confirmAlignedConflict(PROJECT_ID);

        expect(resolved).toBe(false);
        expect(settlementSpy(context)).not.toHaveBeenCalled();
        expect(await durable.read()).toMatchObject({
          acknowledged: false,
          fieldConflicts: initial.fieldConflicts,
          operationConflicts: initial.operationConflicts,
        });
      },
    );

    it.each([
      ['pending project action', 'action'],
      ['pending project retry', 'retry'],
      ['pending task delete intent', 'task-delete'],
    ] as const)(
      'rejects aligned archive while %s remains and retains queue/conflict evidence',
      async (_label, pendingKind) => {
        const local = createConflictProject();
        const remote = createConflictProject({ version: 4, updatedAt: '2026-12-17T00:10:00.000Z' });
        const initial = createConflictRecord(local, remote, pendingKind === 'task-delete'
          ? { pendingTaskDeleteIds: ['task-deleted'], pendingTaskDeleteBaseUpdatedAtMap: { 'task-deleted': NOW } }
          : {});
        const { context, durable } = await installServiceScenario(local, remote, initial, scenario => {
          if (pendingKind === 'action') {
            scenario.mockActionQueue.getProjectPendingWriteState.mockReturnValue('pending');
          } else if (pendingKind === 'retry') {
            scenario.mockRetryQueue.getProjectPendingWriteState.mockReturnValue('pending');
          }
        });

        const resolved = await context.projectConflict.confirmAlignedConflict(PROJECT_ID);

        expect(resolved).toBe(false);
        if (pendingKind === 'action') {
          expect(context.mockActionQueue.getProjectPendingWriteState).toHaveBeenCalledWith(PROJECT_ID, OWNER_ID);
        } else if (pendingKind === 'retry') {
          expect(context.mockRetryQueue.getProjectPendingWriteState).toHaveBeenCalledWith(PROJECT_ID, OWNER_ID);
        }
        expect(settlementSpy(context)).not.toHaveBeenCalled();
        expect(await durable.read()).toMatchObject({
          acknowledged: false,
          operationConflicts: initial.operationConflicts,
          ...(pendingKind === 'task-delete' ? { pendingTaskDeleteIds: ['task-deleted'] } : {}),
        });
      },
    );

    it.each([
      {
        name: 'ActionQueue 状态未知（未加载或存在未归属待写）',
        configure: (scenario: ServiceContext) => {
          scenario.mockActionQueue.getProjectPendingWriteState.mockReturnValue('unknown');
        },
      },
      {
        name: 'RetryQueue owner 状态未知',
        configure: (scenario: ServiceContext) => {
          scenario.mockRetryQueue.getProjectPendingWriteState.mockReturnValue('unknown');
        },
      },
      {
        name: 'RetryQueue owner 快照未就绪',
        configure: (scenario: ServiceContext) => {
          scenario.mockRetryQueue.getOwnerItemsSnapshot.mockReturnValue({ status: 'unknown' });
        },
      },
      {
        name: 'RetryQueue 存在无法判定项目归属的非项目行',
        configure: (scenario: ServiceContext) => {
          scenario.mockRetryQueue.getOwnerItemsSnapshot.mockReturnValue({
            status: 'ready',
            items: [createRetryRow({ id: 'unscoped-task', projectId: undefined })],
          });
        },
      },
      {
        name: 'RetryQueue 存在缺少 projectId 但 data.id 指向目标项目的遗留行',
        configure: (scenario: ServiceContext) => {
          scenario.mockRetryQueue.getOwnerItemsSnapshot.mockReturnValue({
            status: 'ready',
            items: [createRetryRow({
              id: 'legacy-target-project',
              type: 'project',
              data: createConflictProject(),
              projectId: undefined,
            })],
          });
        },
      },
    ])(
      'rejects aligned archive when $name and retains all evidence before any mutation',
      async ({ configure }) => {
        const local = createConflictProject();
        const remote = createConflictProject({ version: 4, updatedAt: '2026-12-17T00:10:00.000Z' });
        const initial = createConflictRecord(local, remote);
        const { context, durable } = await installServiceScenario(local, remote, initial, configure);
        const before = await durable.read();

        const resolved = await context.projectConflict.confirmAlignedConflict(PROJECT_ID);

        expect(resolved).toBe(false);
        expect(context.mockActionQueue.getProjectPendingWriteState).toHaveBeenCalledWith(PROJECT_ID, OWNER_ID);
        expect(settlementSpy(context)).not.toHaveBeenCalled();
        expect(context.mockProjectState.updateProjects).not.toHaveBeenCalled();
        expect(context.mockSyncCoordinator.core.saveOfflineSnapshotAndWait).not.toHaveBeenCalled();
        expect(await durable.read()).toEqual(before);
      },
    );

    it('archives when both queues are ready and only other known project retries remain', async () => {
      const local = createConflictProject();
      const remote = createConflictProject({ version: 4, updatedAt: '2026-12-17T00:10:00.000Z' });
      const initial = createConflictRecord(local, remote);
      const { context, durable } = await installServiceScenario(local, remote, initial, scenario => {
        scenario.mockRetryQueue.getOwnerItemsSnapshot.mockReturnValue({
          status: 'ready',
          items: [
            createRetryRow({
              id: 'other-project-legacy',
              type: 'project',
              data: createConflictProject({ id: 'project-other' }),
              projectId: undefined,
            }),
            createRetryRow({ id: 'other-project-task', projectId: 'project-other' }),
          ],
        });
      });

      const resolved = await context.projectConflict.confirmAlignedConflict(PROJECT_ID);

      expect(resolved).toBe(true);
      expect(context.mockActionQueue.getProjectPendingWriteState).toHaveBeenCalledWith(PROJECT_ID, OWNER_ID);
      expect(context.mockRetryQueue.getProjectPendingWriteState).toHaveBeenCalledWith(PROJECT_ID, OWNER_ID);
      expect(context.mockRetryQueue.getOwnerItemsSnapshot).toHaveBeenCalledWith(OWNER_ID);
      expect(settlementSpy(context)).toHaveBeenCalledOnce();
      expect(await durable.read()).toMatchObject({ acknowledged: true });
      expect((await durable.read())?.localHandoff).toBeUndefined();
    });

    it('stops before conflict-handoff mutation when queue proof becomes unknown during the settlement read', async () => {
      const local = createConflictProject();
      const remote = createConflictProject({ version: 4, updatedAt: '2026-12-17T00:10:00.000Z' });
      const initial = createConflictRecord(local, remote);
      const { context, durable } = await installServiceScenario(local, remote, initial);
      context.mockActionQueue.getProjectPendingWriteState
        .mockReturnValueOnce('clear')
        .mockReturnValueOnce('clear')
        .mockReturnValueOnce('clear')
        .mockReturnValue('unknown');
      const before = await durable.read();

      const resolved = await context.projectConflict.confirmAlignedConflict(PROJECT_ID);

      expect(resolved).toBe(false);
      expect(context.mockConflictStorage.getConflict).toHaveBeenCalledTimes(3);
      expect(settlementSpy(context)).not.toHaveBeenCalled();
      expect(context.mockProjectState.updateProjects).not.toHaveBeenCalled();
      expect(context.mockSyncCoordinator.core.saveOfflineSnapshotAndWait).not.toHaveBeenCalled();
      expect(await durable.read()).toEqual(before);
    });

    it('blocks stored aligned-handoff resume while queue state is unknown and resumes idempotently once ready', async () => {
      const local = createConflictProject();
      const remote = createConflictProject({ version: 4, updatedAt: '2026-12-17T00:10:00.000Z' });
      const initial = createConflictRecord(local, remote);
      const { context, durable } = await installServiceScenario(local, remote, initial);
      context.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockRejectedValueOnce(new Error('quota'));

      const first = await context.projectConflict.confirmAlignedConflict(PROJECT_ID);
      expect(first).toBe(false);
      const pending = await durable.read();
      const handoff = pending?.localHandoff;
      expect(handoff?.state).toBe('reserved');
      expect(handoff?.payloadDigest).toContain('aligned-confirmation');

      const settlement = settlementSpy(context);
      settlement.mockClear();
      context.mockProjectState.updateProjects.mockClear();
      context.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockClear();

      context.mockRetryQueue.getProjectPendingWriteState.mockReturnValue('unknown');
      const blocked = await context.projectConflict.resumeConflictResolution(PROJECT_ID);
      expect(blocked).toBe(false);
      expect(settlement).not.toHaveBeenCalled();
      expect(context.mockProjectState.updateProjects).not.toHaveBeenCalled();
      expect(context.mockSyncCoordinator.core.saveOfflineSnapshotAndWait).not.toHaveBeenCalled();
      expect(await durable.read()).toEqual(pending);

      context.mockRetryQueue.getProjectPendingWriteState.mockReturnValue('clear');
      const resumed = await context.projectConflict.resumeConflictResolution(PROJECT_ID);
      expect(resumed).toBe(true);
      expect(settlement).toHaveBeenCalledOnce();
      expect(settlement.mock.calls[0]?.[0]).toMatchObject({
        actionId: handoff?.actionId,
        operationId: handoff?.operationId,
        payloadDigest: handoff?.payloadDigest,
        conflictFingerprint: handoff?.conflictFingerprint,
      });
      const completed = await durable.read();
      expect(completed).toMatchObject({ acknowledged: true });
      expect(completed?.localHandoff).toBeUndefined();
      expect(completed?.retiredLocalHandoffs).toEqual(expect.arrayContaining([
        expect.objectContaining({
          ownerUserId: OWNER_ID,
          projectId: PROJECT_ID,
          actionId: handoff?.actionId,
          operationId: handoff?.operationId,
          payloadDigest: handoff?.payloadDigest,
          conflictFingerprint: handoff?.conflictFingerprint,
          reservationId: handoff?.reservationId,
        }),
      ]));
      const readConflict = context.mockConflictStorage.getConflict as unknown as (
        projectId: string,
      ) => Promise<ConflictRecord | null>;
      expect(await readConflict(PROJECT_ID)).toBeNull();

      const repeated = await context.projectConflict.resumeConflictResolution(PROJECT_ID);
      expect(repeated).toBe(false);
      expect(settlement).toHaveBeenCalledOnce();
    });
  });

  describe('archive idempotency and export retention', () => {
    it('archives once, remains hidden on repeated reads, and keeps original evidence exportable', async () => {
      const local = createConflictProject();
      const remote = createConflictProject({ version: 4, updatedAt: '2026-12-17T00:10:00.000Z' });
      const initial = createConflictRecord(local, remote);
      const { context, durable } = await installServiceScenario(local, remote, initial);
      const expectedFingerprint = captureConflictResolutionFingerprint(initial, OWNER_ID);

      const first = await context.projectConflict.confirmAlignedConflict(PROJECT_ID, {
        expectedResolutionFingerprint: expectedFingerprint,
      });
      expect(first).toBe(true);

      const persisted = await durable.read();
      expect(persisted?.acknowledged).toBe(true);
      expect(persisted?.fieldConflicts).toHaveLength(2);
      const retainedOperationIds = [
        ...(persisted?.operationConflicts ?? []),
        ...(persisted?.historicalOperationConflicts ?? []),
      ].map(operation => operation.operationId);
      expect(retainedOperationIds).toContain('operation-conflict-1');
      expect(settlementSpy(context)).toHaveBeenCalledTimes(1);
      const settlementInput = settlementSpy(context).mock.calls[0]?.[0] as ProjectConflictResolutionSettlementInput;
      expect(settlementInput.conflictRecord?.localProject.id).toBe(PROJECT_ID);
      expect(settlementInput.conflictRecord?.fieldConflicts).toHaveLength(2);
      const capturedOperationIds = [
        ...(settlementInput.conflictRecord?.operationConflicts ?? []),
        ...(settlementInput.conflictRecord?.historicalOperationConflicts ?? []),
      ].map(operation => operation.operationId);
      expect(capturedOperationIds).toContain('operation-conflict-1');

      const getConflict = context.mockConflictStorage.getConflict as unknown as (
        projectId: string,
      ) => Promise<ConflictRecord | null>;
      expect(await getConflict(PROJECT_ID)).toBeNull();
      const second = await context.projectConflict.confirmAlignedConflict(PROJECT_ID, {
        expectedResolutionFingerprint: expectedFingerprint,
      });
      expect(second).toBe(false);
      expect(settlementSpy(context)).toHaveBeenCalledTimes(1);

      const exported = await buildConflictEvidenceExport({
        projectId: PROJECT_ID,
        ownerUserId: OWNER_ID,
        authFenceDigest: 'sha256:fence',
        sessionGeneration: 1,
        exportedAt: NOW,
        sources: toConflictEvidenceSources({ indexedDb: persisted, fallback: null }),
        mergeFailure: null,
      });
      expect(exported.conflict.acknowledged).toBe(true);
      expect(exported.evidence.fieldConflicts).toHaveLength(2);
      expect(exported.originals.remoteProject?.version).toBe(4);
      const exportedOperationIds = [
        ...(exported.evidence.operationConflicts as Array<{ operationId?: string }>),
        ...(exported.evidence.historicalOperationConflicts as Array<{ operationId?: string }>),
      ].map(operation => operation.operationId);
      expect(exportedOperationIds).toContain('operation-conflict-1');
      expect(exported.integrity.canonicalSha256).toMatch(/^sha256:[a-f0-9]{64}$/);
    });
  });

  describe('retired receipt interoperability', () => {
    it('allows a new aligned archive past retired receipts without overwriting prior evidence', async () => {
      const local = createConflictProject({
        version: 4,
        pendingSync: true,
        updatedAt: '2026-12-17T00:10:00.000Z',
        tasks: [createTask({ createdDate: NOW, updatedAt: '2026-12-17T00:10:00.000Z' })],
      });
      const remote = createConflictProject({
        version: 4,
        pendingSync: false,
        updatedAt: '2026-12-17T00:00:00.000Z',
        tasks: [createTask()],
      });
      const previousRounds = [
        createConflictRecord(local, remote, {
          conflictedAt: '2026-12-16T00:00:00.000Z',
          localVersion: 2,
          remoteVersion: 3,
        }),
        createConflictRecord(local, remote, {
          conflictedAt: '2026-12-16T00:10:00.000Z',
          localVersion: 3,
          remoteVersion: 3,
        }),
      ];
      const retiredLocalHandoffs = previousRounds.map((previous, index) => ({
        ownerUserId: OWNER_ID,
        projectId: PROJECT_ID,
        actionId: `retired-action-${index}`,
        operationId: `retired-operation-${index}`,
        payloadDigest: `retired-payload-${index}`,
        conflictFingerprint: createProjectConflictRecordFingerprint(previous),
        reservationId: `retired-reservation-${index}`,
      }));
      const baseOperation = createConflictRecord(local, remote).operationConflicts![0];
      const currentOperations = [
        baseOperation,
        { ...baseOperation, actionId: 'action-conflict-2', operationId: 'operation-conflict-2', entityId: 'task-conflict-peer' },
      ];
      const historicalOperations = [1, 2, 3].map(index => ({
        ...baseOperation,
        actionId: `historical-action-${index}`,
        operationId: `historical-operation-${index}`,
        entityId: `historical-task-${index}`,
        conflictedAt: `2026-12-16T00:0${index}:00.000Z`,
      }));
      const initial = createConflictRecord(local, remote, {
        localVersion: 4,
        remoteVersion: 4,
        retiredLocalHandoffs,
        operationConflicts: currentOperations,
        historicalOperationConflicts: historicalOperations,
      });
      const { context, durable } = await installServiceScenario(local, remote, initial);

      const resolved = await context.projectConflict.confirmAlignedConflict(PROJECT_ID, {
        expectedResolutionFingerprint: captureConflictResolutionFingerprint(initial, OWNER_ID),
      });

      expect(resolved).toBe(true);
      expect(settlementSpy(context)).toHaveBeenCalledTimes(1);
      const settlementInput = settlementSpy(context).mock.calls[0]?.[0] as ProjectConflictResolutionSettlementInput;
      const persisted = await durable.read();
      expect(persisted?.acknowledged).toBe(true);
      expect(persisted?.localHandoff).toBeUndefined();
      expect(persisted?.retiredLocalHandoffs).toHaveLength(3);
      expect(persisted?.retiredLocalHandoffs?.slice(0, 2)).toEqual(retiredLocalHandoffs);
      expect(persisted?.retiredLocalHandoffs?.[2]).toEqual({
        ownerUserId: OWNER_ID,
        projectId: PROJECT_ID,
        actionId: settlementInput.actionId,
        operationId: settlementInput.operationId,
        payloadDigest: settlementInput.payloadDigest,
        conflictFingerprint: settlementInput.conflictFingerprint,
        reservationId: expect.any(String),
      });
      expect(persisted?.historicalOperationConflicts?.map(operation => operation.operationId))
        .toEqual(expect.arrayContaining([
          ...historicalOperations.map(operation => operation.operationId),
          ...currentOperations.map(operation => operation.operationId),
        ]));

      const exported = await buildConflictEvidenceExport({
        projectId: PROJECT_ID,
        ownerUserId: OWNER_ID,
        authFenceDigest: 'sha256:fence',
        sessionGeneration: 1,
        exportedAt: NOW,
        sources: toConflictEvidenceSources({ indexedDb: persisted, fallback: null }),
        mergeFailure: null,
      });
      expect(exported.conflict.acknowledged).toBe(true);
      expect(exported.evidence.retiredLocalHandoffs).toEqual(persisted?.retiredLocalHandoffs);
      expect(exported.evidence.historicalOperationConflicts).toEqual(persisted?.historicalOperationConflicts);
    });
  });

  describe('archive persistence across a fresh storage service', () => {
    it('keeps the acknowledged archive hidden and reopens only a genuinely new conflict after reload', async () => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const createStorage = () => {
        const injector = Injector.create({
          providers: [
            ConflictStorageService,
            { provide: AuthService, useValue: { currentUserId: () => OWNER_ID } },
            { provide: LoggerService, useValue: { category: () => logger } },
          ],
        });
        return {
          injector,
          service: injector.get(ConflictStorageService),
        };
      };

      const first = createStorage();
      let second: ReturnType<typeof createStorage> | null = null;
      try {
        const local = createConflictProject();
        const remote = createConflictProject({ version: 4, updatedAt: '2026-12-17T00:10:00.000Z' });
        const initial = createConflictRecord(local, remote);
        expect(await first.service.saveConflict(initial)).toBe(true);
        expect(await first.service.saveConflict({ ...initial, acknowledged: true })).toBe(true);

        await first.service.closeStorageConnections();
        second = createStorage();

        expect(await second.service.getConflict(PROJECT_ID)).toBeNull();
        const persisted = await second.service.getAllConflicts({ includeResolved: true });
        expect(persisted).toHaveLength(1);
        expect(persisted[0]).toMatchObject({
          acknowledged: true,
          fieldConflicts: initial.fieldConflicts,
          operationConflicts: initial.operationConflicts,
        });
        expect(persisted[0].remoteProject?.version).toBe(4);

        const newer = createConflictRecord(local, remote, {
          conflictedAt: '2026-12-17T00:40:00.000Z',
          localVersion: 3,
          acknowledged: false,
        });
        expect(await second.service.saveConflict(newer)).toBe(true);
        expect(await second.service.getConflict(PROJECT_ID)).toMatchObject({
          acknowledged: false,
          conflictedAt: '2026-12-17T00:40:00.000Z',
        });
      } finally {
        await first.service.closeStorageConnections().catch(() => undefined);
        (first.injector as Injector & { destroy(): void }).destroy();
        if (second) {
          await second.service.closeStorageConnections().catch(() => undefined);
          (second.injector as Injector & { destroy(): void }).destroy();
        }
        vi.unstubAllGlobals();
      }
    });
  });
});
