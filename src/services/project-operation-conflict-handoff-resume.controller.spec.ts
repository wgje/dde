import { describe, expect, it, vi } from 'vitest';
import type { QueuedAction } from './action-queue.types';
import type { ConflictRecord } from './conflict-storage.helpers';
import {
  createStoredConflictHandoffResume,
  resumeStoredConflictHandoff,
} from './project-operation-conflict-handoff-resume.controller';

const RESERVATION_ID = 'reservation-1';

function createConflict(state: 'required' | 'reserved' | 'effects-applied' | 'complete' = 'reserved'): ConflictRecord {
  return {
    projectId: 'proj-1',
    ownerUserId: 'user-1',
    localProject: { id: 'proj-1', name: 'Local', tasks: [], connections: [] } as never,
    conflictedAt: '2026-12-03T00:00:00.000Z',
    localVersion: 2,
    reason: 'version_mismatch',
    localHandoff: {
      kind: 'resolved-project-conflict',
      state,
      ownerUserId: 'user-1',
      projectId: 'proj-1',
      actionId: 'action-1',
      operationId: 'operation-1',
      payloadDigest: 'digest-1',
      conflictFingerprint: 'fingerprint-1',
      ...(state === 'required' ? {} : { reservationId: RESERVATION_ID }),
    },
  };
}

function createAction(): QueuedAction {
  return {
    id: 'action-1',
    type: 'update',
    entityType: 'project',
    entityId: 'proj-1',
    operationId: 'operation-1',
    payload: { project: { id: 'proj-1', name: 'Resolved', tasks: [], connections: [] } },
    timestamp: 0,
    createdAt: '2026-12-03T00:00:00.000Z',
    retryCount: 0,
    syncState: 'held',
    localHandoff: {
      kind: 'resolved-project-conflict',
      state: 'reserved',
      ownerUserId: 'user-1',
      projectId: 'proj-1',
      actionId: 'action-1',
      operationId: 'operation-1',
      payloadDigest: 'digest-1',
      conflictFingerprint: 'fingerprint-1',
      reservationId: RESERVATION_ID,
    },
  } as unknown as QueuedAction;
}

function createDeps(overrides: Partial<Parameters<typeof resumeStoredConflictHandoff>[1]> = {}) {
  return {
    isSessionCurrent: () => true,
    getRemainingConflict: async () => null,
    getQueueStorageLoadState: () => 'loaded' as string | undefined,
    getPendingActionsForProject: () => [createAction()],
    requestRecovery: vi.fn(() => true),
    clearCompleted: vi.fn(async () => ({ status: 'committed' as const })),
    getActiveConflict: () => null,
    clearActiveConflict: vi.fn(),
    ...overrides,
  };
}

const session = { ownerUserId: 'user-1', sessionGeneration: 1 };

