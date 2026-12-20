import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, Project, Task } from '../models';
import type { QueuedAction } from './action-queue.types';
import type { ConflictRecord } from './conflict-storage.helpers';
import { captureConflictFingerprint } from './project-operation-conflict-fingerprint';
import { captureRemoteTombstonePreimage } from './remote-tombstone-preimage.helpers';
import {
  createProject,
  createProjectOperationServiceSpecContext,
  type ProjectOperationServiceSpecContext,
} from './project-operation.test-harness';

const OWNER = 'user-1';
const PROJECT_ID = 'proj-tombstone';
const TARGET_ID = 'task-target';

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    content: `${id}-content`,
    stage: 0,
    parentId: null,
    order: 0,
    rank: 0,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    displayId: id,
    ...overrides,
  };
}

function connection(id: string, source: string, target: string): Connection {
  return {
    id, source, target, title: id, description: '',
    identityVersion: 1, updatedAt: '2026-12-14T00:00:00.000Z',
  } as Connection;
}

function project(tasks: Task[], connections: Connection[] = [], overrides: Partial<Project> = {}): Project {
  return createProject({
    id: PROJECT_ID,
    name: 'Tombstone Project',
    version: 4,
    tasks,
    connections,
    ...overrides,
  });
}

function tombstoneConflict(
  localProject: Project,
  target: Task,
  overrides: Partial<ConflictRecord> = {},
): ConflictRecord {
  const remoteProject = {
    ...localProject,
    tasks: localProject.tasks.filter(item => item.id !== target.id),
    version: 5,
  };
  return {
    projectId: PROJECT_ID,
    ownerUserId: OWNER,
    localProject,
    remoteProject,
    remoteSnapshotFresh: true,
    conflictedAt: '2026-12-15T00:00:00.000Z',
    localVersion: localProject.version ?? 0,
    remoteVersion: remoteProject.version,
    reason: 'version_mismatch',
    acknowledged: false,
    operationConflicts: [{
      actionId: 'action-target',
      actionType: 'task:update',
      entityType: 'task',
      entityId: target.id,
      projectId: PROJECT_ID,
      operationId: 'op-target',
      localEntity: target,
      remoteEntity: { ...target, title: '', content: '', deletedAt: '2026-12-15T00:10:00.000Z' },
      code: 'TASK_REMOTE_TOMBSTONE_NEWER',
      message: '云端已永久删除',
      conflictedAt: '2026-12-15T00:00:00.000Z',
      reason: 'remote-tombstone',
    }],
    ...overrides,
  };
}

function queuedTaskAction(id: string, operationId: string, taskId: string): QueuedAction {
  return {
    id, operationId, type: 'update', entityType: 'task', entityId: taskId,
    payload: { task: task(taskId), projectId: PROJECT_ID, sourceUserId: OWNER },
    timestamp: Date.now(), retryCount: 0, syncState: 'pending_sync',
  } as QueuedAction;
}

interface HarnessOptions {
  localProject: Project;
  conflict: ConflictRecord;
  remoteProject: Project;
  pending?: QueuedAction[];
  tombstoneIds?: string[];
  cacheOnly?: boolean;
  fromRemote?: boolean;
  onTombstoneRead?: () => void;
  transitionStatus?: 'committed' | 'missing';
  moveOutcome?: 'dead-letter' | 'retry';
  beforeSettle?: () => void;
}

