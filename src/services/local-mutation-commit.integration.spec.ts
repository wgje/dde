import { ActionQueueRetrySupersessionController } from './action-queue-retry-supersession.controller';
import { LocalMutationStartupRecoveryService } from './local-mutation-startup-recovery.service';
import { ActionQueueService } from './action-queue.service';
import { ActionQueueEnqueueMutationService } from './action-queue-enqueue-mutation.service';
import { createTask, createTaskRecordTrackingSpecHarness } from './task-record-tracking.service.spec-helpers';
import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitLocalMutation, type LocalMutationCommitRuntime } from './local-mutation-commit';
import { ProjectOfflineSnapshotService } from '../app/core/services/sync/project-offline-snapshot.service';
import { QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME, QueueBackupService } from './queue-backup.service';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { StartupPlaceholderStateService } from './startup-placeholder-state.service';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import { buildHistoricalTaskPositionRecovery, planHistoricalTaskPositionPatch } from './queue-backup-local-mutation-recovery.helpers';
import type { QueueBackupLocalMutationIntentInput } from './queue-backup-local-mutation-journal';
import type { Project } from '../models';
import type { QueuedAction } from './action-queue.types';

let owner: string;
let incarnation: number;
const inspectors: SnapshotDurableAuthority[] = [];
beforeEach(() => { vi.stubGlobal('indexedDB', new IDBFactory()); owner = crypto.randomUUID(); incarnation = 1; localStorage.clear(); });
afterEach(() => { for (const inspector of inspectors.splice(0)) inspector.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });
function fixture() {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [ProjectOfflineSnapshotService, QueueBackupService, LocalMutationStartupRecoveryService,
    { provide: AuthService, useValue: { currentUserId: () => owner, captureAuthIdentityFence: () => `${incarnation}:${owner}` } },
    { provide: StartupPlaceholderStateService, useValue: { isHintOnlyActive: () => false } },
    { provide: LoggerService, useValue: { category: () => log } },
    { provide: SentryLazyLoaderService, useValue: { captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() } },
  ] });
  const snapshot = runInInjectionContext(injector, () => injector.get(ProjectOfflineSnapshotService));
  const queue = runInInjectionContext(injector, () => injector.get(QueueBackupService));
  const recovery = runInInjectionContext(injector, () => injector.get(LocalMutationStartupRecoveryService));
  const runtime: LocalMutationCommitRuntime = {
    reserve: (...args) => snapshot.reserveLocalMutationSnapshot(...args),
    prepare: (...args) => queue.prepareLocalMutationJournal(...args),
    commit: (...args) => snapshot.commitLocalMutationSnapshot(...args),
    activate: (scope, identity, proof, guard) => queue.activateLocalMutationJournal(scope, identity, proof.binding, proof.token, guard),
  };
  const project: Project = { id: crypto.randomUUID(), name: 'retained original project', description: '', createdDate: '2026-12-07', tasks: [], connections: [] };
  const action: QueuedAction = { id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityType: 'project', entityId: project.id,
    type: 'update', payload: { project, sourceUserId: owner }, timestamp: 1, localCommittedAt: 1, retryCount: 0, syncState: 'pending_sync' };
  const intent: QueueBackupLocalMutationIntentInput = { operationIds: [action.operationId], ownerUserId: owner, projectIds: [project.id],
    actionIds: [action.id], actions: [action], touchedEntities: [{ entityType: 'project', entityId: project.id, before: null, after: { name: project.name }, structuralReceiptBindings: [] }],
    structuralReceiptBindings: [], baseline: 'original-baseline', timestamp: 1, expectedSnapshot: { candidateId: crypto.randomUUID() } };
  const capturedOwner = owner; const capturedIncarnation = incarnation;
  const guard = { isCurrent: () => owner === capturedOwner && incarnation === capturedIncarnation };
  return { queue, snapshot, recovery, runtime, project, intent, guard };
}
function inspect() { const value = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory }); inspectors.push(value); return value; }
async function prepareCoveredHistoricalProject() {
  const f = fixture();
  await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
    runtime: { ...f.runtime, activate: async () => { throw new Error('crash before queue seal'); } } });
  await commitUnmarkedSnapshot(f.project);
  const before = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries.find(entry => entry.phase === 'prepared')!;
  expect((await f.queue.updateQueueStrictly(owner, queue => [...queue, ...f.intent.actions])).status).toBe('committed');
  return { f, before };
}
async function bumpJournalRetirementGeneration(f: ReturnType<typeof fixture>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    const recordId = f.queue.getQueueBackupRecordId(owner);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
      const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
      const request = store.get(recordId);
      request.onsuccess = () => {
        const record = request.result as { id: string; localMutationJournal?: { journalRetirementGeneration?: number } };
        if (!record?.localMutationJournal) { tx.abort(); return; }
        store.put({ ...record, localMutationJournal: { ...record.localMutationJournal,
          journalRetirementGeneration: (record.localMutationJournal.journalRetirementGeneration ?? 0) + 1 } });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('retirement bump aborted'));
    });
  } finally { db.close(); }
}
async function commitUnmarkedSnapshot(project: Project) {
  const savedAt = '2026-12-08T00:00:00.000Z';
  const candidateId = crypto.randomUUID();
  const authority = inspect();
  const reserved = await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt,
    payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [project] }) });
  const committed = await authority.commit({ ownerUserId: owner, candidateId });
  if (committed.status !== 'committed') throw new Error('unmarked snapshot commit failed');
  return { candidateId, ordinal: reserved.ordinal };
}
function taskMutationScenario(f: ReturnType<typeof fixture>, input: {
  taskId?: string; content?: string; updatedAt?: string; timestamp?: number; candidateId?: string;
} = {}) {
  const taskId = input.taskId ?? crypto.randomUUID();
  const beforeTask = createTask({ id: taskId, title: 'task title', content: 'before content',
    updatedAt: '2026-12-07T00:00:00.000Z' });
  const afterTask = { ...beforeTask, content: input.content ?? 'after content',
    updatedAt: input.updatedAt ?? '2026-12-07T01:00:00.000Z' };
  const timestamp = input.timestamp ?? 1;
  const action: QueuedAction = { id: crypto.randomUUID(), operationId: crypto.randomUUID(),
    entityType: 'task', entityId: taskId, type: 'update',
    payload: { task: afterTask, projectId: f.project.id, sourceUserId: owner, writeIntent: 'task_full_upsert' },
    timestamp, localCommittedAt: timestamp, retryCount: 0, syncState: 'pending_sync' };
  const intent: QueueBackupLocalMutationIntentInput = {
    ...f.intent, operationIds: [action.operationId], actionIds: [action.id], actions: [action],
    touchedEntities: [{ entityType: 'task', entityId: taskId, before: beforeTask, after: afterTask,
      structuralReceiptBindings: [] }], baseline: `task-baseline-${timestamp}`,
    timestamp, expectedSnapshot: { candidateId: input.candidateId ?? crypto.randomUUID() },
  };
  return { action, intent, project: { ...f.project, tasks: [afterTask] } };
}

