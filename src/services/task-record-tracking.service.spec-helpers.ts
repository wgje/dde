import type { PreparedLocalMutationSnapshot, QueueBackupLocalMutationSnapshotMarker } from './local-mutation-snapshot.types';
import { Injector, runInInjectionContext } from '@angular/core';
import { vi } from 'vitest';
import type { Connection, Project, Task } from '../models';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { ChangeTrackerService } from './change-tracker.service';
import { LayoutService } from './layout.service';
import { LoggerService } from './logger.service';
import { OptimisticStateService } from './optimistic-state.service';
import { ProjectStateService } from './project-state.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { SessionRuntimeResetRegistry } from './session-runtime-reset.service';
import { SyncCoordinatorService } from './sync-coordinator.service';
import { TaskRecordTrackingService } from './task-record-tracking.service';
import { ToastService } from './toast.service';
import { UiStateService } from './ui-state.service';
import { UndoService } from './undo.service';

type MockRecord = Record<string, any>;

export interface TaskRecordTrackingSpecHarness {
  service: TaskRecordTrackingService;
  mockProjectState: MockRecord;
  mockUndoService: MockRecord;
  mockSyncCoordinator: MockRecord;
  mockChangeTracker: MockRecord;
  mockLayoutService: MockRecord;
  mockOptimisticState: MockRecord;
  mockUiState: MockRecord;
  mockActionQueue: MockRecord;
  mockAuthService: MockRecord;
  mockLoggerCategory: MockRecord;
  mockToastService: MockRecord;
  mockSentryLazyLoader: { captureMessage: ReturnType<typeof vi.fn>; captureException: ReturnType<typeof vi.fn> };
  sessionRuntimeReset: SessionRuntimeResetRegistry;
  destroy(): void;
  restoreConsole(): void;
}

export function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    title: 'Title',
    content: '',
    stage: 1,
    parentId: null,
    order: 0,
    rank: 10000,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: new Date().toISOString(),
    displayId: '1',
    ...overrides,
  };
}

export function createProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-1',
    name: 'Test Project',
    description: '',
    createdDate: new Date().toISOString(),
    tasks: [createTask()],
    connections: [],
    version: 1,
    ...overrides,
  };
}

export function createConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: 'conn-1',
    source: 'task-1',
    target: 'task-2',
    title: '旧标题',
    description: '旧描述',
    ...overrides,
  };
}

