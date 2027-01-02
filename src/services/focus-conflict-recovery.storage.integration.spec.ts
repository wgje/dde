import { Injector, runInInjectionContext, signal } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FocusConsoleSyncService } from '../core-bridge';
import { createMockDestroyRef } from '../test-setup.mocks';
import { ActionQueueService } from './action-queue.service';
import { ActionQueueEnqueueMutationService } from './action-queue-enqueue-mutation.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { ActionQueueStorageService, LOCAL_QUEUE_CONFIG } from './action-queue-storage.service';
import { ActionQueueSyncWriterLeaseService } from './action-queue-sync-writer-lease.service';
import { ActionQueueViewStateService } from './action-queue-view-state.service';
import { AuthService } from './auth.service';
import { ClockSyncService } from './clock-sync.service';
import { FocusConflictRecoveryService } from './focus-conflict-recovery.service';
import { normalizeDockSnapshotEntry } from './dock-snapshot-entry-normalization.helpers';
import { LocalMutationStartupRecoveryService } from './local-mutation-startup-recovery.service';
import { QueueBackupService } from './queue-backup.service';
import { UserSessionService } from './user-session.service';
import { decodeFocusConflictArchiveRecord, legacyFocusConflictReplacementOperationId, payloadBoundFocusConflictReplacementOperationId } from './focus-conflict-archive.helpers';
import { applyFocusConflictArchiveBackup, readFocusConflictArchiveBackupRecord } from './focus-conflict-archive-backup.helpers';
import { decodeFocusConflictSourceObservation } from './focus-conflict-source-observation.helpers';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { filterArchivedFocusActions } from './focus-conflict-archive-queue.helpers';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction } from './action-queue.types';
import {
  createActionQueueServiceTestInjector,
  resetActionQueueServiceMocks,
  mockSyncWriterLeaseService,
} from './action-queue-service-test-harness.spec-helpers';
import {
  focusConflictItem,
  focusRemoteEvidence,
} from './queue-backup-focus-conflict-archive.spec-helpers';

