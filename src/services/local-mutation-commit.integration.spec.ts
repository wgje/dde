import { ActionQueueRetrySupersessionController } from './action-queue-retry-supersession.controller';
import { LocalMutationStartupRecoveryService } from './local-mutation-startup-recovery.service';
import { ActionQueueService } from './action-queue.service';
import { ActionQueueEnqueueMutationService } from './action-queue-enqueue-mutation.service';
import { createTask, createTaskRecordTrackingSpecHarness } from './task-record-tracking.service.spec-helpers';
import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitLocalMutation, type LocalMutationCommitRuntime } from './local-mutation-commit';
import { ProjectOfflineSnapshotService } from '../app/core/services/sync/project-offline-snapshot.service';
import { QueueBackupService } from './queue-backup.service';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { StartupPlaceholderStateService } from './startup-placeholder-state.service';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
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
    commit: value => snapshot.commitLocalMutationSnapshot(value),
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