describe('resumeStoredConflictHandoff', () => {
  it('does not claim the old conflict disappeared when retirement promotes late evidence', async () => {
    const conflict = createConflict('complete');
    const replacement = { ...conflict, localHandoff: undefined,
      localProject: { ...conflict.localProject, name: 'Late evidence' } };
    const clearActiveConflict = vi.fn();
    const deps = { ...createDeps({ getPendingActionsForProject: () => [],
      getActiveConflict: () => ({ projectId: conflict.projectId, conflictedAt: conflict.conflictedAt,
        local: conflict.localProject }), clearActiveConflict }),
      getRemainingConflict: async () => replacement,
    };
    await resumeStoredConflictHandoff(
      { projectId: 'proj-1', storedConflict: conflict, sessionContext: session }, deps,
    );
    expect(clearActiveConflict).not.toHaveBeenCalled();
  });

  it('never clears active state after the owner/session changes during durable retirement', async () => {
    let current = true;
    const conflict = createConflict('complete');
    const clearActiveConflict = vi.fn();
    const deps = {
      ...createDeps({
        getPendingActionsForProject: () => [],
        getActiveConflict: () => ({ projectId: conflict.projectId, conflictedAt: conflict.conflictedAt,
          local: conflict.localProject }),
        clearCompleted: vi.fn(async () => { current = false; return { status: 'committed' as const }; }),
        clearActiveConflict,
      }),
      isSessionCurrent: () => current,
    };
    await resumeStoredConflictHandoff(
      { projectId: 'proj-1', storedConflict: conflict, sessionContext: session }, deps,
    );
    expect(clearActiveConflict).not.toHaveBeenCalled();
  });
  it('requests the real recovery controller for an intact held handoff', async () => {
    const deps = createDeps();

    await expect(resumeStoredConflictHandoff(
      { projectId: 'proj-1', storedConflict: createConflict('reserved'), sessionContext: session }, deps,
    )).resolves.toEqual({ status: 'recovery-requested' });

    expect(deps.requestRecovery).toHaveBeenCalledOnce();
    expect(deps.clearCompleted).not.toHaveBeenCalled();
  });

  it('fails closed when the handoff belongs to another owner', async () => {
    const deps = createDeps();
    const conflict = createConflict('reserved');
    conflict.localHandoff!.ownerUserId = 'other-owner';

    await expect(resumeStoredConflictHandoff(
      { projectId: 'proj-1', storedConflict: conflict, sessionContext: session }, deps,
    )).resolves.toEqual({ status: 'owner-mismatch' });

    expect(deps.requestRecovery).not.toHaveBeenCalled();
  });

  it('rejects reserved-state handoffs that lost their reservation identity', async () => {
    const deps = createDeps();
    const conflict = createConflict('reserved');
    delete conflict.localHandoff!.reservationId;

    await expect(resumeStoredConflictHandoff(
      { projectId: 'proj-1', storedConflict: conflict, sessionContext: session }, deps,
    )).resolves.toEqual({ status: 'invalid-handoff' });

    expect(deps.requestRecovery).not.toHaveBeenCalled();
  });

  it('reports a missing replay action instead of pretending to recover', async () => {
    const deps = createDeps({ getPendingActionsForProject: () => [] });

    await expect(resumeStoredConflictHandoff(
      { projectId: 'proj-1', storedConflict: createConflict('effects-applied'), sessionContext: session }, deps,
    )).resolves.toEqual({ status: 'action-missing' });

    expect(deps.requestRecovery).not.toHaveBeenCalled();
  });

  it('clears a completed handoff whose action is already gone', async () => {
    const deps = createDeps({ getPendingActionsForProject: () => [] });

    await expect(resumeStoredConflictHandoff(
      { projectId: 'proj-1', storedConflict: createConflict('complete'), sessionContext: session }, deps,
    )).resolves.toEqual({ status: 'already-complete', cleared: true });

    expect(deps.clearCompleted).toHaveBeenCalledWith(expect.objectContaining({
      ownerUserId: 'user-1', projectId: 'proj-1', reservationId: RESERVATION_ID,
    }));
    expect(deps.requestRecovery).not.toHaveBeenCalled();
  });

  it('does not claim cleared when completed-record cleanup fails', async () => {
    const deps = createDeps({
      getPendingActionsForProject: () => [],
      clearCompleted: vi.fn(async () => ({ status: 'storage-failed' as const })),
    });

    await expect(resumeStoredConflictHandoff(
      { projectId: 'proj-1', storedConflict: createConflict('complete'), sessionContext: session }, deps,
    )).resolves.toEqual({ status: 'already-complete', cleared: false });
  });

  it('waits for owner storage load instead of promising recovery', async () => {
    const getPendingActionsForProject = vi.fn(() => [createAction()]);
    const deps = createDeps({ getQueueStorageLoadState: () => 'loading', getPendingActionsForProject });

    await expect(resumeStoredConflictHandoff(
      { projectId: 'proj-1', storedConflict: createConflict('required'), sessionContext: session }, deps,
    )).resolves.toEqual({ status: 'awaiting-storage-load' });

    expect(deps.requestRecovery).toHaveBeenCalledOnce();
    expect(getPendingActionsForProject).not.toHaveBeenCalled();
  });

  it('reports recovery unavailable when the queue has no registered recovery entry', async () => {
    const deps = createDeps({ requestRecovery: vi.fn(() => false) });

    await expect(resumeStoredConflictHandoff(
      { projectId: 'proj-1', storedConflict: createConflict('required'), sessionContext: session }, deps,
    )).resolves.toEqual({ status: 'recovery-unavailable' });
  });
});