function queueBridge(f: ReturnType<typeof fixture>) {
  // Only Angular/runtime display dependencies are synthetic. The public service method,
  // action factory, QueueBackup transactions and snapshot authority are the real code.
  const pendingView: QueuedAction[] = [];
  const runtime = {
    pendingActions: () => pendingView,
    applyPersistedCurrentOwnerQueue: vi.fn(),
    publishCommittedLocalMutation: (ActionQueueService.prototype as unknown as Record<string, unknown>)['publishCommittedLocalMutation'],
    reloadFromStorageForCurrentOwner: vi.fn(async () => undefined),
    runOwnerMutationAsync: async (_owner: string, operation: () => Promise<unknown>) => operation(),
    warnIfQueueFrozen: vi.fn(), storage: { queueFrozen: () => false },
    authService: { captureAuthIdentityFence: () => `${incarnation}:${owner}` },
    ownerStorageLoad: { captureLoadedFence: () => f.guard.isCurrent },
    enqueueMutations: { createQueuedAction: ActionQueueEnqueueMutationService.prototype.createQueuedAction },
    retrySupersession: new ActionQueueRetrySupersessionController({
      getCurrentOwnerUserId: () => owner, getQueueGeneration: () => 1, getSessionGeneration: () => 1,
      captureAuthFence: () => `${incarnation}:${owner}`, isQueueContextCurrent: () => f.guard.isCurrent(),
      isSessionContextCurrent: () => f.guard.isCurrent(), isOwnerStorageLoaded: () => true,
      acquireWriterLease: async () => { throw new Error('local edits must not request the network writer lease'); },
      restoreQueueSnapshot: async () => { throw new Error('not used for non-runnable intent preparation'); },
      persistQueueMutationStrictlyForOwner: async () => { throw new Error('no runnable writes before snapshot commit'); },
      inspectRetryTargets: async () => ({ status: 'ready', retryItems: [] }), reserveRetrySupersession: async () => true,
      settleRetrySupersessions: async () => { throw new Error('source retry must not settle before processing'); },
      applyPersistedCurrentOwnerQueue: vi.fn(), warn: vi.fn(),
    }),
    queueBackup: f.queue, logger: { warn: vi.fn() },
  } as unknown as ActionQueueService;
  return (scope: string, actions: Parameters<ActionQueueService['commitLocalMutationDurablyForOwner']>[1],
    input: Parameters<ActionQueueService['commitLocalMutationDurablyForOwner']>[2]) =>
    ActionQueueService.prototype.commitLocalMutationDurablyForOwner.call(runtime, scope, actions, input);
}

