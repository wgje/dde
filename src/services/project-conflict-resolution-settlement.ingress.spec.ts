import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { ProjectSaveFlightCoordinatorService } from '../app/core/services/sync/project-save-flight-coordinator.service';
import { BatchSyncService } from '../app/core/services/sync/batch-sync.service';
import { RetryQueueService } from '../app/core/services/sync/retry-queue.service';
import { SessionManagerService } from '../app/core/services/sync/session-manager.service';
import { SyncStateService } from '../app/core/services/sync/sync-state.service';
import type { Project, Task } from '../models';
import { ActionQueueService } from './action-queue.service';
import type { DeadLetterItem, EnqueueParams, ProjectPayload } from './action-queue.types';
import { ChangeTrackerService } from './change-tracker.service';
import { LoggerService } from './logger.service';
import { SessionRuntimeResetRegistry } from './session-runtime-reset.service';
import { createProjectConflictRecordFingerprint } from './conflict-storage.helpers';
import { createProjectConflictResolutionArchive, isResolvedProjectConflictSource, projectConflictResolutionEvidence } from './project-conflict-resolution-settlement.helpers';

describe('project conflict settlement durable ingress compatibility', () => {
  it.each(['metadata', 'task_text_update', 'task_delete'] as const)('archives the captured %s plan from the real coalesced ingress after a full project choice', async intent => {
    const owner = 'owner-a';
    const project: Project = { id: 'project-a', name: 'Captured before conflict', description: '',
      createdDate: '2026-12-01T09:00:00Z', updatedAt: '2026-12-01T09:01:00Z', tasks: [], connections: [] };
    const task: Task = { id: 'task-a', title: 'Original title', content: 'Captured edit', stage: 1,
      parentId: null, order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1',
      createdDate: project.createdDate, updatedAt: project.updatedAt };
    if (intent === 'task_text_update') project.tasks = [task];
    let captured: EnqueueParams | undefined;
    const enqueueDurablyForOwner = vi.fn(async (_owner: string, action: EnqueueParams) => {
      captured = structuredClone(action); return 'captured-action';
    });
    const injector = Injector.create({ providers: [ProjectSaveFlightCoordinatorService,
      { provide: LoggerService, useValue: { category: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) } },
      { provide: ChangeTrackerService, useValue: { getProjectChanges: () => ({
        tasksToCreate: [], tasksToUpdate: intent === 'task_text_update' ? [task] : [],
        taskUpdateFieldsById: intent === 'task_text_update' ? { [task.id]: ['content'] } : {},
        taskIdsToDelete: intent === 'task_delete' ? ['deleted-task'] : [],
        taskDeleteBaseUpdatedAtMap: intent === 'task_delete' ? { 'deleted-task': '2026-12-01T09:01:00Z' } : {},
        connectionsToCreate: [], connectionsToUpdate: [], connectionsToDelete: [],
      }) } },
      { provide: BatchSyncService, useValue: {} },
      { provide: RetryQueueService, useValue: {} },
      { provide: SessionManagerService, useValue: {} },
      { provide: SyncStateService, useValue: {} },
      { provide: SessionRuntimeResetRegistry, useValue: { register: () => () => {} } },
      { provide: ActionQueueService, useValue: { getActionsForEntity: () => [], enqueueDurablyForOwner } },
    ] });
    const ingress = runInInjectionContext(injector, () => injector.get(ProjectSaveFlightCoordinatorService));
    await expect(ingress.save(project, owner)).resolves.toMatchObject({ success: false, retryEnqueued: ['project:project-a'] });
    expect(captured).toBeDefined();
    const payload = captured!.payload as ProjectPayload;
    expect(payload.sourceUserId).toBe(owner);
    expect(payload.project).toEqual(project);
    expect(payload.writePlan).toEqual({ taskUpsertIds: intent === 'task_text_update' ? [task.id] : [],
      taskDeleteIds: intent === 'task_delete' ? ['deleted-task'] : [], connectionUpsertIds: [], connectionDeleteIds: [],
      taskWriteIntents: intent === 'task_text_update' ? { [task.id]: 'task_text_update' } : {} });
    const failed: DeadLetterItem = { action: { ...captured!, id: 'captured-action',
      operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', timestamp: Date.parse('2026-12-01T10:00:00Z'),
      retryCount: 5, syncState: 'dead_letter', lastError: 'SYNC_PROJECT_WRITE_FAILED',
    }, failedAt: '2026-12-01T10:05:00Z', reason: 'max retries' };
    const conflictRecord = { ownerUserId: owner, projectId: project.id, localProject: structuredClone(project),
      localVersion: 1, reason: 'version_mismatch' as const, conflictedAt: '2026-12-01T10:10:00Z',
      pendingTaskDeleteIds: payload.taskIdsToDelete, pendingTaskDeleteBaseUpdatedAtMap: payload.taskDeleteBaseUpdatedAtMap };
    const evidence = projectConflictResolutionEvidence({ ownerUserId: owner, projectId: project.id,
      actionId: 'resolved-action', operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', payloadDigest: 'resolution-digest',
      conflictRecord, conflictFingerprint: createProjectConflictRecordFingerprint(conflictRecord),
    });
    expect(evidence).not.toBeNull();
    expect(isResolvedProjectConflictSource(failed, evidence!)).toBe(true);
    const archive = await createProjectConflictResolutionArchive(failed, evidence!);
    const restored = JSON.parse(JSON.stringify(archive));
    expect(restored.item.action.operationId).toBe(failed.action.operationId);
    expect(restored.item.action.payload.writePlan).toEqual(payload.writePlan);
    expect(restored.decision).toBe('superseded-by-user-conflict-resolution');
    if (intent === 'task_text_update') {
      const changed = structuredClone(failed);
      (changed.action.payload as ProjectPayload).project.tasks[0].content = 'Unresolved newer edit';
      expect(isResolvedProjectConflictSource(changed, evidence!)).toBe(false);
      const missingMask = structuredClone(failed);
      delete (missingMask.action.payload as ProjectPayload).writePlan!.taskWriteIntents[task.id];
      expect(isResolvedProjectConflictSource(missingMask, evidence!)).toBe(false);
      const unknownMask = structuredClone(failed);
      (unknownMask.action.payload as ProjectPayload).writePlan!.taskWriteIntents[task.id] = 'task_unknown_update' as never;
      expect(isResolvedProjectConflictSource(unknownMask, evidence!)).toBe(false);
      const outsideGraph = structuredClone(failed);
      (outsideGraph.action.payload as ProjectPayload).project.tasks = [];
      expect(isResolvedProjectConflictSource(outsideGraph, evidence!)).toBe(false);
    }
    const connectionDelete = structuredClone(failed);
    (connectionDelete.action.payload as ProjectPayload).writePlan!.connectionDeleteIds = ['unrepresented-connection'];
    expect(isResolvedProjectConflictSource(connectionDelete, evidence!)).toBe(false);
    const unknownPlanField = structuredClone(failed);
    Object.assign((unknownPlanField.action.payload as ProjectPayload).writePlan!, { restoreDeletedTasks: true });
    expect(isResolvedProjectConflictSource(unknownPlanField, evidence!)).toBe(false);
    if (intent === 'task_delete') {
      const uncapturedDelete = structuredClone(failed);
      (uncapturedDelete.action.payload as ProjectPayload).writePlan!.taskDeleteIds.push('uncaptured-task');
      expect(isResolvedProjectConflictSource(uncapturedDelete, evidence!)).toBe(false);
      const changedBaseline = structuredClone(failed);
      (changedBaseline.action.payload as ProjectPayload).taskDeleteBaseUpdatedAtMap!['deleted-task'] = '2026-12-01T09:05:00Z';
      expect(isResolvedProjectConflictSource(changedBaseline, evidence!)).toBe(false);
    }
    expect(failed.action.retryCount).toBe(5);
    expect(failed.action.payload).toEqual(payload);
  });
});