describe('FocusConflictRecoveryService durable storage integration', () => {
  const owner = signal<string | null>('user-1');
  const harnesses: Array<{ service: ActionQueueService; destroy: () => void }> = [];

  function createHarness() {
    const destroyRef = createMockDestroyRef();
    const base = createActionQueueServiceTestInjector(owner, destroyRef.destroyRef);
    const focusSync = { readFocusSessionById: vi.fn() };
    const injector = Injector.create({ parent: base, providers: [
      ActionQueueService,
      LocalMutationStartupRecoveryService,
      ActionQueueEnqueueMutationService,
      ActionQueueSyncWriterLeaseService,
      ActionQueueViewStateService,
      ActionQueueStorageService,
      ActionQueueOwnerStorageService,
      ActionQueueSchedulerService,
      QueueBackupService,
      FocusConflictRecoveryService,
      { provide: AuthService, useValue: { currentUserId: owner,
        captureAuthIdentityFence: () => `auth:${owner()}` } },
      { provide: UserSessionService, useValue: { getCurrentSessionGeneration: () => 1,
        isSessionContextCurrent: (generation: number, userId: string) =>
          generation === 1 && userId === owner() } },
      { provide: FocusConsoleSyncService, useValue: focusSync },
      { provide: ClockSyncService, useValue: {
        getEstimatedServerTime: () => new Date('2026-01-01T00:04:04.000Z'),
      } },
    ] });
    const service = runInInjectionContext(injector, () => injector.get(ActionQueueService));
    const recovery = injector.get(FocusConflictRecoveryService);
    const entry = { service, destroy: destroyRef.destroy };
    harnesses.push(entry);
    return { ...entry, recovery, focusSync, backup: injector.get(QueueBackupService) };
  }

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('indexedDB', new IDBFactory());
    resetActionQueueServiceMocks();
    owner.set('user-1');
  });

  afterEach(() => {
    for (const harness of harnesses.splice(0)) {
      harness.service.reset();
      harness.destroy();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['snapshot-newer', 'base-revision', 'server-revision-only'])('seals the original conflict after durable readback (%s)', async scenario => {
    const harness = createHarness();
    await harness.service.reloadFromStorageForCurrentOwner();
    const item = focusConflictItem('user-1', 'one');
    item.action.id = '11111111-1111-4111-8111-111111111111';
    item.action.operationId = '22222222-2222-4222-8222-222222222222';
    const source = item.action.payload as FocusSessionPayload;
    const remote = focusRemoteEvidence(item).record;
    if (scenario === 'base-revision') {
      source.record.baseUpdatedAt = '2026-01-01T00:00:00.123456+00:00';
      remote.updatedAt = '2026-01-01T00:00:00.123457+00:00';
      remote.snapshot.savedAt = '2026-01-01T00:00:00Z';
      expect(Date.parse(remote.snapshot.savedAt)).toBeLessThan(Date.parse(source.record.snapshot.savedAt));
    } else if (scenario === 'server-revision-only') {
      remote.updatedAt = '2026-01-01T00:00:03.000001Z';
      remote.snapshot.savedAt = '2026-01-01T00:00:02.999Z';
      expect(Date.parse(remote.snapshot.savedAt)).toBeLessThan(Date.parse(source.record.snapshot.savedAt));
    }
    harness.service.storage.deadLetterQueue.set([structuredClone(item)]);
    harness.service.storage.deadLetterSize.set(1);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`,
      JSON.stringify([item]));
    await harness.backup.backupDeadLetters([item], 'user-1');
    harness.focusSync.readFocusSessionById.mockResolvedValue({
      ok: true, value: remote,
    });
    const inspection = await harness.recovery.inspectRemoteFocusConflict(item);
    if (inspection.status !== 'ready') throw new Error('durable source unavailable');
    expect(harness.service.pendingActions()).toHaveLength(0);
    expect(harness.service.deadLetterQueue()).toHaveLength(1);
    const result = await harness.recovery.recoverRemoteFocusConflict(
      item.action.id, item, 'apply-local', inspection,
    );

    expect(result).toMatchObject({
      status: 'resolved',
      decision: 'apply-local-as-new-operation',
      replacement: { actionId: expect.any(String), operationId: expect.any(String) },
    });
    if (result.status !== 'resolved') throw new Error('recovery did not resolve');
    const pending = harness.service.pendingActions();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: result.replacement?.actionId,
      operationId: result.replacement?.operationId,
      type: 'update',
      entityType: 'focus-session',
      entityId: item.action.entityId,
      syncState: 'pending_sync',
      payload: { record: { baseUpdatedAt: remote.updatedAt } },
    });
    expect(await harness.backup.restoreQueue('user-1')).toHaveLength(1);
    expect(harness.service.storage.deadLetterQueue()).toEqual([]);
    expect(await harness.backup.restoreDeadLetters('user-1')).toEqual([]);
    const archived = await harness.backup.restoreFocusConflictArchives('user-1');
    expect(archived).toHaveLength(1);
    expect(archived?.[0]?.item.action.payload).toEqual(source);
  });

  it('normalizes new replacement payloads before readback and preserves duplicate source representations', async () => {
    const h = createHarness(); await h.service.reloadFromStorageForCurrentOwner();
    const item = focusConflictItem('user-1', 'undefined-source-variant');
    item.action.id = crypto.randomUUID(); item.action.operationId = crypto.randomUUID();
    const payload = item.action.payload as FocusSessionPayload;
    const firstEntry = normalizeDockSnapshotEntry({ raw: { taskId: 'task-1', title: 'First' }, muteWaitTone: false });
    const secondEntry = normalizeDockSnapshotEntry({ raw: { taskId: 'task-2', title: 'Second' }, muteWaitTone: false });
    if (!firstEntry || !secondEntry) throw new Error('expected test dock entries');
    payload.record.snapshot.entries = [firstEntry, secondEntry];
    const entries = payload.record.snapshot.entries as unknown as Array<Record<string, unknown>>;
    entries[0]!.manualOrder = undefined;
    entries[0]!.inlineArchiveStatus = undefined;
    entries[1]!.manualOrder = undefined;
    (item.action as QueuedAction & { retryQueueSupersessions?: unknown }).retryQueueSupersessions = undefined;
    const omitted = JSON.parse(JSON.stringify(item)) as DeadLetterItem;
    const duplicates = [item, omitted];
    h.service.storage.deadLetterQueue.set(structuredClone(duplicates));
    h.service.storage.deadLetterSize.set(2);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`, JSON.stringify(duplicates));
    await h.backup.backupDeadLetters(duplicates, 'user-1');
    h.focusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: focusRemoteEvidence(omitted).record });

    const result = await h.recovery.recoverRemoteFocusConflict(item.action.id, item, 'apply-local');

    expect(result).toMatchObject({ status: 'resolved', decision: 'apply-local-as-new-operation' });
    const pending = h.service.pendingActions();
    expect(pending).toHaveLength(1);
    const pendingPayload = pending[0]!.payload as unknown as {
      retryQueueSupersessions?: unknown;
      record: { snapshot: { entries: Array<Record<string, unknown>> } };
    };
    expect(Object.hasOwn(pendingPayload, 'retryQueueSupersessions')).toBe(false);
    expect(Object.hasOwn(pendingPayload.record.snapshot.entries[0]!, 'manualOrder')).toBe(false);
    expect(Object.hasOwn(pendingPayload.record.snapshot.entries[0]!, 'inlineArchiveStatus')).toBe(false);
    expect(Object.hasOwn(pendingPayload.record.snapshot.entries[1]!, 'manualOrder')).toBe(false);
    expect(pending[0]!.operationId).toBe(payloadBoundFocusConflictReplacementOperationId(
      omitted, pending[0]!.payload as FocusSessionPayload,
    ));

    const stored = await readFocusConflictArchiveBackupRecord('user-1');
    expect(stored).not.toBeNull();
    const exported = JSON.parse(JSON.stringify(stored)) as unknown;
    const decoded = await decodeFocusConflictArchiveRecord(exported, 'user-1');
    const archived = decoded?.archives[0];
    expect(archived?.item).toEqual(omitted);
    expect(archived?.sourceObservations).toHaveLength(2);
    const restoredSources = (archived?.sourceObservations ?? [])
      .map(observation => decodeFocusConflictSourceObservation(observation));
    expect(restoredSources.every(item => item !== null)).toBe(true);
    const restoredRaw = restoredSources.find(source =>
      source !== null && Object.hasOwn(
        ((source.action.payload as FocusSessionPayload).record.snapshot.entries[0] as unknown as Record<string, unknown>),
        'manualOrder',
      ));
    const restoredOmitted = restoredSources.find(source =>
      source !== null && !Object.hasOwn(
        ((source.action.payload as FocusSessionPayload).record.snapshot.entries[0] as unknown as Record<string, unknown>),
        'manualOrder',
      ));
    expect(restoredRaw).not.toBeUndefined();
    expect(restoredOmitted).not.toBeUndefined();
    expect(canonicalizePersistedValue(restoredRaw)).toBe(canonicalizePersistedValue(item));
    expect(canonicalizePersistedValue(restoredOmitted)).toBe(canonicalizePersistedValue(omitted));

    await applyFocusConflictArchiveBackup('user-1', exported, [], async () => undefined);
    const restoredArchive = await readFocusConflictArchiveBackupRecord('user-1');
    expect(restoredArchive).not.toBeNull();
    const restoredDecoded = await decodeFocusConflictArchiveRecord(
      JSON.parse(JSON.stringify(restoredArchive)) as unknown, 'user-1',
    );
    expect(restoredDecoded?.archives[0]?.sourceObservations).toHaveLength(2);
    expect(restoredDecoded?.archives[0]?.sourceObservations?.map(observation =>
      canonicalizePersistedValue(decodeFocusConflictSourceObservation(observation))
    ).sort()).toEqual([
      canonicalizePersistedValue(item), canonicalizePersistedValue(omitted),
    ].sort());
  });

  it.each(['apply-local', 'keep-remote'] as const)('preserves a legacy orphan and identical source copies before explicit %s, including export/restore', async decision => {
    const h = createHarness();
    await h.service.reloadFromStorageForCurrentOwner();
    const item = focusConflictItem('user-1', 'legacy-orphan');
    item.action.id = crypto.randomUUID(); item.action.operationId = crypto.randomUUID();
    (item.action.payload as FocusSessionPayload).record.snapshot.entries = [JSON.parse(JSON.stringify(
      normalizeDockSnapshotEntry({ raw: { taskId: 'task-1', title: 'Original fact' }, muteWaitTone: false }),
    ))];
    const duplicates = [structuredClone(item), structuredClone(item)];
    h.service.storage.deadLetterQueue.set(duplicates); h.service.storage.deadLetterSize.set(2);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`, JSON.stringify(duplicates));
    await h.backup.backupDeadLetters(duplicates, 'user-1');
    const payload = structuredClone(item.action.payload as FocusSessionPayload);
    payload.record.updatedAt = '2026-01-01T00:03:00.000Z';
    payload.record.snapshot.savedAt = payload.record.updatedAt;
    payload.record.endedAt = payload.record.snapshot.focusMode ? null : payload.record.updatedAt;
    const legacyOperationId = legacyFocusConflictReplacementOperationId(item.action.operationId);
    const legacyActionId = await h.service.enqueueDurablyForOwner('user-1', {
      type: 'update', entityType: 'focus-session', entityId: item.action.entityId,
      payload, operationId: legacyOperationId, priority: 'critical',
    }, { deferProcessing: true });
    expect(legacyActionId).toBeTruthy();
    const legacy = structuredClone(h.service.pendingActions()[0]);
    const concurrent = structuredClone(legacy);
    concurrent.id = crypto.randomUUID(); concurrent.operationId = crypto.randomUUID();
    (concurrent.payload as FocusSessionPayload).record.updatedAt = '2026-01-01T00:03:30.000Z';
    (concurrent.payload as FocusSessionPayload).record.snapshot.savedAt = '2026-01-01T00:03:30.000Z';
    const concurrentRecord = (concurrent.payload as FocusSessionPayload).record;
    concurrentRecord.endedAt = concurrentRecord.snapshot.focusMode ? null : concurrentRecord.updatedAt;
    await h.backup.backupQueue([legacy, concurrent], 'user-1');
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.user-1`, JSON.stringify([legacy, concurrent]));
    await h.service.reloadFromStorageForCurrentOwner();
    const memory = structuredClone(h.service.pendingActions());
    const memoryPayload = memory[1].payload as FocusSessionPayload;
    memoryPayload.record.snapshot.entries[0].manualOrder = undefined;
    memoryPayload.record.snapshot.entries[0].inlineArchiveStatus = undefined;
    memory[1].retryQueueSupersessions = undefined;
    h.service.pendingActions.set(memory);
    expect(await h.service.storage.readPendingActionsForRecovery('user-1')).toHaveLength(2);
    const move = vi.spyOn(h.service, 'moveToDeadLetterDurably');
    h.focusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: focusRemoteEvidence(item).record });
    const result = await h.recovery.recoverRemoteFocusConflict(item.action.id, item, decision);
    expect(result).toMatchObject({ status: 'resolved' });
    expect(move).toHaveBeenCalledTimes(2);
    expect(h.service.deadLetterQueue()).toEqual([]);
    expect(await h.backup.restoreDeadLetters('user-1')).toEqual([]);
    const exported = JSON.parse(JSON.stringify(await readFocusConflictArchiveBackupRecord('user-1')));
    expect(exported.archives).toHaveLength(1);
    expect(exported.supersededAttempts).toHaveLength(2);
    const legacyEvidence = exported.supersededAttempts.find((entry: {item: {action: {id: string}}}) => entry.item.action.id === legacy.id);
    expect(legacyEvidence.item.action.payload).toEqual(legacy.payload);
    expect(legacyEvidence.item.action.operationId).toBe(legacyOperationId);
    expect(legacyEvidence.item.reason).toContain('未确认其已应用');
    expect(exported.supersededAttempts.find((entry: {item: {action: {id: string}}}) => entry.item.action.id === concurrent.id).item.action.payload).toEqual(concurrent.payload);
    expect(filterArchivedFocusActions([legacy, concurrent], exported)).toEqual([]);
    if (decision === 'apply-local') {
      const next = h.service.pendingActions();
      expect(next).toHaveLength(1);
      expect(next[0].operationId).not.toBe(legacyOperationId);
      expect(next[0].operationId).toBe(payloadBoundFocusConflictReplacementOperationId(item, next[0].payload as FocusSessionPayload));
      expect(Date.parse((next[0].payload as FocusSessionPayload).record.updatedAt)).toBeGreaterThan(Date.parse(payload.record.updatedAt));
    } else expect(h.service.pendingActions()).toEqual([]);
    await applyFocusConflictArchiveBackup('user-1', exported, [...duplicates, exported.supersededAttempts[0].item], async () => undefined);
    expect(await readFocusConflictArchiveBackupRecord('user-1')).toEqual(exported);
    expect(await h.backup.restoreDeadLetters('user-1')).toEqual([]);
  });

  it.each(['business', 'operation', 'action-id', 'reservation', 'memory-only'] as const)('retains every source before writes when a memory %s variant disagrees with durable identity', async difference => {
    const h = createHarness(); await h.service.reloadFromStorageForCurrentOwner();
    const item = focusConflictItem('user-1', `memory-${difference}`);
    item.action.id = crypto.randomUUID(); item.action.operationId = crypto.randomUUID();
    h.service.storage.deadLetterQueue.set([item]); h.service.storage.deadLetterSize.set(1);
    await h.backup.backupDeadLetters([item], 'user-1');
    await h.service.enqueueDurablyForOwner('user-1', { type: 'update', entityType: 'focus-session',
      entityId: item.action.entityId, operationId: crypto.randomUUID(),
      payload: structuredClone(item.action.payload as FocusSessionPayload) }, { deferProcessing: true });
    const durable = structuredClone(await h.backup.restoreQueue('user-1'));
    const memory = structuredClone(h.service.pendingActions());
    if (difference === 'business') (memory[0].payload as FocusSessionPayload).record.startedAt = '2025-12-31T00:00:00.000Z';
    else if (difference === 'operation') memory[0].operationId = crypto.randomUUID();
    else if (difference === 'action-id') memory[0].id = crypto.randomUUID();
    else if (difference === 'memory-only') memory.push({ ...structuredClone(memory[0]), id: crypto.randomUUID(), operationId: crypto.randomUUID() });
    else memory[0].retryQueueSupersessions = [{ reservationId: 'different' } as never];
    h.service.pendingActions.set(memory);
    const move = vi.spyOn(h.service, 'moveToDeadLetterDurably');
    const enqueue = vi.spyOn(h.service, 'enqueueDurablyForOwner');
    expect(await h.recovery.recoverRemoteFocusConflict(item.action.id, item, 'apply-local'))
      .toMatchObject({ status: 'queue-storage-failed', stage: 'pending-read-failed' });
    expect(move).not.toHaveBeenCalled(); expect(enqueue).not.toHaveBeenCalled();
    expect(await h.backup.restoreQueue('user-1')).toEqual(durable);
    expect(h.service.pendingActions()).toEqual(memory);
    expect(await h.backup.restoreDeadLetters('user-1')).toEqual([item]);
    expect(await h.backup.restoreFocusConflictArchives('user-1')).toEqual([]);
  });

  it('preserves conflicting facts when a concurrent snapshot has changed business content', async () => {
    const h = createHarness(); await h.service.reloadFromStorageForCurrentOwner();
    const item = focusConflictItem('user-1', 'different-fact');
    item.action.id = crypto.randomUUID(); item.action.operationId = crypto.randomUUID();
    h.service.storage.deadLetterQueue.set([item]); h.service.storage.deadLetterSize.set(1);
    await h.backup.backupDeadLetters([item], 'user-1');
    const payload = structuredClone(item.action.payload as FocusSessionPayload);
    payload.record.startedAt = '2025-12-31T23:59:00.000Z';
    await h.service.enqueueDurablyForOwner('user-1', { type: 'update', entityType: 'focus-session',
      entityId: item.action.entityId, operationId: crypto.randomUUID(), payload }, { deferProcessing: true });
    const before = structuredClone(h.service.pendingActions());
    expect(await h.recovery.recoverRemoteFocusConflict(item.action.id, item, 'apply-local'))
      .toEqual({ status: 'pending-operation-exists' });
    expect(h.service.pendingActions()).toEqual(before);
    expect(await h.backup.restoreDeadLetters('user-1')).toEqual([item]);
    expect(await h.backup.restoreFocusConflictArchives('user-1')).toEqual([]);
  });

  it('retains the original and storage protection when durable recovery writes fail', async () => {
    const h = createHarness(); await h.service.reloadFromStorageForCurrentOwner();
    const item = focusConflictItem('user-1', 'frozen');
    h.service.storage.deadLetterQueue.set([item]); h.service.storage.deadLetterSize.set(1);
    await h.backup.backupDeadLetters([item], 'user-1');
    h.focusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: focusRemoteEvidence(item).record });
    h.service.storage.queueFrozen.set(true);
    vi.spyOn(h.backup, 'updateQueueStrictly').mockResolvedValue({ status: 'storage-failed' });
    vi.spyOn(h.backup, 'backupQueueSnapshotIfCurrent').mockResolvedValue({ status: 'storage-failed' });
    expect(await h.recovery.recoverRemoteFocusConflict(item.action.id, item, 'apply-local'))
      .toMatchObject({ status: 'queue-storage-failed' });
    expect(h.service.pendingActions()).toEqual([]);
    expect(await h.backup.restoreDeadLetters('user-1')).toEqual([item]);
    expect(await h.backup.restoreFocusConflictArchives('user-1')).toEqual([]);
  });

  it('rejects a revoked lease and stale owner before entering recovery writes', async () => {
    const h = createHarness(); await h.service.reloadFromStorageForCurrentOwner();
    const controller = new AbortController(); controller.abort();
    const release = vi.fn(async () => undefined);
    mockSyncWriterLeaseService.requestLease.mockResolvedValue({ tabId: 'revoked', lockName: 'global-test-owner',
      mode: 'idb-lease', signal: controller.signal, release } as never);
    const write = vi.fn(async () => true);
    expect(await h.service.runWithRecoveryWriterLease('user-1', write)).toEqual({ status: 'lease-unavailable' });
    expect(release).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    owner.set('user-2');
    expect(await h.service.runWithRecoveryWriterLease('user-1', write)).toEqual({ status: 'owner-stale' });
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps a cross-tab lease until archive readback and nested enqueue borrows it', async () => {
    let held = false;
    mockSyncWriterLeaseService.requestLease.mockImplementation(async () => {
      if (held) return null as never;
      held = true;
      return { tabId: 'shared-test-tab', lockName: 'global-test-owner', mode: 'idb-lease' as const,
        signal: new AbortController().signal, release: vi.fn(async () => { held = false; }) };
    });
    const a = createHarness(); const b = createHarness();
    await a.service.reloadFromStorageForCurrentOwner(); await b.service.reloadFromStorageForCurrentOwner();
    const item = focusConflictItem('user-1', 'two-tabs');
    a.service.storage.deadLetterQueue.set([item]); a.service.storage.deadLetterSize.set(1);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`, JSON.stringify([item]));
    await a.backup.backupDeadLetters([item], 'user-1');
    a.focusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: focusRemoteEvidence(item).record });
    const schedule = vi.spyOn(a.service.storage, 'requestQueueProcessing').mockImplementation(() => {
      expect(held).toBe(false);
    });
    const original = a.backup.archiveFocusConflict.bind(a.backup);
    const before = mockSyncWriterLeaseService.requestLease.mock.calls.length;
    vi.spyOn(a.backup, 'archiveFocusConflict').mockImplementation(async (...args) => {
      expect(held).toBe(true);
      const competing = await b.service.runWithRecoveryWriterLease('user-1', async () => 'must-not-enter');
      expect(competing).toEqual({ status: 'lease-unavailable' });
      return original(...args);
    });
    expect(await a.recovery.recoverRemoteFocusConflict(item.action.id, item, 'apply-local')).toMatchObject({ status: 'resolved' });
    expect(held).toBe(false);
    expect(schedule).toHaveBeenCalledWith('focus-conflict-local-recovery');
    // One recovery acquisition plus the refused competing tab; enqueue never re-acquires.
    expect(mockSyncWriterLeaseService.requestLease.mock.calls.length - before).toBe(2);
  });

  it('coalesces exact duplicate legacy copies without inflating the queue after recovery', async () => {
    const h = createHarness();
    await h.service.reloadFromStorageForCurrentOwner();
    const item = focusConflictItem('user-1', 'exact-duplicate');
    const other = focusConflictItem('user-1', 'other-duplicate');
    item.action.id = crypto.randomUUID(); item.action.operationId = crypto.randomUUID();
    other.action.id = crypto.randomUUID(); other.action.operationId = crypto.randomUUID();
    const raw = [
      item, structuredClone(item), structuredClone(item),
      other, structuredClone(other),
    ];
    h.service.storage.deadLetterQueue.set([structuredClone(item), structuredClone(other)]);
    h.service.storage.deadLetterSize.set(2);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`, JSON.stringify(raw));
    await h.backup.backupDeadLetters([item], 'user-1');
    const recordId = h.backup.getDeadLetterBackupRecordId('user-1');
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('nanoflow-queue-backup');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('queue-backup', 'readwrite');
        transaction.objectStore('queue-backup').put({
          id: recordId, ownerUserId: 'user-1', deadLetters: raw, savedAt: new Date().toISOString(),
        });
        transaction.oncomplete = () => { db.close(); resolve(); };
        transaction.onerror = () => { db.close(); reject(transaction.error); };
      };
    });
    h.focusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: focusRemoteEvidence(item).record });

    const result = await h.recovery.recoverRemoteFocusConflict(item.action.id, item, 'keep-remote');

    expect(result).toMatchObject({ status: 'resolved' });
    expect(h.service.deadLetterQueue()).toEqual([other]);
    expect(h.service.deadLetterSize()).toBe(1);
    expect(await h.backup.restoreDeadLetters('user-1')).toEqual([other]);
    expect(JSON.parse(localStorage.getItem(
      `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`,
    )!)).toEqual([other]);
  });
});