function createHarness(options: HarnessOptions) {
  const ctx = createProjectOperationServiceSpecContext();
  let projects = [structuredClone(options.localProject)];
  let stored: ConflictRecord | null = structuredClone(options.conflict);
  let pending = structuredClone(options.pending ?? []);
  const deadLettered: QueuedAction[] = [];
  const savedSnapshots: Project[][] = [];
  const savedConflicts: ConflictRecord[] = [];

  ctx.mockUserSession.currentUserId.mockReturnValue(OWNER);
  ctx.mockAuth.currentUserId.mockReturnValue(OWNER);
  ctx.mockAuth.captureAuthIdentityFence.mockReturnValue('fence-1');
  ctx.mockUserSession.isSessionContextCurrent.mockReturnValue(true);
  ctx.mockUserSession.getCurrentSessionGeneration.mockReturnValue(1);

  ctx.mockProjectState.projects.mockImplementation(() => projects);
  ctx.mockProjectState.getProjectsWithCurrentData.mockImplementation(() => projects);
  ctx.mockProjectState.getProjectWithCurrentData.mockImplementation(
    projectId => projects.find(item => item.id === projectId),
  );
  ctx.mockProjectState.updateProjects.mockImplementation(updater => {
    projects = updater(projects);
  });

  ctx.mockConflictStorage.getConflict.mockImplementation(async () => stored);
  ctx.mockConflictStorage.saveConflict.mockImplementation(async (record: ConflictRecord) => {
    savedConflicts.push(structuredClone(record));
    stored = structuredClone(record);
    return true;
  });
  Object.assign(ctx.mockConflictStorage, {
    persistProjectConflictLocalHandoffRequirement: vi.fn(async () => ({ status: 'committed' })),
    reserveProjectConflictLocalHandoff: vi.fn(async (input: { reservationId: string }) => (
      { status: 'committed', reservationId: input.reservationId }
    )),
    verifyProjectConflictLocalHandoffReservation: vi.fn(async () => ({ status: 'committed' })),
    advanceProjectConflictLocalHandoff: vi.fn(async () => ({ status: 'committed' })),
    deleteCompletedProjectConflictLocalHandoff: vi.fn(async () => {
      stored = null;
      return { status: 'committed' };
    }),
    supersedeStaleProjectConflictLocalHandoff: vi.fn(async () => {
      stored = stored ? { ...stored, localHandoff: undefined } : null;
      return { status: 'committed' };
    }),
  });

  const taskSyncOps = (ctx.projectConflict as unknown as {
    taskSyncOps: Record<string, unknown>;
  }).taskSyncOps;
  taskSyncOps['getTombstoneIdsWithStatus'] = vi.fn(async () => {
    options.onTombstoneRead?.();
    return {
      ids: new Set(options.tombstoneIds ?? [TARGET_ID]),
      deletedAtByTaskId: new Map([[TARGET_ID, Date.now()]]),
      fromRemote: options.fromRemote ?? true,
      localCacheOnly: options.cacheOnly ?? false,
      timestamp: Date.now(),
    };
  });

  ctx.mockActionQueue.getPendingActionsForProject.mockImplementation(() => pending);
  ctx.mockActionQueue.discardActions.mockImplementation((predicate: (action: QueuedAction) => boolean) => {
    const before = pending.length;
    pending = pending.filter(action => !predicate(action));
    return before - pending.length;
  });
  Object.assign(ctx.mockActionQueue, {
    moveToDeadLetterDurablyForOwner: vi.fn(async (_owner: string, action: QueuedAction) => {
      const outcome = options.moveOutcome ?? 'dead-letter';
      if (outcome === 'dead-letter') {
        deadLettered.push(action);
        pending = pending.filter(item => item.id !== action.id);
      }
      return outcome;
    }),
    transitionLocalHandoffStrictlyForOwner: vi.fn(async (input: {
      actionId: string; operationId: string; nextState: string;
    }) => {
      if (options.transitionStatus === 'missing') return { status: 'missing' };
      const action = pending.find(item => item.id === input.actionId) ?? {
        id: input.actionId, operationId: input.operationId, localHandoff: {},
      };
      return {
        status: 'committed',
        action: { ...action, localHandoff: { ...(action.localHandoff ?? {}), state: input.nextState } },
      };
    }),
    removeCompletedLocalHandoffStrictlyForOwner: vi.fn(async (input: { actionId: string }) => {
      pending = pending.filter(item => item.id !== input.actionId);
      return { status: 'committed' };
    }),
    settleResolvedProjectDeadLetters: vi.fn(async () => true),
  });

  ctx.mockSyncCoordinator.conflictData.mockReturnValue(null);
  ctx.mockSyncCoordinator.loadSingleProjectFromCloud.mockResolvedValue(options.remoteProject);
  ctx.mockSyncCoordinator.validateAndRebalance.mockImplementation((value: Project) => value);
  ctx.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockImplementation(async (next: Project[]) => {
    savedSnapshots.push(structuredClone(next));
  });
  ctx.mockProjectConflictDirectSync.executeDurably.mockImplementation(async (
    input: unknown,
    settle: (input: unknown, fence: () => boolean) => Promise<'complete' | 'retry' | 'stale'>,
  ) => {
    const raw = input as {
      ownerUserId: string;
      sessionGeneration: number;
      authFence: string;
      resolvedProject: Project;
      conflictRecord?: ConflictRecord;
    };
    const settlementInput = {
      ownerUserId: raw.ownerUserId,
      sessionGeneration: raw.sessionGeneration,
      authFence: raw.authFence,
      projectId: raw.resolvedProject.id,
      actionId: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      payloadDigest: crypto.randomUUID(),
      conflictFingerprint: crypto.randomUUID(),
      reservationId: crypto.randomUUID(),
      resolvedProject: raw.resolvedProject,
      conflictRecord: raw.conflictRecord,
    };
    options.beforeSettle?.();
    const settled = await settle(settlementInput, () => true);
    return { status: settled === 'complete' ? 'complete' : 'deferred' };
  });

  return {
    ctx,
    getProjects: () => projects,
    getPending: () => pending,
    deadLettered,
    savedSnapshots,
    savedConflicts,
    finish() {
      stored = null;
    },
  };
}

