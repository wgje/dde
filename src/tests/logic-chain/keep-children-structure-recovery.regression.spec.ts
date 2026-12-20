import { Injector, runInInjectionContext } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, Project, Task } from '../../models';
import { LAYOUT_CONFIG } from '../../config';
import { TombstoneService } from '../../core-bridge';
import { AuthService } from '../../services/auth.service';
import { LayoutService } from '../../services/layout.service';
import { LoggerService } from '../../services/logger.service';
import { ParkingService } from '../../services/parking.service';
import { ProjectStateService } from '../../services/project-state.service';
import { TaskRecordTrackingService } from '../../services/task-record-tracking.service';
import { TaskTrashService } from '../../services/task-trash.service';
import { ToastService } from '../../services/toast.service';
import { createProject, createTask } from '../../services/task-trash.service.spec-helpers';
import { sanitizeProjectForExport, type ExportProject } from '../../services/export-build.utils';
import { convertExportTaskToTask } from '../../services/import-task-conversion.helpers';
import { sanitizeProject } from '../../utils/validation';
import { validateOfflineSnapshotProjects } from '../../app/core/services/sync/project-offline-snapshot-validation';
import {
  applyTaskStructureTokensToProject,
  createTaskStructureToken,
} from '../../services/task-record-tracking-structure-token.helpers';
import {
  bindTaskStructureRecoveryPostTokens,
  guardStructureRecoveryReceiptContinuity,
} from '../../services/task-structure-recovery';