describe('real snapshot/queue local mutation crash cuts', () => {
  it('reserves -> prepares non-runnable intent -> commits actual snapshot -> seals exact original action IDs', async () => {
    const f = fixture(); const sequence: string[] = [];
    const runtime: LocalMutationCommitRuntime = {
      ...f.runtime,
      reserve: async (...args) => { sequence.push('reserve'); return f.runtime.reserve(...args); },
      prepare: async (...args) => { sequence.push('prepare'); const result = await f.runtime.prepare(...args); expect(await f.queue.restoreQueue(owner)).toEqual([]); expect((await inspect().exportOwner(owner)).current).toBeNull(); return result; },
      commit: async prepared => { sequence.push('commit'); expect(await f.queue.restoreQueue(owner)).toEqual([]); return f.runtime.commit(prepared); },
      activate: async (...args) => { sequence.push('seal'); expect((await inspect().exportOwner(owner)).current).not.toBeNull(); return f.runtime.activate(...args); },
    };
    const result = await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard, runtime });
    expect(result.status).toBe('committed'); expect(sequence).toEqual(['reserve', 'prepare', 'commit', 'seal']);
    expect(await f.queue.restoreQueue(owner)).toEqual(f.intent.actions);
    expect((await f.snapshot.loadStartupOfflineSnapshot({ ownerUserId: owner })).projects).toEqual([f.project]);
  });
  it('snapshot write failure leaves prepared evidence but no executable action or false current snapshot', async () => {
    const f = fixture(); const activate = vi.fn(f.runtime.activate);
    const result = await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, activate, commit: async () => { throw new Error('simulated snapshot abort'); } } });
    expect(result).toMatchObject({ status: 'failed', stage: 'prepared' }); expect(activate).not.toHaveBeenCalled();
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
    const evidence = await inspect().exportOwner(owner); expect(evidence.current).toBeNull(); expect(evidence.candidates).toHaveLength(1);
    expect(await f.queue.prepareLocalMutationJournal(owner, f.intent)).toMatchObject({ status: 'already-prepared' });
  });
  it('committed but unsealed crash recovers only the exact marker after a new service instance', async () => {
    const f = fixture();
    const result = await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash before seal'); } } });
    expect(result).toMatchObject({ status: 'failed', stage: 'snapshot-committed' }); expect(await f.queue.restoreQueue(owner)).toEqual([]);
    const evidence = await inspect().exportOwner(owner); const payload = JSON.parse(evidence.snapshot!.payload);
    const reloaded = fixture(); const marker = payload.localMutationIntent;
    const proof = await reloaded.snapshot.recoverLocalMutationSnapshotProof({ ownerUserId: owner, candidateId: f.intent.expectedSnapshot.candidateId, intentIdentity: marker.intentIdentity, payloadBinding: marker.payloadBinding });
    expect(await reloaded.queue.activateLocalMutationJournal(owner, marker, proof.binding, proof.token, f.guard)).toMatchObject({ status: 'activated' });
    expect(await reloaded.queue.restoreQueue(owner)).toEqual(f.intent.actions);
    expect(await reloaded.queue.activateLocalMutationJournal(owner, marker, proof.binding, proof.token, f.guard)).toMatchObject({ status: 'already-activated' });
    expect(await reloaded.queue.restoreQueue(owner)).toHaveLength(1);
  });
  it('sealed but UI-unpublished crash retains the exact executable queue and snapshot through reload', async () => {
    const f = fixture(); expect((await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard, runtime: f.runtime })).status).toBe('committed');
    const reloaded = fixture(); expect(await reloaded.queue.restoreQueue(owner)).toEqual(f.intent.actions);
    expect((await reloaded.snapshot.loadStartupOfflineSnapshot({ ownerUserId: owner })).projects).toEqual([f.project]);
  });
  it('Auth A-B-A after the snapshot commit blocks seal and retains both original evidence sources', async () => {
    const f = fixture(); const old = owner;
    const result = await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, commit: async prepared => { const proof = await f.runtime.commit(prepared); owner = crypto.randomUUID(); incarnation += 1; owner = old; incarnation += 1; return proof; } } });
    expect(result).toMatchObject({ status: 'blocked', stage: 'snapshot-committed' }); expect(await f.queue.restoreQueue(owner)).toEqual([]);
    expect((await inspect().exportOwner(owner)).current).not.toBeNull();
    expect(await f.queue.prepareLocalMutationJournal(owner, f.intent)).toMatchObject({ status: 'already-prepared' });
  });
  it('owner retirement immediately after reserve never prepares a runnable queue', async () => {
    const f = fixture(); const prepare = vi.fn(f.runtime.prepare);
    const result = await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, prepare, reserve: async (...args) => { const reserved = await f.runtime.reserve(...args); incarnation += 1; return reserved; } } });
    expect(result).toMatchObject({ status: 'blocked', stage: 'reserved' }); expect(prepare).not.toHaveBeenCalled();
    expect(await f.queue.restoreQueue(owner)).toBeNull(); expect((await inspect().exportOwner(owner)).candidates).toHaveLength(1);
  });
  it('actual recorder/API seals the exact changed task before publishing ProjectState or undo', async () => {
    const f = fixture(); const h = createTaskRecordTrackingSpecHarness();
    try {
      const task = createTask({ id: crypto.randomUUID(), title: 'before', content: 'original body', updatedAt: '2026-12-07T01:00:00Z' });
      const initial = { ...f.project, tasks: [task] }; let current = initial;
      h.mockAuthService.currentUserId.mockReturnValue(owner);
      h.mockAuthService.captureAuthIdentityFence.mockImplementation(() => `${incarnation}:${owner}`);
      h.mockProjectState.activeProject.mockImplementation(() => current);
      h.mockProjectState.getProjectWithCurrentData.mockImplementation(() => current);
      h.mockProjectState.getProjectsWithCurrentData.mockImplementation(() => [current]);
      h.mockProjectState.updateProjects.mockImplementation((update: (projects: Project[]) => Project[]) => { current = update([current])[0]; });
      h.mockSyncCoordinator.reserveLocalMutationSnapshot.mockImplementation(f.runtime.reserve);
      h.mockSyncCoordinator.commitLocalMutationSnapshot.mockImplementation(f.runtime.commit);
      h.mockActionQueue.commitLocalMutationDurablyForOwner.mockImplementation(queueBridge(f));
      const activate = vi.spyOn(f.queue, 'activateLocalMutationJournal');
      h.mockActionQueue.reloadFromStorageForCurrentOwner.mockImplementation(async () => {
        expect(activate).toHaveBeenCalledOnce(); expect(current.tasks[0].title).toBe('after');
        expect(await f.queue.restoreQueue(owner)).toHaveLength(1);
      });
      await expect(h.service.recordAndUpdateDurably(project => ({ ...project,
        tasks: project.tasks.map(value => ({ ...value, title: 'after', updatedAt: '2026-12-07T02:00:00Z' })) }))).resolves.toBe(true);
      expect(h.mockActionQueue.enqueueDurably).not.toHaveBeenCalled();
      expect(h.mockActionQueue.enqueueManyDurably).not.toHaveBeenCalled();
      expect(h.mockUndoService.recordAction).toHaveBeenCalledOnce();
      expect(h.mockActionQueue.notifyCommittedLocalMutation).toHaveBeenCalledOnce();
      expect(h.mockActionQueue.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
      const durable = await f.queue.restoreQueue(owner); expect(durable![0].entityId).toBe(task.id);
      expect((await f.snapshot.loadStartupOfflineSnapshot({ ownerUserId: owner })).projects[0].tasks[0]).toMatchObject({ id: task.id, title: 'after', content: 'original body' });
    } finally { h.destroy(); h.restoreConsole(); }
  });
  it('actual recorder/API snapshot failure leaves original UI/undo untouched and only inspectable prepared intent', async () => {
    const f = fixture(); const h = createTaskRecordTrackingSpecHarness();
    try {
      const task = createTask({ id: crypto.randomUUID(), title: 'before', content: 'original body' });
      const initial = { ...f.project, tasks: [task] };
      h.mockAuthService.currentUserId.mockReturnValue(owner);
      h.mockAuthService.captureAuthIdentityFence.mockImplementation(() => `${incarnation}:${owner}`);
      h.mockProjectState.activeProject.mockReturnValue(initial);
      h.mockProjectState.getProjectWithCurrentData.mockReturnValue(initial);
      h.mockProjectState.getProjectsWithCurrentData.mockReturnValue([initial]);
      h.mockSyncCoordinator.reserveLocalMutationSnapshot.mockImplementation(f.runtime.reserve);
      h.mockSyncCoordinator.commitLocalMutationSnapshot.mockRejectedValueOnce(new Error('snapshot storage failure'));
      h.mockActionQueue.commitLocalMutationDurablyForOwner.mockImplementation(queueBridge(f));
      await expect(h.service.recordAndUpdateDurably(project => ({ ...project,
        tasks: project.tasks.map(value => ({ ...value, title: 'after' })) }))).resolves.toBe(false);
      expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled(); expect(h.mockUndoService.recordAction).not.toHaveBeenCalled();
      expect(await f.queue.restoreQueue(owner)).toEqual([]); expect((await inspect().exportOwner(owner)).current).toBeNull();
      const journal = await f.queue.readCompleteLocalMutationJournal(owner);
      expect(journal?.entries[0]).toMatchObject({ phase: 'prepared', intent: { touchedEntities: [{ entityId: task.id, before: { title: 'before' }, after: { title: 'after' } }] } });
    } finally { h.destroy(); h.restoreConsole(); }
  });

  it('startup preflight recovers a committed/unsealed intent exactly once without generating new action IDs', async () => {
    const f = fixture();
    await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash before queue seal'); } } });
    const restarted = fixture();
    await expect(restarted.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent })).resolves.toEqual({ status: 'CLEAR', recovered: true });
    expect(await restarted.queue.restoreQueue(owner)).toEqual(f.intent.actions);
    await expect(restarted.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent })).resolves.toEqual({ status: 'CLEAR', recovered: false });
    expect(await restarted.queue.restoreQueue(owner)).toHaveLength(1);
  });
  it('startup recovery cannot release a merely reserved snapshot or a superseded prepared intent', async () => {
    const f = fixture();
    await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, commit: async () => { throw new Error('crash before snapshot commit'); } } });
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent })).resolves.toEqual({ status: 'CLEAR', recovered: false });
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
    // A different committed mutation supersedes this reserved lineage; history is kept, not replayed.
    const newer = fixture();
    expect((await commitLocalMutation({ projects: [newer.project], intent: newer.intent, guard: newer.guard, runtime: newer.runtime })).status).toBe('committed');
    await expect(newer.recovery.recover({ ownerUserId: owner, isCurrent: newer.guard.isCurrent })).resolves.toEqual({ status: 'CLEAR', recovered: false });
    expect(await newer.queue.restoreQueue(owner)).toEqual(newer.intent.actions);
    expect((await newer.queue.readCompleteLocalMutationJournal(owner))?.entries).toHaveLength(2);
  });
  it('retains a prepared rebase without activating it when a concurrent snapshot changes its base', async () => {
    const f = fixture();
    const expectedCurrent = await commitUnmarkedSnapshot(f.project);
    const concurrent = await commitUnmarkedSnapshot({ ...f.project, description: 'separate edit' });
    const result = await commitLocalMutation({
      projects: [f.project], intent: f.intent, guard: f.guard, runtime: f.runtime, expectedCurrent,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'prepared', error: { code: 'restore-stale' } });
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
    expect((await f.queue.readCompleteLocalMutationJournal(owner))?.entries).toMatchObject([
      { phase: 'prepared', intent: { expectedSnapshot: { candidateId: f.intent.expectedSnapshot.candidateId } } },
    ]);
    const evidence = await inspect().exportOwner(owner);
    expect(evidence.current).toMatchObject(concurrent);
    expect(evidence.candidates).toHaveLength(3);
    expect(evidence.receipts).toHaveLength(2);
  });

  it('holds a committed prepared intent when its current pointer is missing', async () => {
    const f = fixture();
    const result = await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash before queue seal'); } } });
    expect(result).toMatchObject({ status: 'failed', stage: 'snapshot-committed' });
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('nanoflow-offline-snapshots', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('snapshots', 'readwrite');
        tx.objectStore('snapshots').delete('__snapshot-authority:current:' + owner);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('current pointer removal aborted'));
      });
    } finally { db.close(); }
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent }))
      .resolves.toEqual({ status: 'HOLD', reason: 'LOCAL_MUTATION_EVIDENCE_UNREADABLE' });
    expect((await f.queue.readCompleteLocalMutationJournal(owner))?.entries).toMatchObject([{ phase: 'prepared' }]);
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
  });

  it('retains a superseded committed-but-prepared intent and reports an explainable reload state', async () => {
    const f = fixture();
    await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash before queue seal'); } } });
    const newer = await commitUnmarkedSnapshot({ ...f.project, name: 'newer authoritative projection' });
    const prepared = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries[0];
    const before = await inspect().exportOwner(owner);
    const report = await f.queue.inspectLocalMutationJournalForReload(owner);
    expect(report).toMatchObject({
      status: 'pending', reason: 'HISTORICAL_COMMITTED_INTENT_RETAINED',
      entries: [expect.objectContaining({ intentIdentity: prepared.intentIdentity,
        candidateId: prepared.intent.expectedSnapshot.candidateId, disposition: 'historical-committed-retained',
        currentCandidateId: newer.candidateId, currentOrdinal: newer.ordinal })],
    });
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent }))
      .resolves.toEqual({ status: 'HOLD', reason: 'LOCAL_MUTATION_HISTORICAL_COMMITTED_RETAINED' });
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
    expect((await f.queue.readCompleteLocalMutationJournal(owner))?.entries[0]).toEqual(prepared);
    const after = await inspect().exportOwner(owner);
    expect(after.current).toEqual(before.current);
    expect(after.snapshot).toEqual(before.snapshot);
  });
  it('atomically closes a historical prepared intent only when its exact actions are already durable', async () => {
    const f = fixture();
    await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash before queue seal'); } } });
    await commitUnmarkedSnapshot({ ...f.project, name: 'newer authoritative projection' });
    const prepared = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries[0];
    expect((await f.queue.updateQueueStrictly(owner, queue => [...queue, ...f.intent.actions])).status).toBe('committed');
    const before = await inspect().exportOwner(owner);
    await expect(f.queue.inspectLocalMutationJournalForReload(owner)).resolves.toMatchObject({
      status: 'clear', reason: 'HISTORICAL_COMMITTED_INTENT_COVERED',
      entries: [expect.objectContaining({ coverage: 'exact-durable-actions' })],
    });
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent }))
      .resolves.toEqual({ status: 'CLEAR', recovered: false });
    expect(await f.queue.restoreQueue(owner)).toEqual(f.intent.actions);
    const retained = (await f.queue.readCompleteLocalMutationJournal(owner))?.entries[0];
    expect(retained?.phase).toBe('blocked');
    expect(retained?.blockedReason).toContain('historical-committed-intent-covered-by-exact-durable-actions:actions=');
    expect(retained?.blockedReason).toContain(f.intent.actions[0].id);
    expect(retained?.intent).toEqual(prepared.intent);
    expect(retained?.proof).toEqual(prepared.proof);
    const after = await inspect().exportOwner(owner);
    expect(after.current).toEqual(before.current);
    expect(after.snapshot).toEqual(before.snapshot);
  });
  it('atomically closes a historical task intent only when a later durable full-upsert carries the exact covered fields', async () => {
    const f = fixture();
    const original = taskMutationScenario(f);
    await commitLocalMutation({ projects: [original.project], intent: original.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash before queue seal'); } } });
    await commitUnmarkedSnapshot(original.project);
    const prepared = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries[0];
    const laterTask = { ...original.project.tasks[0], content: 'after content',
      updatedAt: '2026-12-07T02:00:00.000Z' };
    const laterAction: QueuedAction = { ...original.action, id: crypto.randomUUID(), operationId: crypto.randomUUID(),
      payload: { task: laterTask, projectId: f.project.id, sourceUserId: owner, writeIntent: 'task_full_upsert' },
      timestamp: 2, localCommittedAt: 2 };
    expect((await f.queue.updateQueueStrictly(owner, queue => [...queue, laterAction])).status).toBe('committed');
    const before = await inspect().exportOwner(owner);
    await expect(f.queue.inspectLocalMutationJournalForReload(owner)).resolves.toMatchObject({
      status: 'clear', reason: 'HISTORICAL_COMMITTED_INTENT_COVERED',
      entries: [expect.objectContaining({ coverage: 'later-durable-successor', successorActionIds: [laterAction.id] })],
    });
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent }))
      .resolves.toEqual({ status: 'CLEAR', recovered: false });
    expect(await f.queue.restoreQueue(owner)).toEqual([laterAction]);
    const retained = (await f.queue.readCompleteLocalMutationJournal(owner))?.entries[0];
    expect(retained?.phase).toBe('blocked');
    expect(retained?.blockedReason).toContain('historical-committed-intent-covered-by-later-durable-successor:');
    expect(retained?.blockedReason).toContain(laterAction.id);
    expect(retained?.intent).toEqual(prepared.intent);
    const after = await inspect().exportOwner(owner);
    expect(after.current).toEqual(before.current);
    expect(after.snapshot).toEqual(before.snapshot);
  });
  it('never treats a later task attachment update as coverage for a content change', async () => {
    const f = fixture();
    const original = taskMutationScenario(f, { content: 'protected content', timestamp: 1 });
    await commitLocalMutation({ projects: [original.project], intent: original.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash before queue seal'); } } });
    await commitUnmarkedSnapshot(original.project);
    const attachmentTask = { ...original.project.tasks[0], attachments: [],
      updatedAt: '2026-12-07T02:00:00.000Z' };
    const attachmentAction: QueuedAction = { ...original.action, id: crypto.randomUUID(),
      operationId: crypto.randomUUID(), payload: { task: attachmentTask, projectId: f.project.id,
        sourceUserId: owner, writeIntent: 'task_attachment_update' }, timestamp: 2, localCommittedAt: 2 };
    expect((await f.queue.updateQueueStrictly(owner, queue => [...queue, attachmentAction])).status).toBe('committed');
    await expect(f.queue.inspectLocalMutationJournalForReload(owner)).resolves.toMatchObject({
      status: 'pending', reason: 'HISTORICAL_COMMITTED_INTENT_RETAINED',
      entries: [expect.objectContaining({ disposition: 'historical-committed-retained' })],
    });
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent }))
      .resolves.toEqual({ status: 'HOLD', reason: 'LOCAL_MUTATION_HISTORICAL_COMMITTED_RETAINED' });
    expect(await f.queue.restoreQueue(owner)).toEqual([attachmentAction]);
    expect((await f.queue.readCompleteLocalMutationJournal(owner))?.entries.find(entry => entry.phase === 'prepared'))
      .toBeDefined();
  });
  it.each(['verified', 'wrong-origin', 'position-drift', 'queue-only'] as const)(
    'settles historical position evidence only after the linked recovery is durable (%s)', async mode => {
      const f = fixture();
      const seed = taskMutationScenario(f);
      const previous = { ...seed.project.tasks[0], x: 10, y: 20 };
      const moved = { ...previous, x: 42, y: 60, updatedAt: '2026-12-07T02:00:00.000Z' };
      const move = { ...seed.action, payload: { task: moved, projectId: f.project.id,
        sourceUserId: owner, writeIntent: 'task_structure_update' as const } };
      const historical = { ...seed.intent, actions: [move], touchedEntities: [
        { entityType: 'task', entityId: move.entityId, before: previous, after: moved, structuralReceiptBindings: [] },
      ] };
      await commitLocalMutation({ projects: [{ ...f.project, tasks: [moved] }], intent: historical, guard: f.guard,
        runtime: { ...f.runtime, activate: async () => { throw new Error('crash before queue seal'); } } });
      const original = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries[0];
      const previousRevision = { ...previous, content: 'Later text', updatedAt: '2026-12-07T03:00:00.000Z' };
      const currentProject = { ...f.project, tasks: [previousRevision] };
      const baseline = await commitUnmarkedSnapshot(currentProject);
      const patch = planHistoricalTaskPositionPatch(original, currentProject, owner);
      expect(patch).toEqual({ currentTask: previousRevision, x: moved.x, y: moved.y });
      expect(planHistoricalTaskPositionPatch(original, { ...currentProject, tasks: [
        { ...previousRevision, x: 100 },
      ] }, owner)).toBeNull();
      expect(planHistoricalTaskPositionPatch(original, { ...currentProject, tasks: [
        { ...previousRevision, stage: 999 },
      ] }, owner)).toBeNull();
      expect(planHistoricalTaskPositionPatch(original, currentProject, 'other-owner')).toBeNull();
      const recoveryTime = '2026-12-07T04:00:00.000Z';
      const rebuilt = buildHistoricalTaskPositionRecovery(original, currentProject, owner, Date.parse(recoveryTime))!;
      const [planned] = rebuilt.intent.actions;
      expect(planned.id).not.toBe(move.id);
      expect(planned.operationId).not.toBe(move.operationId);
      expect(planned.payload).toMatchObject({
        recoveryBaseUpdatedAt: previousRevision.updatedAt,
        task: { updatedAt: previousRevision.updatedAt, content: previousRevision.content },
      });
      expect(rebuilt.project.tasks[0]).toMatchObject({ updatedAt: recoveryTime, content: previousRevision.content });
      const recoveredTask = { ...rebuilt.project.tasks[0], ...(mode === 'position-drift' ? { x: 67 } : {}) };
      const recoveredAction = { ...planned, payload: { ...planned.payload, task: {
        ...recoveredTask, updatedAt: previousRevision.updatedAt,
      } } };
      if (mode === 'queue-only') {
        expect((await f.queue.updateQueueStrictly(owner, () => [recoveredAction])).status).toBe('committed');
      } else {
        const rebased = { ...rebuilt.intent, actions: [recoveredAction],
          baseline: mode === 'wrong-origin' ? 'unrelated baseline' : rebuilt.intent.baseline,
          touchedEntities: [{ ...rebuilt.intent.touchedEntities[0], after: recoveredTask }],
        };
        expect((await commitLocalMutation({ projects: [{ ...f.project, tasks: [recoveredTask] }],
          intent: rebased, guard: f.guard, runtime: f.runtime, expectedCurrent: baseline })).status).toBe('committed');
      }
      const recovery = await f.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent });
      const retained = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries.find(entry =>
        entry.intentIdentity === original.intentIdentity);
      expect(retained?.intent).toEqual(original.intent);
      expect(retained?.phase).toBe(mode === 'verified' ? 'blocked' : 'prepared');
      expect(recovery.status).toBe(mode === 'verified' ? 'CLEAR' : 'HOLD');
      expect(await f.queue.restoreQueue(owner)).toEqual([recoveredAction]);
    },
  );

  it('reapplies a selected historical drag only under an active writer with a cleared retry scope', async () => {
    const f = fixture();
    const seed = taskMutationScenario(f);
    const baseTask = { ...seed.project.tasks[0], x: 10, y: 20 };
    const originalTask = { ...baseTask, x: 40, y: 60 };
    const originalAction = { ...seed.action, payload: {
      task: originalTask, projectId: f.project.id, sourceUserId: owner, writeIntent: 'task_structure_update' as const,
    } };
    const historical = { ...seed.intent, actions: [originalAction], touchedEntities: [
      { entityType: 'task', entityId: originalTask.id, before: baseTask, after: originalTask, structuralReceiptBindings: [] },
    ] };
    await commitLocalMutation({ projects: [{ ...f.project, tasks: [originalTask] }],
      intent: historical, guard: f.guard, runtime: { ...f.runtime, activate: async () => { throw new Error('interrupted'); } } });
    const original = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries[0];
    const currentTask = { ...baseTask, content: 'Keep this latest text', updatedAt: '2026-12-07T03:00:00.000Z' };
    await commitUnmarkedSnapshot({ ...f.project, tasks: [currentTask] });
    const input = { ownerUserId: owner, intentIdentity: original.intentIdentity, isCurrent: f.guard.isCurrent,
      snapshots: f.runtime, verifyRetryScopeClear: vi.fn(async () => true) };

    await expect(f.recovery.listHistoricalPositionRecoveryChoices(owner)).resolves.toEqual([{
      intentIdentity: original.intentIdentity, projectName: f.project.name, taskTitle: currentTask.title,
    }]);
    await expect(f.recovery.listHistoricalPositionRecoveryChoices('different-owner')).resolves.toEqual([]);
    await expect(f.recovery.recoverHistoricalTaskPosition({ ...input, isCurrent: () => false }))
      .resolves.toMatchObject({ status: 'held' });
    await expect(f.recovery.recoverHistoricalTaskPosition({ ...input, verifyRetryScopeClear: async () => false }))
      .resolves.toMatchObject({ status: 'held', reason: 'related-operations-unconfirmed' });
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
    await expect(f.recovery.recoverHistoricalTaskPosition(input)).resolves.toEqual({ status: 'committed', queueReady: true });
    await expect(f.recovery.listHistoricalPositionRecoveryChoices(owner)).resolves.toEqual([]);

    const [action] = (await f.queue.restoreQueue(owner))!;
    expect(action.operationId).not.toBe(originalAction.operationId);
    expect(action.payload).toMatchObject({
      recoveryBaseUpdatedAt: currentTask.updatedAt,
      task: { x: 40, y: 60, content: currentTask.content },
    });
    const authority = inspect();
    const current = (await authority.readCommittedCurrent(owner))!;
    expect(JSON.parse(current.payload).projects[0].tasks[0]).toMatchObject({ x: 40, y: 60, content: currentTask.content });
    const retained = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries.find(entry =>
      entry.intentIdentity === original.intentIdentity);
    expect(retained?.intent).toEqual(original.intent);
    expect(retained?.phase).toBe('blocked');
    const beforeRetry = await authority.exportOwner(owner);
    await expect(f.recovery.recoverHistoricalTaskPosition(input)).resolves.toMatchObject({ status: 'held' });
    expect(await authority.exportOwner(owner)).toEqual(beforeRetry);
    expect(await f.queue.restoreQueue(owner)).toEqual([action]);
  });

  it('validates an activated full-upsert successor that carries the identical historical content even when the queue is empty', async () => {
    const f = fixture();
    const original = taskMutationScenario(f, { content: 'same durable content',
      updatedAt: '2026-12-07T01:00:00.000Z', timestamp: 1 });
    await commitLocalMutation({ projects: [original.project], intent: original.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash before queue seal'); } } });
    const successor = taskMutationScenario(f, { taskId: original.action.entityId,
      content: 'same durable content', updatedAt: '2026-12-07T01:00:00.000Z', timestamp: 2 });
    const second = fixture();
    expect((await commitLocalMutation({ projects: [successor.project], intent: successor.intent,
      guard: second.guard, runtime: second.runtime })).status).toBe('committed');
    expect((await f.queue.updateQueueStrictly(owner, () => [])).status).toBe('committed');
    await commitUnmarkedSnapshot(successor.project);
    const prepared = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries.find(entry =>
      entry.phase === 'prepared');
    expect(prepared?.phase).toBe('prepared');
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
    const before = await inspect().exportOwner(owner);
    await expect(f.queue.inspectLocalMutationJournalForReload(owner)).resolves.toMatchObject({
      status: 'clear', reason: 'HISTORICAL_COMMITTED_INTENT_COVERED',
      entries: [expect.objectContaining({ coverage: 'later-durable-successor',
        successorIntentIdentities: [expect.any(String)] })],
    });
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent }))
      .resolves.toEqual({ status: 'CLEAR', recovered: false });
    const entries = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries;
    const successorEntry = entries.find(entry => entry.phase === 'activated');
    const blockedEntry = entries.find(entry => entry.phase === 'blocked');
    expect(blockedEntry?.phase).toBe('blocked');
    expect(blockedEntry?.blockedReason).toContain('historical-committed-intent-covered-by-later-durable-successor:');
    expect(blockedEntry?.blockedReason).toContain(successor.action.id);
    expect(blockedEntry?.blockedReason).toContain(successorEntry?.intentIdentity);
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
    const after = await inspect().exportOwner(owner);
    expect(after.current).toEqual(before.current);
    expect(after.snapshot).toEqual(before.snapshot);
  });
  it('reconciles older prepared history even when the current marker belongs to an already activated successor', async () => {
    const f = fixture();
    const original = taskMutationScenario(f, { content: 'same durable content',
      updatedAt: '2026-12-07T01:00:00.000Z', timestamp: 1 });
    await commitLocalMutation({ projects: [original.project], intent: original.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash before queue seal'); } } });
    const successor = taskMutationScenario(f, { taskId: original.action.entityId,
      content: 'same durable content', updatedAt: '2026-12-07T01:00:00.000Z', timestamp: 2 });
    const second = fixture();
    expect((await commitLocalMutation({ projects: [successor.project], intent: successor.intent,
      guard: second.guard, runtime: second.runtime })).status).toBe('committed');
    expect((await f.queue.updateQueueStrictly(owner, () => [])).status).toBe('committed');
    const before = await inspect().readCommittedCurrent(owner);
    expect(before?.candidateId).toBe(successor.intent.expectedSnapshot.candidateId);
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: f.guard.isCurrent }))
      .resolves.toEqual({ status: 'CLEAR', recovered: false });
    expect(await inspect().readCommittedCurrent(owner)).toEqual(before);
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
    const entries = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries;
    const blocked = entries.find(entry => entry.phase === 'blocked');
    const activated = entries.find(entry => entry.phase === 'activated');
    expect(blocked?.blockedReason).toContain(successor.action.id);
    expect(blocked?.blockedReason).toContain(activated?.intentIdentity);
    expect(await f.queue.inspectLocalMutationJournalForReload(owner)).toMatchObject({
      status: 'clear', reason: 'NO_PREPARED_INTENT',
    });
  });
  it('leaves prepared evidence unchanged when auth A-B-A retires the fence after settlement preflight', async () => {
    const { f, before } = await prepareCoveredHistoricalProject();
    let fence = 0;
    const guard = { isCurrent: () => fence === 0 };
    const queueWithInternals = f.queue as unknown as {
      inspectLocalMutationJournalForReloadInternal(ownerUserId: string): Promise<unknown>;
    };
    const original = queueWithInternals.inspectLocalMutationJournalForReloadInternal.bind(f.queue);
    vi.spyOn(queueWithInternals, 'inspectLocalMutationJournalForReloadInternal').mockImplementation(async ownerUserId => {
      const result = await original(ownerUserId);
      fence = 1; fence = 2; // A -> B -> A incarnation replacement advances the captured fence.
      return result;
    });
    await expect(f.queue.settleCoveredHistoricalLocalMutationJournalEntries(owner, guard))
      .resolves.toEqual({ status: 'conflict', reason: 'auth-incarnation-retired' });
    const retained = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries
      .find(entry => entry.intentIdentity === before.intentIdentity);
    expect(retained?.phase).toBe('prepared');
    expect(retained?.blockedReason).toBeNull();
    expect(retained?.intent).toEqual(before.intent);
  });
  it('leaves prepared evidence unchanged when retirement generation advances after settlement preflight', async () => {
    const { f, before } = await prepareCoveredHistoricalProject();
    const queueWithInternals = f.queue as unknown as {
      inspectLocalMutationJournalForReloadInternal(ownerUserId: string): Promise<unknown>;
    };
    const original = queueWithInternals.inspectLocalMutationJournalForReloadInternal.bind(f.queue);
    vi.spyOn(queueWithInternals, 'inspectLocalMutationJournalForReloadInternal').mockImplementation(async ownerUserId => {
      const result = await original(ownerUserId);
      await bumpJournalRetirementGeneration(f);
      return result;
    });
    await expect(f.queue.settleCoveredHistoricalLocalMutationJournalEntries(owner))
      .resolves.toEqual({ status: 'conflict', reason: 'journal-entry-retired' });
    const retained = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries
      .find(entry => entry.intentIdentity === before.intentIdentity);
    expect(retained?.phase).toBe('prepared');
    expect(retained?.blockedReason).toBeNull();
    expect(retained?.intent).toEqual(before.intent);
  });
  it('returns unreadable when readonly journal requests succeed but their transaction aborts', async () => {
    const f = fixture();
    await f.queue.prepareLocalMutationJournal(owner, f.intent);
    const originalGet = IDBObjectStore.prototype.get;
    let abortInjected = false;
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
      const request = originalGet.call(this, key);
      if (!abortInjected && this.transaction.mode === 'readonly') {
        abortInjected = true;
        request.addEventListener('success', () => {
          queueMicrotask(() => {
            try { this.transaction.abort(); } catch { /* transaction already settled */ }
          });
        }, { once: true });
      }
      return request;
    });
    await expect(f.queue.inspectLocalMutationJournalForReload(owner)).resolves.toMatchObject({
      status: 'unreadable', reason: 'LOCAL_MUTATION_JOURNAL_UNREADABLE',
    });
    expect(abortInjected).toBe(true);
  });
  it('holds no-marker recovery when auth A-B-A occurs while readCommittedCurrent is pending', async () => {
    const { f, before } = await prepareCoveredHistoricalProject();
    let fenceTransitions = 0;
    const originalRead = SnapshotDurableAuthority.prototype.readCommittedCurrent;
    vi.spyOn(SnapshotDurableAuthority.prototype, 'readCommittedCurrent').mockImplementation(
      async function (this: SnapshotDurableAuthority, ownerUserId: string) {
        const result = await originalRead.call(this, ownerUserId);
        if (fenceTransitions === 0) {
          fenceTransitions = 2;
          incarnation += 1;
          incarnation += 1; // A -> B -> A with a new auth incarnation fence.
        }
        return result;
      },
    );
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: () => true }))
      .resolves.toEqual({ status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' });
    expect(fenceTransitions).toBe(2);
    expect(await f.queue.restoreQueue(owner)).toEqual(f.intent.actions);
    const retained = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries
      .find(entry => entry.intentIdentity === before.intentIdentity);
    expect(retained?.phase).toBe('prepared');
    expect(retained?.blockedReason).toBeNull();
    expect(retained?.intent).toEqual(before.intent);
  });
  it('aborts settlement and leaves prepared evidence when auth advances during the final header put', async () => {
    const { f, before } = await prepareCoveredHistoricalProject();
    const recordId = f.queue.getQueueBackupRecordId(owner);
    let headerPutObserved = false;
    const originalPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(
      function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
        const request = originalPut.call(this, value, key);
        if (value && typeof value === 'object' && (value as { id?: unknown }).id === recordId) {
          headerPutObserved = true;
        }
        return request;
      },
    );
    const guard = { isCurrent: () => !headerPutObserved };
    await expect(f.queue.settleCoveredHistoricalLocalMutationJournalEntries(owner, guard))
      .resolves.toEqual({ status: 'conflict', reason: 'auth-incarnation-retired' });
    expect(headerPutObserved).toBe(true);
    expect(await f.queue.restoreQueue(owner)).toEqual(f.intent.actions);
    const retained = (await f.queue.readCompleteLocalMutationJournal(owner))!.entries
      .find(entry => entry.intentIdentity === before.intentIdentity);
    expect(retained?.phase).toBe('prepared');
    expect(retained?.blockedReason).toBeNull();
    expect(retained?.intent).toEqual(before.intent);
  });
  it('startup Auth A-B-A during proof recovery holds the original pending intent and never activates it', async () => {
    const f = fixture();
    await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash'); } } });
    const original = f.queue.inspectLocalMutationJournalEntry.bind(f.queue);
    vi.spyOn(f.queue, 'inspectLocalMutationJournalEntry').mockImplementation(async (...args) => {
      const entry = await original(...args); incarnation += 2; return entry;
    });
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: () => true })).resolves.toMatchObject({ status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' });
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
  });

  it('invalid IndexedDB capability returns an explainable HOLD rather than throwing past the startup fence', async () => {
    const f = fixture(); vi.stubGlobal('indexedDB', {});
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: () => true })).resolves.toMatchObject({ status: 'HOLD', reason: 'LOCAL_MUTATION_EVIDENCE_UNREADABLE' });
  });

  it.each(['absent', 'unreadable'] as const)('startup marker with %s intent does not masquerade as an already sealed mutation', async status => {
    const f = fixture();
    await commitLocalMutation({ projects: [f.project], intent: f.intent, guard: f.guard,
      runtime: { ...f.runtime, activate: async () => { throw new Error('crash'); } } });
    vi.spyOn(f.queue, 'inspectLocalMutationJournalEntry').mockResolvedValueOnce({ status });
    await expect(f.recovery.recover({ ownerUserId: owner, isCurrent: () => true })).resolves.toMatchObject({ status: 'HOLD', reason: `LOCAL_MUTATION_ENTRY_${status}` });
    expect(await f.queue.restoreQueue(owner)).toEqual([]);
  });

  it('publishes the same captured project bytes that were reserved and sealed even if the mutator-owned object changes during IO', async () => {
    const f = fixture(); const h = createTaskRecordTrackingSpecHarness();
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const prepared = new Promise<void>(resolve => { entered = resolve; });
    const task = createTask({ id: crypto.randomUUID(), title: 'before', content: 'original body' });
    let current = { ...f.project, tasks: [task] };
    const owned = { ...current, tasks: [{ ...task, title: 'intended after' }] };
    const originalPrepare = f.queue.prepareLocalMutationJournal.bind(f.queue);
    vi.spyOn(f.queue, 'prepareLocalMutationJournal').mockImplementation(async (...args) => {
      const result = await originalPrepare(...args); entered(); await gate; return result;
    });
    try {
      h.mockAuthService.currentUserId.mockReturnValue(owner);
      h.mockAuthService.captureAuthIdentityFence.mockImplementation(() => `${incarnation}:${owner}`);
      h.mockProjectState.activeProject.mockImplementation(() => current);
      h.mockProjectState.getProjectWithCurrentData.mockImplementation(() => current);
      h.mockProjectState.getProjectsWithCurrentData.mockImplementation(() => [current]);
      h.mockProjectState.updateProjects.mockImplementation((update: (projects: Project[]) => Project[]) => { current = update([current])[0]; });
      h.mockSyncCoordinator.reserveLocalMutationSnapshot.mockImplementation(f.runtime.reserve);
      h.mockSyncCoordinator.commitLocalMutationSnapshot.mockImplementation(f.runtime.commit);
      h.mockActionQueue.commitLocalMutationDurablyForOwner.mockImplementation(queueBridge(f));
      const saving = h.service.recordAndUpdateDurably(() => owned);
      await prepared; owned.tasks[0].title = 'external mutation during IDB wait'; release();
      await expect(saving).resolves.toBe(true);
      expect(current.tasks[0].title).toBe('intended after');
      expect((await f.snapshot.loadStartupOfflineSnapshot({ ownerUserId: owner })).projects[0].tasks[0].title).toBe(current.tasks[0].title);
    } finally { release(); h.destroy(); h.restoreConsole(); }
  });

  it('a mutating callback cannot change the authoritative project before its durable commit succeeds', async () => {
    const f = fixture(); const h = createTaskRecordTrackingSpecHarness();
    try {
      const task = createTask({ id: crypto.randomUUID(), title: 'before', content: 'original body' });
      const original = { ...f.project, tasks: [task] };
      h.mockAuthService.currentUserId.mockReturnValue(owner);
      h.mockAuthService.captureAuthIdentityFence.mockImplementation(() => `${incarnation}:${owner}`);
      h.mockProjectState.activeProject.mockReturnValue(original);
      h.mockProjectState.getProjectWithCurrentData.mockReturnValue(original);
      h.mockProjectState.getProjectsWithCurrentData.mockReturnValue([original]);
      h.mockSyncCoordinator.reserveLocalMutationSnapshot.mockImplementation(f.runtime.reserve);
      h.mockSyncCoordinator.commitLocalMutationSnapshot.mockRejectedValueOnce(new Error('snapshot write rejected'));
      h.mockActionQueue.commitLocalMutationDurablyForOwner.mockImplementation(queueBridge(f));
      await expect(h.service.recordAndUpdateDurably(project => {
        project.tasks[0].title = 'changed in place'; return project;
      })).resolves.toBe(false);
      expect(original.tasks[0].title).toBe('before');
      expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled(); expect(h.mockUndoService.recordAction).not.toHaveBeenCalled();
      expect(await f.queue.restoreQueue(owner)).toEqual([]);
    } finally { h.destroy(); h.restoreConsole(); }
  });

});
