import { Injector, runInInjectionContext } from '@angular/core';
import { vi } from 'vitest';
import type { Project } from '../../../../models';
import { ActionQueueProjectProcessorsService } from '../../../../services/action-queue-project-processors.service';
import { ActionQueueService, type ActionQueueProcessorResult } from '../../../../services/action-queue.service';
import type { ProjectPayload, QueuedAction } from '../../../../services/action-queue.types';
import { AuthService } from '../../../../services/auth.service';
import { ChangeTrackerService } from '../../../../services/change-tracker.service';
import { ConflictStorageService } from '../../../../services/conflict-storage.service';
import { LoggerService } from '../../../../services/logger.service';
import { ProjectStateService } from '../../../../services/project-state.service';
import { SessionRuntimeResetRegistry } from '../../../../services/session-runtime-reset.service';
import { ToastService } from '../../../../services/toast.service';
import { UserSessionService } from '../../../../services/user-session.service';
import { BatchSyncService } from './batch-sync.service';
import { ProjectDataService } from './project-data.service';
import { ProjectDeleteCoordinatorService } from './project-delete-coordinator.service';
import { ProjectSaveFlightCoordinatorService } from './project-save-flight-coordinator.service';
import { RetryQueueService } from './retry-queue.service';
import { SessionManagerService } from './session-manager.service';
import { SyncStateService } from './sync-state.service';
import { TaskSyncOperationsService } from './task-sync-operations.service';

/** Actual batch -> flight -> project ActionQueue pipeline; only transport/storage boundaries are mocked. */
export function createTerminalConflictPipeline(batchSync: BatchSyncService, project: Project, remoteProject?: Project) {
  const processors = new Map<string, (action: QueuedAction) => Promise<ActionQueueProcessorResult>>();
  const queue = {
    registerProcessor: vi.fn((key: string, processor: (action: QueuedAction) => Promise<ActionQueueProcessorResult>) => processors.set(key, processor)),
    queueFrozen: vi.fn(() => false),
    pendingActions: vi.fn(() => []), getCurrentOwnerStorageLoadState: vi.fn(() => 'loaded'),
    subscribeToOwnerStorageLoadStateChanges: vi.fn(() => () => undefined),
    getCurrentQueueViewGeneration: vi.fn(() => 1), getProjectMutationViewGeneration: vi.fn(() => 0),
    isQueueViewCurrent: vi.fn(() => true), markActionSyncedRemotely: vi.fn(), moveToDeadLetter: vi.fn(),
    deferRetry: vi.fn(error => ({ outcome: 'defer-retry' as const, error })),
    failRetry: vi.fn(error => ({ outcome: 'failed' as const, error })),
  };
  const evidence = { saveConflict: vi.fn().mockResolvedValue(true) };
  const logger = { category: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) };
  const retry = { length: 0, hasProjectRetryForOwner: () => false, removeByProjectIdForOwner: () => 0, findItemForOwner: () => null };
  const injector = Injector.create({ providers: [
    ActionQueueProjectProcessorsService, ProjectSaveFlightCoordinatorService,
    { provide: BatchSyncService, useValue: batchSync },
    { provide: ActionQueueService, useValue: queue },
    { provide: LoggerService, useValue: logger },
    { provide: ChangeTrackerService, useValue: { getProjectChanges: () => ({ taskIdsToDelete: [], taskDeleteBaseUpdatedAtMap: {} }) } },
    { provide: RetryQueueService, useValue: retry },
    { provide: SyncStateService, useValue: { update: vi.fn() } },
    { provide: SessionManagerService, useValue: { getRecentValidationSnapshot: () => null } },
    { provide: SessionRuntimeResetRegistry, useValue: { register: () => () => undefined } },
    { provide: TaskSyncOperationsService, useValue: {} },
    { provide: ProjectDeleteCoordinatorService, useValue: {} },
    { provide: ProjectDataService, useValue: { loadFullProjectOptimized: vi.fn().mockResolvedValue(remoteProject ?? null) } },
    { provide: ProjectStateService, useValue: { getProject: () => project, getProjectWithCurrentData: () => project, hasAuthoritativeProjectCatalog: () => true } },
    { provide: AuthService, useValue: { currentUserId: () => 'user-a', captureAuthIdentityFence: () => 'fence-a' } },
    { provide: UserSessionService, useValue: { getCurrentSessionGeneration: () => 1, isSessionContextCurrent: () => true } },
    { provide: ConflictStorageService, useValue: evidence },
    { provide: ToastService, useValue: { warning: vi.fn() } },
  ] });
  const consumer = runInInjectionContext(injector, () => injector.get(ActionQueueProjectProcessorsService));
  consumer.setupProcessors();
  const action: QueuedAction<ProjectPayload> = {
    id: 'action-terminal-conflict', operationId: '00000000-0000-4000-8000-0000000000a1',
    type: 'update', entityType: 'project', entityId: project.id,
    payload: { project, sourceUserId: 'user-a' }, timestamp: 1, retryCount: 0,
  };
  return { queue, evidence, action, run: () => processors.get('project:update')!(action), destroy: () => consumer.ngOnDestroy() };
}