export function createTaskRecordTrackingSpecHarness(): TaskRecordTrackingSpecHarness {
  vi.clearAllMocks();
  const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  const mockLoggerCategory = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  const mockLoggerService = {
    category: vi.fn(() => mockLoggerCategory),
  };
  const mockToastService = {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  };
  const mockSentryLazyLoader = {
    captureMessage: vi.fn(),
    captureException: vi.fn(),
  };
  let activeOwner = { projectId: 'proj-1' as string | null, generation: 1 };
  const mockProjectState = {
    assertWriteOwner: vi.fn(),
    activeProject: vi.fn().mockReturnValue(createProject()),
    peekPersistedOwnerHint: vi.fn().mockReturnValue(null),
    captureActiveProjectOwner: vi.fn(() => ({ ...activeOwner })),
    isActiveProjectOwnerCurrent: vi.fn((owner: typeof activeOwner) =>
      owner.projectId === activeOwner.projectId && owner.generation === activeOwner.generation),
    setActiveProjectOwner: (projectId: string | null) => {
      if (activeOwner.projectId !== projectId) {
        activeOwner = { projectId, generation: activeOwner.generation + 1 };
      }
    },
    getProjectWithCurrentData: vi.fn((projectId: string) => {
      const project = mockProjectState.activeProject();
      return project?.id === projectId ? project : undefined;
    }),
    updateProjects: vi.fn((fn: (projects: Project[]) => Project[]) => {
      fn([createProject()]);
    }),
    getProjectsWithCurrentData: vi.fn().mockReturnValue([createProject()]),
    getTask: vi.fn().mockReturnValue(null),
  };
  const mockUndoService = {
    undo: vi.fn(),
    prepareUndo: vi.fn(),
    commitPreparedUndo: vi.fn(),
    redo: vi.fn(),
    prepareRedo: vi.fn(),
    commitPreparedRedo: vi.fn(),
    createProjectSnapshot: vi.fn((p: Project) => ({ tasks: p.tasks, connections: p.connections })),
    recordAction: vi.fn(),
    recordActionDebounced: vi.fn(),
    notifyReplayApplied: vi.fn(),
    forceUndo: vi.fn(),
    clearOutdatedHistory: vi.fn(),
    isProcessing: false,
  };
  const mutationReservations = new WeakMap<object, { projects: Project[]; owner: string }>();
  const mockSyncCoordinator = {
    markLocalChanges: vi.fn(),
    schedulePersist: vi.fn(),
    saveOfflineSnapshotAndWait: vi.fn().mockResolvedValue(undefined),
    reserveLocalMutationSnapshot: vi.fn(async (projects: Project[], owner: string, marker: QueueBackupLocalMutationSnapshotMarker, candidateId: string) => {
      const prepared = { binding: { ownerUserId: owner, candidateId, ordinal: 1, intentIdentity: marker.intentIdentity, payloadBinding: marker.payloadBinding } };
      mutationReservations.set(prepared, { projects, owner });
      return prepared;
    }),
    commitLocalMutationSnapshot: vi.fn(async (prepared: PreparedLocalMutationSnapshot) => {
      const captured = mutationReservations.get(prepared);
      if (!captured) throw new Error('Unknown mock reservation');
      await mockSyncCoordinator.saveOfflineSnapshotAndWait(captured.projects, captured.owner);
      return { binding: prepared.binding, token: {} };
    }),
    syncError: vi.fn().mockReturnValue(null),
    hasPendingLocalChanges: vi.fn().mockReturnValue(false),
    softDeleteTasksBatch: vi.fn().mockResolvedValue(1),
  };
  const mockChangeTracker = {
    trackTaskCreate: vi.fn(),
    trackTaskUpdate: vi.fn(),
    lockTaskField: vi.fn(),
    trackTaskDelete: vi.fn(),
    trackConnectionCreate: vi.fn(),
    trackConnectionUpdate: vi.fn(),
    trackConnectionDelete: vi.fn(),
  };
  const mockLayoutService = {
    rebalance: vi.fn((p: Project) => p),
  };
  const snapshotCreatedAtById = new Map<string, number>();
  const mockOptimisticState = {
    hasSnapshot: vi.fn((snapshotId: string) => snapshotCreatedAtById.has(snapshotId)),
    getSnapshotCreatedAt: vi.fn((snapshotId: string) => snapshotCreatedAtById.get(snapshotId) ?? null),
    commitSnapshot: vi.fn((snapshotId: string) => {
      snapshotCreatedAtById.delete(snapshotId);
    }),
    discardSnapshot: vi.fn((snapshotId: string) => {
      snapshotCreatedAtById.delete(snapshotId);
    }),
    rollbackSnapshot: vi.fn(),
    restoreTasksFromSnapshot: vi.fn().mockReturnValue(true),
    getTaskFromSnapshot: vi.fn().mockReturnValue(null),
    setSnapshotCreatedAt: (snapshotId: string, createdAt: number) => {
      snapshotCreatedAtById.set(snapshotId, createdAt);
    },
  };
  const mockUiState = {
    isMobile: vi.fn().mockReturnValue(false),
  };
  const mockActionQueue = {
    // These legacy spies now inject prepare-journal delay/failure, NOT runnable enqueue.
    // Real reserve/prepare/commit/seal behavior is exercised by local-mutation integration specs.
    commitLocalMutationDurablyForOwner: vi.fn(async (
      owner: string, actions: Parameters<ActionQueueService['commitLocalMutationDurablyForOwner']>[1],
      input: Parameters<ActionQueueService['commitLocalMutationDurablyForOwner']>[2],
    ) => {
      const marker = { schemaVersion: 1 as const, intentIdentity: `sha256:${'a'.repeat(64)}`, payloadBinding: `sha256:${'b'.repeat(64)}` };
      const reserved = await input.snapshots.reserve(input.projects, owner, marker, crypto.randomUUID());
      const isCurrentOwner = owner === mockAuthService.currentUserId();
      const ids = actions.length > 1
        ? isCurrentOwner ? await mockActionQueue.enqueueManyDurably(actions) : await mockActionQueue.enqueueManyDurablyForOwner(owner, actions)
        : [isCurrentOwner ? await mockActionQueue.enqueueDurably(actions[0]) : await mockActionQueue.enqueueDurablyForOwner(owner, actions[0])];
      if (ids.length !== actions.length || ids.some(id => !id)) return { status: 'blocked' as const, stage: 'reserved' as const, reason: 'prepare-failed' };
      if (!input.isCurrent()) return { status: 'blocked' as const, stage: 'prepared' as const, reason: 'owner-stale' };
      await input.snapshots.commit(reserved);
      if (!input.isCurrent()) return { status: 'blocked' as const, stage: 'snapshot-committed' as const, reason: 'owner-stale' };
      return { status: 'committed' as const, identity: marker.intentIdentity, queue: [] };
    }),
    reloadFromStorageForCurrentOwner: vi.fn().mockResolvedValue(undefined),
    notifyCommittedLocalMutation: vi.fn(),
    enqueue: vi.fn().mockReturnValue('queued-action-id'),
    enqueueDurably: vi.fn().mockResolvedValue('queued-action-id'),
    enqueueManyDurably: vi.fn(async (actions: unknown[]) =>
      actions.map((_action, index) => `queued-action-id-${index}`)),
    enqueueDurablyForOwner: vi.fn().mockResolvedValue('queued-owner-action-id'),
    enqueueManyDurablyForOwner: vi.fn(async (_ownerUserId: string, actions: unknown[]) =>
      actions.map((_action, index) => `queued-owner-action-id-${index}`)),
  };
  const mockAuthService = {
    captureAuthIdentityFence: vi.fn((): string => `test-generation:${mockAuthService.currentUserId() ?? ''}`),
    currentUserId: vi.fn().mockReturnValue('test-user'),
    peekPersistedOwnerHint: vi.fn().mockReturnValue(null),
  };

  const injector = Injector.create({
    providers: [
      TaskRecordTrackingService,
      SessionRuntimeResetRegistry,
      { provide: ProjectStateService, useValue: mockProjectState },
      { provide: UndoService, useValue: mockUndoService },
      { provide: SyncCoordinatorService, useValue: mockSyncCoordinator },
      { provide: ChangeTrackerService, useValue: mockChangeTracker },
      { provide: LayoutService, useValue: mockLayoutService },
      { provide: OptimisticStateService, useValue: mockOptimisticState },
      { provide: ToastService, useValue: mockToastService },
      { provide: UiStateService, useValue: mockUiState },
      { provide: LoggerService, useValue: mockLoggerService },
      { provide: ActionQueueService, useValue: mockActionQueue },
      { provide: AuthService, useValue: mockAuthService },
      { provide: SentryLazyLoaderService, useValue: mockSentryLazyLoader },
    ],
  });

  let destroyed = false;
  return {
    service: runInInjectionContext(injector, () => injector.get(TaskRecordTrackingService)),
    sessionRuntimeReset: injector.get(SessionRuntimeResetRegistry),
    mockProjectState,
    mockUndoService,
    mockSyncCoordinator,
    mockChangeTracker,
    mockLayoutService,
    mockOptimisticState,
    mockUiState,
    mockActionQueue,
    mockAuthService,
    mockLoggerCategory,
    mockToastService,
    mockSentryLazyLoader,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      (injector as Injector & { destroy: () => void }).destroy();
    },
    restoreConsole: () => {
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    },
  };
}