describe('createStoredConflictHandoffResume', () => {
  it('awaits durable recovery and reports completion instead of immediately returning pending', async () => {
    let finish!: () => void;
    const flight = new Promise<void>(resolve => { finish = resolve; });
    const record = createConflict('reserved');
    let remaining: ConflictRecord | null = record;
    const recovery = vi.fn(async () => { await flight; remaining = null; return true; });
    const clearActiveConflict = vi.fn();
    const resume = createStoredConflictHandoffResume({
      isSessionCurrent: () => true, getRemainingConflict: async () => remaining,
      getRetiredConflict: async () => ({ ...record, localHandoff: undefined, acknowledged: true,
        retiredLocalHandoffs: [{ ...record.localHandoff!, reservationId: record.localHandoff!.reservationId! }] }),
      getActionQueue: () => ({ getCurrentOwnerStorageLoadState: () => 'loaded',
        getPendingActionsForProject: () => [createAction()],
        requestProjectConflictHandoffRecoveryAndWait: recovery }),
      clearCompleted: vi.fn(async () => ({ status: 'committed' as const })),
      getActiveConflict: () => null, clearActiveConflict,
      toast: { info: vi.fn(), warning: vi.fn() }, logger: { warn: vi.fn(), error: vi.fn() },
    });
    let returned = false;
    const result = resume('proj-1', record, session).then(value => { returned = true; return value; });
    await vi.waitFor(() => expect(recovery).toHaveBeenCalledOnce());
    expect(returned).toBe(false);
    finish();
    await expect(result).resolves.toBe(true);
  });

  it.each(['missing', 'mismatched', 'replacement', 'rejected'])(
    'does not infer settlement from an empty conflict read with %s completion evidence', async scenario => {
      const record = createConflict('reserved');
      const resume = createStoredConflictHandoffResume({
        isSessionCurrent: () => true,
        getRemainingConflict: async () => scenario === 'replacement' ? record : null,
        getRetiredConflict: async () => scenario === 'missing' ? null : ({ ...record,
          acknowledged: true, localHandoff: undefined, retiredLocalHandoffs: [{
            ...record.localHandoff!, operationId: 'another-operation', reservationId: RESERVATION_ID }] }),
        getActionQueue: () => ({ getCurrentOwnerStorageLoadState: () => 'loaded',
          getPendingActionsForProject: () => [createAction()],
          requestProjectConflictHandoffRecoveryAndWait: async () => {
            if (scenario === 'rejected') throw new Error('synthetic unavailable');
            return true;
          } }),
        clearCompleted: vi.fn(async () => ({ status: 'committed' as const })),
        getActiveConflict: () => null, clearActiveConflict: vi.fn(),
        toast: { info: vi.fn(), warning: vi.fn() }, logger: { warn: vi.fn(), error: vi.fn() },
      });
      await expect(resume('proj-1', record, session)).resolves.toBe(false);
    });

  it('reports storage pause rather than claiming recovery started for a frozen queue', async () => {
    const toast = { info: vi.fn(), warning: vi.fn() };
    const requester = vi.fn(() => true);
    const resume = createStoredConflictHandoffResume({
      isSessionCurrent: () => true, getRemainingConflict: async () => null,
      getActionQueue: () => ({ queueFrozen: () => true,
        requestProjectConflictHandoffRecovery: requester }),
      clearCompleted: vi.fn(async () => ({ status: 'committed' as const })),
      getActiveConflict: () => null, clearActiveConflict: vi.fn(), toast,
      logger: { warn: vi.fn(), error: vi.fn() },
    });
    await resume('proj-1', createConflict('reserved'), session);
    expect(requester).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith('存储待恢复', expect.any(String));
  });
  it('retries durable storage before resuming the original decision without submitting a replacement', async () => {
    let frozen = true;
    const retry = vi.fn(async () => { frozen = false; return true; });
    const requester = vi.fn(() => true);
    const toast = { info: vi.fn(), warning: vi.fn() };
    const resume = createStoredConflictHandoffResume({
      isSessionCurrent: () => true, getRemainingConflict: async () => null,
      getActionQueue: () => ({ queueFrozen: () => frozen, retryFrozenStorage: retry,
        requestProjectConflictHandoffRecovery: requester }),
      clearCompleted: vi.fn(async () => ({ status: 'committed' as const })),
      getActiveConflict: () => null, clearActiveConflict: vi.fn(), toast,
      logger: { warn: vi.fn(), error: vi.fn() },
    });
    await resume('proj-1', createConflict('reserved'), session);
    expect(retry).toHaveBeenCalledOnce(); expect(requester).toHaveBeenCalledOnce();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('reports the outcome through toast and logger without touching remote data', async () => {
    const toast = { info: vi.fn(), warning: vi.fn() };
    const logger = { error: vi.fn(), warn: vi.fn() };
    const resume = createStoredConflictHandoffResume({
      isSessionCurrent: () => true,
    getRemainingConflict: async () => null,
      getActionQueue: () => ({ requestProjectConflictHandoffRecovery: () => true }),
      clearCompleted: vi.fn(async () => ({ status: 'committed' as const })),
      getActiveConflict: () => null,
      clearActiveConflict: vi.fn(),
      toast,
      logger,
    });

    await resume('proj-1', createConflict('reserved'), session);

    expect(toast.info).toHaveBeenCalledWith('已请求恢复原决策', expect.stringContaining('本次新选择未提交'));
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('escalates a missing action to an explicit warning that preserves evidence', async () => {
    const toast = { info: vi.fn(), warning: vi.fn() };
    const logger = { error: vi.fn(), warn: vi.fn() };
    const resume = createStoredConflictHandoffResume({
      isSessionCurrent: () => true,
    getRemainingConflict: async () => null,
      getActionQueue: () => ({
        getCurrentOwnerStorageLoadState: () => 'loaded',
        getPendingActionsForProject: () => [],
        requestProjectConflictHandoffRecovery: () => true,
      }),
      clearCompleted: vi.fn(async () => ({ status: 'committed' as const })),
      getActiveConflict: () => null,
      clearActiveConflict: vi.fn(),
      toast,
      logger,
    });

    await resume('proj-1', createConflict('required'), session);

    expect(logger.error).toHaveBeenCalledWith('既有冲突决策找不到待重放动作', expect.any(Object));
    expect(toast.warning).toHaveBeenCalledWith('冲突决策待恢复', expect.stringContaining('请勿清理存储'));
  });
});