function fingerprint(conflict: ConflictRecord) {
  return captureConflictFingerprint(conflict, null, OWNER);
}

function preimageDigest(project: Project, taskIds: string[] = [TARGET_ID]): string {
  return captureRemoteTombstonePreimage(project, taskIds).digest;
}

describe('ProjectOperationService.resolveRemoteTombstoneConflict', () => {
  let ctx: ProjectOperationServiceSpecContext;

  beforeEach(() => {
    ctx = createProjectOperationServiceSpecContext();
  });

  it('rejects a stale fingerprint before any local mutation', async () => {
    const target = task(TARGET_ID);
    const local = project([target]);
    const h = createHarness({ localProject: local, conflict: tombstoneConflict(local, target), remoteProject: local });
    const stale = { ...fingerprint(tombstoneConflict(local, target)), conflictedAt: '2026-01-01T00:00:00.000Z' };

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER, conflictFingerprint: stale, targetPreimageDigest: preimageDigest(local),
    })).resolves.toBe(false);

    expect(h.getProjects()).toEqual([local]);
    expect(h.ctx.mockProjectState.updateProjects).not.toHaveBeenCalled();
  });

  it('rejects cache-only or non-remote tombstone readback', async () => {
    const target = task(TARGET_ID);
    const local = project([target]);
    const h = createHarness({
      localProject: local, conflict: tombstoneConflict(local, target), remoteProject: local,
      cacheOnly: true,
    });

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER,
      conflictFingerprint: fingerprint(tombstoneConflict(local, target)), targetPreimageDigest: preimageDigest(local),
    })).resolves.toBe(false);

    expect(h.getProjects()).toEqual([local]);
    expect(h.ctx.mockProjectState.updateProjects).not.toHaveBeenCalled();
  });

  it('accepts a fresh remote tombstone and removes only the target and incident connections', async () => {
    const target = task(TARGET_ID);
    const keep = task('task-keep');
    const local = project(
      [target, keep],
      [connection('conn-target', TARGET_ID, 'task-keep'), connection('conn-keep', 'task-keep', 'task-keep')],
    );
    const conflict = tombstoneConflict(local, target);
    const h = createHarness({ localProject: local, conflict, remoteProject: { ...local, tasks: [keep] } });

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER, conflictFingerprint: fingerprint(conflict), targetPreimageDigest: preimageDigest(local),
    })).resolves.toBe(true);

    const resolved = h.getProjects()[0];

    expect(resolved.tasks.map(item => item.id)).toEqual(['task-keep']);
    expect(resolved.connections.map(item => item.id)).toEqual(['conn-keep']);
  });

  it('keeps descendants attached by reparenting them instead of leaving invalid parent refs', async () => {
    const grandparent = task('task-grandparent');
    const target = task(TARGET_ID, { parentId: grandparent.id });
    const child = task('task-child', { parentId: TARGET_ID });
    const local = project(
      [grandparent, target, child],
      [connection('conn-target-child', TARGET_ID, child.id)],
    );
    const conflict = tombstoneConflict(local, target);
    const h = createHarness({ localProject: local, conflict, remoteProject: { ...local, tasks: [grandparent, child] } });

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER, conflictFingerprint: fingerprint(conflict), targetPreimageDigest: preimageDigest(local),
    })).resolves.toBe(true);

    const resolved = h.getProjects()[0];
    const childAfter = resolved.tasks.find(item => item.id === child.id);
    expect(childAfter).toBeDefined();
    expect(childAfter?.parentId).toBe(grandparent.id);
    expect(resolved.tasks.some(item => item.id === TARGET_ID)).toBe(false);
  });

  it('retires the exact queued target action and preserves an unrelated pending action', async () => {
    const target = task(TARGET_ID);
    const keep = task('task-keep');
    const local = project([target, keep]);
    const conflict = tombstoneConflict(local, target);
    const targetAction = queuedTaskAction('action-target', 'op-target', TARGET_ID);
    const unrelatedAction = queuedTaskAction('action-keep', 'op-keep', 'task-keep');
    const h = createHarness({
      localProject: local, conflict, remoteProject: { ...local, tasks: [keep] },
      pending: [targetAction, unrelatedAction],
    });

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER, conflictFingerprint: fingerprint(conflict), targetPreimageDigest: preimageDigest(local),
    })).resolves.toBe(true);

    expect(h.getPending().map(item => item.id)).toEqual(['action-keep']);
    expect(h.deadLettered.map(item => item.id)).toContain('action-target');
  });

  it('settles original queue evidence when the target is already absent locally', async () => {
    const target = task(TARGET_ID);
    const keep = task('task-keep');
    const localWithoutTarget = project([keep]);
    const evidenceProject = project([target, keep]);
    const conflict = tombstoneConflict(evidenceProject, target);
    const targetAction = queuedTaskAction('action-target', 'op-target', TARGET_ID);
    const h = createHarness({
      localProject: localWithoutTarget, conflict, remoteProject: { ...localWithoutTarget },
      pending: [targetAction],
    });

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER, conflictFingerprint: fingerprint(conflict), targetPreimageDigest: preimageDigest(localWithoutTarget),
    })).resolves.toBe(true);

    expect(h.getProjects()[0].tasks.map(item => item.id)).toEqual(['task-keep']);
    expect(h.getPending()).toEqual([]);
  });

  it('blocks acceptance when the old handoff action cannot be transitioned exactly', async () => {
    const target = task(TARGET_ID);
    const local = project([target]);
    const conflict = tombstoneConflict(local, target, {
      localHandoff: {
        kind: 'resolved-project-conflict', state: 'required', ownerUserId: OWNER, projectId: PROJECT_ID,
        actionId: 'action-old-handoff', operationId: 'op-old-handoff', payloadDigest: 'payload-old',
        conflictFingerprint: 'fingerprint-old',
      },
    });
    const oldAction = queuedTaskAction('action-old-handoff', 'op-old-handoff', TARGET_ID);
    oldAction.localHandoff = { ...conflict.localHandoff! };
    const h = createHarness({
      localProject: local, conflict, remoteProject: { ...local, tasks: [] },
      pending: [oldAction], transitionStatus: 'missing',
    });

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER,
      conflictFingerprint: fingerprint(conflict), targetPreimageDigest: preimageDigest(local),
    })).resolves.toBe(false);

    expect(h.getProjects()).toEqual([local]);
    expect(h.getPending().map(item => item.id)).toEqual(['action-old-handoff']);
  });

  it('blocks acceptance after an owner switch', async () => {
    const target = task(TARGET_ID);
    const local = project([target]);
    const conflict = tombstoneConflict(local, target);
    const h = createHarness({
      localProject: local, conflict, remoteProject: { ...local, tasks: [] },
      onTombstoneRead: () => {
        h.ctx.mockUserSession.currentUserId.mockReturnValue('user-2');
        h.ctx.mockAuth.currentUserId.mockReturnValue('user-2');
      },
    });

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER, conflictFingerprint: fingerprint(conflict), targetPreimageDigest: preimageDigest(local),
    })).resolves.toBe(false);

    expect(h.getProjects()).toEqual([local]);
    expect(h.ctx.mockProjectState.updateProjects).not.toHaveBeenCalled();
  });

  it('rejects a stale exported preimage without touching the queue or conflict', async () => {
    const oldTarget = task(TARGET_ID, { content: 'old-exported-content' });
    const oldLocal = project([oldTarget]);
    const newTarget = task(TARGET_ID, {
      content: 'new-current-content', updatedAt: '2026-12-15T01:00:00.000Z',
    });
    const current = project([newTarget]);
    const conflict = tombstoneConflict(oldLocal, oldTarget);
    const targetAction = queuedTaskAction('action-target', 'op-target', TARGET_ID);
    const h = createHarness({
      localProject: current, conflict, remoteProject: oldLocal, pending: [targetAction],
    });

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER,
      conflictFingerprint: fingerprint(conflict), targetPreimageDigest: preimageDigest(oldLocal),
    })).resolves.toBe(false);

    expect(h.getProjects()).toEqual([current]);
    expect(h.getPending().map(item => item.id)).toEqual(['action-target']);
    expect(h.savedConflicts).toEqual([]);
  });

  it('fails closed when the project changes before writer persistence', async () => {
    const target = task(TARGET_ID);
    const keep = task('task-keep');
    const local = project([target, keep]);
    const conflict = tombstoneConflict(local, target);
    let mutate: (() => void) | null = null;
    const h = createHarness({
      localProject: local, conflict, remoteProject: { ...local, tasks: [keep] },
      beforeSettle: () => mutate?.(),
    });
    mutate = () => {
      const live = h.getProjects()[0].tasks.find(item => item.id === TARGET_ID)!;
      live.content = 'changed-during-writer';
    };

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER,
      conflictFingerprint: fingerprint(conflict), targetPreimageDigest: preimageDigest(local),
    })).resolves.toBe(false);

    expect(h.getProjects()[0].tasks.some(item => item.id === TARGET_ID)).toBe(true);
    expect(h.ctx.mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(h.savedConflicts[0]?.localProject.tasks.find(item => item.id === TARGET_ID)?.content)
      .toBe('task-target-content');
  });

  it('saves the latest local projection and keeps the older snapshot as historical evidence', async () => {
    const oldTarget = task(TARGET_ID, { content: 'old-conflict-content' });
    const oldLocal = project([oldTarget]);
    const newTarget = task(TARGET_ID, {
      content: 'latest-authoritative-content', updatedAt: '2026-12-15T01:00:00.000Z',
    });
    const current = project([newTarget]);
    const conflict = tombstoneConflict(oldLocal, oldTarget);
    const h = createHarness({
      localProject: current, conflict, remoteProject: { ...current, tasks: [] },
    });

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER,
      conflictFingerprint: fingerprint(conflict), targetPreimageDigest: preimageDigest(current),
    })).resolves.toBe(true);

    expect(h.savedConflicts[0]?.localProject.tasks[0]?.content).toBe('latest-authoritative-content');
    expect(h.savedConflicts[0]?.historicalConflictSnapshots?.[0]?.localProject.tasks[0]?.content)
      .toBe('old-conflict-content');
  });

  it('blocks acceptance when exact queued retirement does not reach dead-letter', async () => {
    const target = task(TARGET_ID);
    const local = project([target]);
    const conflict = tombstoneConflict(local, target);
    const targetAction = queuedTaskAction('action-target', 'op-target', TARGET_ID);
    const h = createHarness({
      localProject: local, conflict, remoteProject: { ...local, tasks: [] },
      pending: [targetAction], moveOutcome: 'retry',
    });

    await expect(h.ctx.service.resolveRemoteTombstoneConflict({
      projectId: PROJECT_ID, taskIds: [TARGET_ID], ownerUserId: OWNER,
      conflictFingerprint: fingerprint(conflict), targetPreimageDigest: preimageDigest(local),
    })).resolves.toBe(false);

    expect(h.getProjects()).toEqual([local]);
    expect(h.getPending().map(item => item.id)).toEqual(['action-target']);
    expect(h.ctx.mockProjectState.updateProjects).not.toHaveBeenCalled();
  });
});