describe('keep-children deletion -> original-structure recovery', () => {
  let project: Project;
  let service: TaskTrashService;
  let parentId: string;
  let childId: string;
  let rootId: string;
  let ownerUserId: string;
  let projectGeneration: number;
  let otherId: string;
  let originalChild: Task;
  let originalRelation: Connection;
  let clearTombstones: ReturnType<typeof vi.fn>;
  let beforeMutation: (() => void) | null;
  let layoutService: { rebalance: ReturnType<typeof vi.fn> };

  const task = (id: string): Task => {
    const found = project.tasks.find(candidate => candidate.id === id);
    if (!found) throw new Error(`missing fixture task ${id}`);
    return found;
  };

  beforeEach(() => {
    ownerUserId = crypto.randomUUID();
    projectGeneration = 1;
    rootId = crypto.randomUUID();
    parentId = crypto.randomUUID();
    childId = crypto.randomUUID();
    otherId = crypto.randomUUID();
    originalChild = createTask({
      id: childId, parentId, stage: 3, order: 4, rank: 70000, x: 620, y: 410,
      title: 'child before deletion', content: 'original child body',
    });
    originalRelation = {
      id: crypto.randomUUID(), source: parentId, target: childId,
      title: 'original explicit relation', description: 'do not infer this away',
      updatedAt: '2026-12-01T00:00:00.000Z', deletedAt: null,
    };
    project = createProject([
      createTask({ id: rootId, stage: 1 }),
      createTask({ id: parentId, parentId: rootId, stage: 2 }),
      originalChild,
      createTask({ id: otherId, stage: 1 }),
    ]);
    project.id = crypto.randomUUID();
    project.connections = [originalRelation];
    clearTombstones = vi.fn();
    beforeMutation = null;
    layoutService = { rebalance: vi.fn((value: Project) => value) };
    const recorder = {
      recordAndUpdateDurably: vi.fn(async (
        mutate: (value: Project) => Project,
        options: {
          structureRecoveryBinding?: { deletedTaskId: string; operationId: string };
          structureRecoveryConsumption?: { deletedTaskId: string; operationId: string };
        } = {},
      ) => {
        const pendingMutation = beforeMutation;
        beforeMutation = null;
        pendingMutation?.();
        const before = project;
        const mutated = mutate(before);
        const guardedMutation = guardStructureRecoveryReceiptContinuity(
          before, mutated, options.structureRecoveryConsumption,
        );
        if (!guardedMutation) return false;
        const tokenized = applyTaskStructureTokensToProject(before, mutated);
        if (options.structureRecoveryBinding) {
          const bound = bindTaskStructureRecoveryPostTokens({
            beforeProject: before,
            mutatedProject: mutated,
            tokenizedProject: tokenized,
            binding: options.structureRecoveryBinding,
          });
          if (!bound) return false;
          project = bound;
        } else {
          const globalGuard = guardStructureRecoveryReceiptContinuity(
            before, tokenized, options.structureRecoveryConsumption,
          );
          if (!globalGuard) return false;
          project = globalGuard;
        }
        return true;
      }),
    };
    const injector = Injector.create({ providers: [
      { provide: LoggerService, useValue: { category: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } },
      { provide: LayoutService, useValue: layoutService },
      { provide: ProjectStateService, useValue: {
        activeProject: () => project, getTask: (id: string) => task(id),
        captureActiveProjectOwner: () => ({ projectId: project.id, generation: projectGeneration }),
      } },
      { provide: TaskRecordTrackingService, useValue: recorder },
      { provide: AuthService, useValue: { currentUserId: () => ownerUserId, peekPersistedOwnerHint: () => ownerUserId } },
      { provide: ParkingService, useValue: { handleTaskSoftDelete: vi.fn() } },
      { provide: TombstoneService, useValue: { clearLocalTombstones: clearTombstones } },
    ] });
    service = runInInjectionContext(injector, () => new TaskTrashService());
  });

  const deleteKeepingChildren = async (): Promise<void> => {
    const result = await service.deleteTaskDurably(parentId, true);
    expect(result.saved).toBe(true);
    expect(task(parentId).deletedAt).toBeTruthy();
    expect(task(childId).parentId).toBe(rootId);
    expect(task(childId).deletedAt).toBeNull();
  };

  it('restores the promoted child fields and original relation through the real trash service', async () => {
    await deleteKeepingChildren();
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(true);
    expect(task(parentId).deletedAt).toBeNull();
    expect(task(childId)).toMatchObject({
      parentId, stage: originalChild.stage, order: originalChild.order,
      rank: originalChild.rank, x: originalChild.x, y: originalChild.y,
    });
    expect(project.connections).toContainEqual(originalRelation);
  });

  it('captures real sibling order, rank and display changes and restores them without replacing later content', async () => {
    const siblingId = crypto.randomUUID();
    const secondChildId = crypto.randomUUID();
    project = {
      ...project,
      connections: [],
      tasks: [
        createTask({ id: rootId, parentId: null, stage: 1, order: 1, rank: 10000, x: 10, y: 10, displayId: '1', title: 'root' }),
        createTask({ id: parentId, parentId: rootId, stage: 2, order: 1, rank: 20000, x: 20, y: 20, displayId: '1,a', title: 'deleted parent' }),
        createTask({ id: childId, parentId, stage: 3, order: 1, rank: 21000, x: 30, y: 30, displayId: '1,a,a', title: 'first promoted child' }),
        createTask({ id: secondChildId, parentId, stage: 3, order: 2, rank: 22000, x: 40, y: 40, displayId: '1,a,b', title: 'second promoted child' }),
        createTask({ id: siblingId, parentId: rootId, stage: 2, order: 2, rank: 22000, x: 50, y: 50, displayId: '1,b', title: 'sibling' }),
      ],
    };
    const realLayout = runInInjectionContext(Injector.create({ providers: [
      { provide: LoggerService, useValue: { category: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } },
      { provide: ToastService, useValue: { warning: vi.fn() } },
    ] }), () => new LayoutService());
    layoutService.rebalance.mockImplementation((value: Project) => realLayout.rebalance(value));

    const deletion = await service.deleteTaskDurably(parentId, true);
    expect(deletion.saved).toBe(true);
    expect(task(childId)).toMatchObject({ parentId: rootId, stage: 2 });
    expect(task(secondChildId)).toMatchObject({ parentId: rootId, stage: 2 });
    expect(task(parentId).stage).toBeNull();
    expect(task(siblingId)).toMatchObject({ order: 3, rank: 22000 + LAYOUT_CONFIG.RANK_STEP, displayId: '1,c' });

    const receipt = task(parentId).deletedMeta?.structureRecovery;
    if (!receipt) throw new Error('expected recovery receipt');
    const siblingEntry = receipt.tasks.find(entry => entry.taskId === siblingId);
    expect(siblingEntry?.fields.order).toEqual({ before: 2, after: 3 });
    expect(siblingEntry?.fields.rank).toEqual({ before: 22000, after: 22000 + LAYOUT_CONFIG.RANK_STEP });
    expect(siblingEntry?.fields.displayId).toEqual({ before: '1,b', after: '1,c' });

    project = { ...project, tasks: project.tasks.map(item => item.id === siblingId
      ? { ...item, title: 'later sibling title', content: 'later sibling body', updatedAt: new Date().toISOString() }
      : item) };
    const restore = await service.restoreTaskDurably(parentId);
    expect(restore.saved).toBe(true);
    expect(task(parentId).deletedAt).toBeNull();
    expect(task(childId)).toMatchObject({ parentId, stage: 3, order: 1, rank: 21000, displayId: '1,a,a' });
    expect(task(secondChildId)).toMatchObject({ parentId, stage: 3, order: 2, rank: 22000, displayId: '1,a,b' });
    expect(task(siblingId)).toMatchObject({
      parentId: rootId, stage: 2, order: 2, rank: 22000, displayId: '1,b',
      title: 'later sibling title', content: 'later sibling body',
    });
  });
  it('keeps a quarantined recovery receipt out of every local restore entry point', async () => {
    await deleteKeepingChildren();
    const root = task(parentId);
    const meta = root.deletedMeta!;
    const { structureRecovery, ...legacyProperties } = meta;
    const evidence = { ...structureRecovery, tasks: [{ taskId: childId, fields: {} }] };
    project = { ...project, tasks: project.tasks.map(item => item.id === parentId
      ? { ...item, deletedMeta: { ...legacyProperties, unverifiedStructureRecovery: evidence } }
      : item) };
    const before = structuredClone(project);
    clearTombstones.mockClear();

    expect(await service.previewRestoreTask(parentId)).toEqual({ kind: 'blocked', reason: 'structure-recovery-rejected' });
    expect(await service.restoreStandaloneTaskDurably(parentId)).toBe(false);
    expect(await service.restoreTaskDurably(parentId)).toMatchObject({ saved: false, blockedReason: 'structure-recovery-rejected' });
    expect(project).toEqual(before);
    expect(clearTombstones).not.toHaveBeenCalled();
  });

  it('restores original structure without replacing a later content edit', async () => {
    await deleteKeepingChildren();
    project = { ...project, tasks: project.tasks.map(item => item.id === childId
      ? { ...item, title: 'later title', content: 'later body', updatedAt: new Date().toISOString() }
      : item) };
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(true);
    expect(task(childId)).toMatchObject({ parentId, title: 'later title', content: 'later body' });
  });

  it('refuses full recovery atomically when a promoted child was moved later', async () => {
    await deleteKeepingChildren();
    project = { ...project, tasks: project.tasks.map(item => item.id === childId
      ? { ...item, parentId: otherId, stage: 2, updatedAt: new Date().toISOString() }
      : item) };
    const before = structuredClone(project);
    clearTombstones.mockClear();
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(false);
    expect(project).toEqual(before);
    expect(clearTombstones).not.toHaveBeenCalled();
  });

  it('refuses restore after a parking-only A -> B -> A through the durable mutation path', async () => {
    const parkingA = {
      state: 'parked' as const, parkedAt: '2026-12-06T00:00:00.000Z',
      lastVisitedAt: '2026-12-06T00:05:00.000Z', contextSnapshot: null,
      reminder: null, pinned: true,
    };
    project = { ...project, tasks: project.tasks.map(item => item.id === childId
      ? { ...item, parkingMeta: parkingA } : item) };
    await deleteKeepingChildren();
    project = applyTaskStructureTokensToProject(project, {
      ...project,
      tasks: project.tasks.map(item => item.id === childId
        ? { ...item, parkingMeta: { ...parkingA, parkedAt: '2026-12-06T00:10:00.000Z', pinned: false } }
        : item),
    });
    project = applyTaskStructureTokensToProject(project, {
      ...project,
      tasks: project.tasks.map(item => item.id === childId
        ? { ...item, parkingMeta: parkingA } : item),
    });

    const beforeRestore = structuredClone(project);
    clearTombstones.mockClear();
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(false);
    expect(project).toEqual(beforeRestore);
    expect(clearTombstones).not.toHaveBeenCalled();
  });

  it('rejects restore when the deleted parent witness token changed even if child fields are intact', async () => {
    await deleteKeepingChildren();
    project = { ...project, tasks: project.tasks.map(item => item.id === parentId
      ? { ...item, structureToken: createTaskStructureToken() } : item) };
    const beforeRestore = structuredClone(project);
    clearTombstones.mockClear();
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(false);
    expect(project).toEqual(beforeRestore);
    expect(clearTombstones).not.toHaveBeenCalled();
  });

  it('accepts the exact local connection tombstone postimage after a durable snapshot roundtrip', async () => {
    await deleteKeepingChildren();
    const receipt = task(parentId).deletedMeta?.structureRecovery;
    if (!receipt) throw new Error('expected recovery receipt');
    const tombstone = {
      ...originalRelation,
      deletedAt: receipt.createdAt,
      updatedAt: receipt.createdAt,
    };
    project = { ...project, connections: [tombstone] };
    project = JSON.parse(JSON.stringify(project)) as Project;
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(true);
    expect(project.connections).toContainEqual(originalRelation);
  });

  it('refuses a changed tombstone body and preserves it instead of blindly resurrecting it', async () => {
    await deleteKeepingChildren();
    const receipt = task(parentId).deletedMeta?.structureRecovery;
    if (!receipt) throw new Error('expected recovery receipt');
    const changedTombstone = {
      ...originalRelation,
      title: 'edited while deleted',
      deletedAt: receipt.createdAt,
      updatedAt: receipt.createdAt,
    };
    project = { ...project, connections: [changedTombstone] };
    const beforeRestore = structuredClone(project);
    clearTombstones.mockClear();
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(false);
    expect(project).toEqual(beforeRestore);
    expect(clearTombstones).not.toHaveBeenCalled();
  });

  it('retains sufficient recovery evidence across a persisted project roundtrip', async () => {    await deleteKeepingChildren();
    project = JSON.parse(JSON.stringify(project)) as Project;
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(true);
    expect(task(childId).parentId).toBe(parentId);
    expect(project.connections).toContainEqual(originalRelation);
  });

  it('captures newly admitted children from the authoritative durable-mutator project', async () => {
    const addedChildId = crypto.randomUUID();
    beforeMutation = () => {
      project = { ...project, tasks: [...project.tasks,
        createTask({ id: addedChildId, parentId, stage: 3, content: 'admitted before commit' })] };
    };
    await deleteKeepingChildren();
    expect(task(addedChildId)).toMatchObject({ parentId: rootId, deletedAt: null });
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(true);
    expect(task(addedChildId)).toMatchObject({ parentId, content: 'admitted before commit' });
  });

  it('rechecks recovery preconditions inside the actual durable mutator', async () => {
    await deleteKeepingChildren();
    beforeMutation = () => {
      project = { ...project, tasks: project.tasks.map(item => item.id === childId
        ? { ...item, parentId: otherId, stage: 2 }
        : item) };
    };
    clearTombstones.mockClear();
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(false);
    expect(task(parentId).deletedAt).toBeTruthy();
    expect(task(childId).parentId).toBe(otherId);
    expect(clearTombstones).not.toHaveBeenCalled();
  });
  it('binds a new recovery receipt to the authenticated owner rather than the project ID', async () => {
    await deleteKeepingChildren();
    expect(task(parentId).deletedMeta?.structureRecovery?.ownerUserId).toBe(ownerUserId);
    expect(task(parentId).deletedMeta?.structureRecovery?.ownerUserId).not.toBe(project.id);
  });

  it('refuses an imported same-project receipt belonging to another authenticated owner', async () => {
    await deleteKeepingChildren();
    ownerUserId = crypto.randomUUID();
    projectGeneration = 1;
    const before = structuredClone(project);
    clearTombstones.mockClear();
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(false);
    expect(project).toEqual(before);
    expect(clearTombstones).not.toHaveBeenCalled();
  });

  it('rechecks the authenticated owner inside the durable restore mutator', async () => {
    await deleteKeepingChildren();
    beforeMutation = () => { ownerUserId = crypto.randomUUID(); };
    const before = structuredClone(project);
    clearTombstones.mockClear();
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(false);
    expect(project).toEqual(before);
    expect(clearTombstones).not.toHaveBeenCalled();
  });
  it.each(['new-operation', 'changed-same-operation-payload'] as const)('does not consume replacement recovery evidence: %s', async replacementKind => {
    await deleteKeepingChildren();
    const admittedReceipt = task(parentId).deletedMeta?.structureRecovery;
    if (!admittedReceipt) throw new Error('expected real deletion recovery receipt');
    const replacementReceipt = structuredClone(admittedReceipt);
    if (replacementKind === 'new-operation') replacementReceipt.operationId = crypto.randomUUID();
    else replacementReceipt.tasks[0].fields.rank.before = 66666;
    beforeMutation = () => {
      project = { ...project, tasks: project.tasks.map(item => item.id === parentId
        ? { ...item, deletedMeta: { ...item.deletedMeta!, structureRecovery: replacementReceipt } }
        : item) };
    };
    clearTombstones.mockClear();
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(false);
    expect(task(parentId).deletedAt).toBeTruthy();
    expect(task(parentId).deletedMeta?.structureRecovery).toEqual(replacementReceipt);
    expect(task(childId).parentId).toBe(rootId);
    expect(clearTombstones).not.toHaveBeenCalled();
  });
  it('does not confuse receipt creation UI generation with a later legitimate return to the project', async () => {
    await deleteKeepingChildren();
    projectGeneration += 2;
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(true);
    expect(task(childId).parentId).toBe(parentId);
  });

  it('restores persisted evidence after a fresh runtime resets the UI generation', async () => {
    await deleteKeepingChildren();
    project = JSON.parse(JSON.stringify(project)) as Project;
    projectGeneration = 0;
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(true);
    expect(task(childId).parentId).toBe(parentId);
  });

  it('still retires an in-flight restore when that invocation UI generation changes', async () => {
    await deleteKeepingChildren();
    beforeMutation = () => { projectGeneration += 2; };
    const before = structuredClone(project);
    clearTombstones.mockClear();
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(false);
    expect(project).toEqual(before);
    expect(clearTombstones).not.toHaveBeenCalled();
  });

  it('restores a leaf keep-children delete even when the receipt has no child structural entries', async () => {
    const leafId = crypto.randomUUID();
    project = { ...project, tasks: [...project.tasks, createTask({ id: leafId, parentId: rootId, stage: 2 })] };
    const deleted = await service.deleteTaskDurably(leafId, true);
    expect(deleted.saved).toBe(true);
    const receipt = task(leafId).deletedMeta?.structureRecovery;
    expect(receipt?.tasks).toEqual([]);
    expect(receipt?.witness.taskIds).toContain(leafId);
    const restored = await service.restoreTaskDurably(leafId);
    expect(restored.saved).toBe(true);
    expect(task(leafId).deletedAt).toBeNull();
  });

  it('rejects a later mutator that rewrites a committed receipt, without rotating the child token', async () => {
    await deleteKeepingChildren();
    const admitted = task(parentId).deletedMeta?.structureRecovery;
    if (!admitted) throw new Error('expected receipt');
    const admittedBytes = JSON.stringify(admitted);
    const childBefore = task(childId).structureToken;
    const rewritten = { ...admitted, witness: { ...admitted.witness, postStructureTokens: { ...admitted.witness.postStructureTokens, [childId]: crypto.randomUUID() } } };
    const guard = guardStructureRecoveryReceiptContinuity(project, {
      ...project, tasks: project.tasks.map(item => item.id === parentId
        ? { ...item, deletedMeta: { ...item.deletedMeta!, structureRecovery: rewritten } } : item),
    });
    expect(guard).toBeNull();
    expect(JSON.stringify(task(parentId).deletedMeta?.structureRecovery)).toBe(admittedBytes);
    expect(task(childId).structureToken).toBe(childBefore);
  });

  it('allows a later content-only edit without rotating the receipt-witness token', async () => {
    await deleteKeepingChildren();
    const admitted = task(parentId).deletedMeta?.structureRecovery;
    const token = admitted?.witness.postStructureTokens?.[childId];
    if (!token) throw new Error('expected post token');
    beforeMutation = () => {
      project = { ...project, tasks: project.tasks.map(item => item.id === childId ? { ...item, content: 'later', updatedAt: '2026-12-06T20:00:00.000Z' } : item) };
    };
    await service.deleteTaskDurably(otherId, false);
    expect(task(childId).structureToken).toBe(token);
    expect(task(childId).content).toBe('later');
  });

  it('retains full recovery across the actual export/import task-conversion pipeline', async () => {
    await deleteKeepingChildren();
    const originalIds = project.tasks.map(item => item.id);
    const exported = sanitizeProjectForExport(project, () => []);
    const decoded = JSON.parse(JSON.stringify(exported)) as ExportProject;
    project = {
      ...project,
      id: decoded.id,
      tasks: decoded.tasks.map(item => convertExportTaskToTask(item)),
      connections: decoded.connections,
    };
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(true);
    expect(project.tasks.map(item => item.id)).toEqual(originalIds);
    expect(task(childId).parentId).toBe(parentId);
    expect(project.connections).toContainEqual(originalRelation);
  });

  it('accepts the complete new recovery metadata through the real startup snapshot gate', async () => {
    await deleteKeepingChildren();
    expect(validateOfflineSnapshotProjects([project]).valid).toBe(true);
  });

  it('rejects a startup candidate whose structure token is not a recorder UUID', async () => {
    await deleteKeepingChildren();
    const malformed = structuredClone(project);
    const child = malformed.tasks.find(item => item.id === childId);
    if (!child) throw new Error('expected child');
    child.structureToken = '10001';
    const result = validateOfflineSnapshotProjects([malformed]);
    expect(result.valid).toBe(false);
  });

  it('rejects an entire startup candidate containing malformed inverse metadata without rewriting the raw evidence', async () => {
    await deleteKeepingChildren();
    const malformed = structuredClone(project);
    const receipt = malformed.tasks.find(item => item.id === parentId)?.deletedMeta?.structureRecovery;
    if (!receipt) throw new Error('expected real receipt');
    receipt.tasks[0].fields.stage.before = 'invalid-stage';
    const raw = JSON.stringify(malformed);
    const result = validateOfflineSnapshotProjects([malformed]);
    expect(result.valid).toBe(false);
    expect(JSON.stringify(malformed)).toBe(raw);
  });
  it('retains full recovery through the real project normalization pipeline', async () => {
    await deleteKeepingChildren();
    project = sanitizeProject(JSON.parse(JSON.stringify(project)));
    const result = await service.restoreTaskDurably(parentId);
    expect(result.saved).toBe(true);
    expect(task(childId).parentId).toBe(parentId);
    expect(project.connections).toContainEqual(originalRelation);
  });
  it('does not let another historical relation tombstone erase an original active relation during cascade recovery', async () => {
    const deleted = await service.deleteTaskDurably(parentId, false);
    expect(deleted.saved).toBe(true);
    const historicalTombstone: Connection = {
      ...originalRelation, id: crypto.randomUUID(), title: 'another historical relation',
      deletedAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z',
    };
    project = { ...project, connections: [historicalTombstone] };
    const restored = await service.restoreTaskDurably(parentId);
    expect(restored.saved).toBe(true);
    expect(project.connections).toContainEqual(originalRelation);
    expect(project.connections).toContainEqual(historicalTombstone);
    expect(project.connections.map(connection => connection.id)).toHaveLength(2);
  });
  it('still restores an ordinary cascade deletion without changing original IDs or content', async () => {
    const ids = project.tasks.map(item => item.id);
    const result = await service.deleteTaskDurably(parentId, false);
    expect(result.saved).toBe(true);
    expect(task(childId).deletedAt).toBeTruthy();
    const restored = await service.restoreTaskDurably(parentId);
    expect(restored.saved).toBe(true);
    expect(project.tasks.map(item => item.id)).toEqual(ids);
    expect(task(childId)).toMatchObject({ parentId, content: originalChild.content, deletedAt: null });
    expect(project.connections).toContainEqual(originalRelation);
  });
});
