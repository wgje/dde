import { TestBed } from '@angular/core/testing';
import { describe, beforeEach, afterEach, it, expect, vi } from 'vitest';
import { LoggerService } from './logger.service';
import type {
  DockFocusCloseJournalEntry,
  DockSnapshotPersistenceService as DockSnapshotPersistenceServiceType,
} from './dock-snapshot-persistence.service';
import type { DockEntry, DockSnapshot } from '../models/parking-dock';
import {
  makeMinimalEntry,
  makeMinimalSnapshot,
  makeNormalizeContext,
} from './dock-snapshot-persistence.spec-helpers';
import {
  registerDockSnapshotPendingPersistSpecs,
  registerNormalizeNullableNumberSpecs,
} from './dock-snapshot-persistence-pending.spec-helpers';
import { registerDockSnapshotKeySpecs } from './dock-snapshot-persistence-key.spec-helpers';
import { registerDockSnapshotNewerSpecs } from './dock-snapshot-persistence-newer.spec-helpers';
import { LocalBackupUiRestoreWriterQuiescenceService } from './local-backup-ui-restore-writer-quiescence.service';

vi.mock('idb-keyval', () => ({
  del: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
  update: vi.fn(),
}));

// ─── Mocks ──────────────────────────────────

const mockLoggerCategory = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

const mockLogger = {
  category: vi.fn(() => mockLoggerCategory),
};

// ─── Test Suite ─────────────────────────────

describe('DockSnapshotPersistenceService', () => {
  let service: DockSnapshotPersistenceServiceType;
  let serviceClass: typeof import('./dock-snapshot-persistence.service').DockSnapshotPersistenceService;
  let mockDel: ReturnType<typeof vi.fn>;
  let mockGet: ReturnType<typeof vi.fn>;
  let mockSet: ReturnType<typeof vi.fn>;
  let mockUpdate: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    const idbKeyval = await import('idb-keyval');
    const dockSnapshotModule = await import('./dock-snapshot-persistence.service');
    serviceClass = dockSnapshotModule.DockSnapshotPersistenceService;
    mockDel = vi.mocked(idbKeyval.del);
    mockGet = vi.mocked(idbKeyval.get);
    mockSet = vi.mocked(idbKeyval.set);
    mockUpdate = vi.mocked(idbKeyval.update);
    mockDel.mockReset();
    mockGet.mockReset();
    mockSet.mockReset();
    mockUpdate.mockReset();
    mockUpdate.mockImplementation(async (_key: unknown, updater: (value: unknown) => unknown) =>
      updater(undefined));
    localStorage.clear();

    TestBed.configureTestingModule({
      providers: [
        serviceClass,
        { provide: LoggerService, useValue: mockLogger },
      ],
    });

    service = TestBed.inject(serviceClass);
  });

  afterEach(() => {
    localStorage.clear();
  });

  // ─── localCacheKey / legacyLocalStorageKey ───

  registerDockSnapshotKeySpecs({
    getService: () => service,
  });

  // ─── Immediate local persist ─────────────────

  describe('persistImmediateSnapshot', () => {
    it('should shadow the snapshot synchronously and enqueue IndexedDB without waiting for debounce', async () => {
      const snapshot = makeMinimalSnapshot({
        entries: [makeMinimalEntry({ taskId: 'task-2', dockedOrder: 1 })],
        savedAt: '2025-01-15T12:34:56.000Z',
      }) as unknown as DockSnapshot;
      const immediateService = service as DockSnapshotPersistenceServiceType & {
        persistImmediateSnapshot: (
          snapshotFn: () => DockSnapshot,
          userId: string | null,
        ) => Promise<boolean>;
      };

      const write = immediateService.persistImmediateSnapshot(() => snapshot, 'user-1');

      expect(JSON.parse(localStorage.getItem(service.legacyLocalStorageKey('user-1')) ?? '{}')).toMatchObject({
        savedAt: '2025-01-15T12:34:56.000Z',
        entries: [expect.objectContaining({ taskId: 'task-2', dockedOrder: 1 })],
      });
      await expect(write).resolves.toBe(true);
      await Promise.resolve();
      expect(mockUpdate).toHaveBeenCalledWith(
        service.localCacheKey('user-1'),
        expect.any(Function),
      );
      const next = (mockUpdate.mock.calls[0][1] as (value: unknown) => unknown)(undefined);
      expect(next).toMatchObject({
        savedAt: '2025-01-15T12:34:56.000Z',
        entries: [expect.objectContaining({ taskId: 'task-2', dockedOrder: 1 })],
      });
    });

    it('should report failure when IndexedDB persist fails even if the shadow snapshot is written', async () => {
      mockUpdate.mockRejectedValue(new Error('idb unavailable'));
      const snapshot = makeMinimalSnapshot({
        entries: [makeMinimalEntry({ taskId: 'task-idb-fail', dockedOrder: 1 })],
        savedAt: '2025-01-15T12:34:56.000Z',
      }) as unknown as DockSnapshot;
      const immediateService = service as DockSnapshotPersistenceServiceType & {
        persistImmediateSnapshot: (
          snapshotFn: () => DockSnapshot,
          userId: string | null,
        ) => Promise<boolean>;
      };

      const write = immediateService.persistImmediateSnapshot(() => snapshot, 'user-1');

      expect(JSON.parse(localStorage.getItem(service.legacyLocalStorageKey('user-1')) ?? '{}')).toMatchObject({
        entries: [expect.objectContaining({ taskId: 'task-idb-fail' })],
      });
      await expect(write).resolves.toBe(false);
      await Promise.resolve();
      await Promise.resolve();
      expect(mockUpdate).toHaveBeenCalledTimes(2);
    });

    it('should release the restore writer when snapshot materialization throws', async () => {
      const quiescence = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });

      expect(() => service.persistImmediateSnapshot(() => {
        throw new Error('snapshot materialization failed');
      }, 'restore-owner')).toThrow('snapshot materialization failed');

      const handle = await quiescence.prepare('restore-owner');
      await handle.abortBeforeMutation();
      expect(mockSet).not.toHaveBeenCalled();
    });
  });

  describe('Focus close journal IDB authority', () => {
    const owner = 'journal-owner';
    const operationId = '00000000-0000-4000-8000-000000000099';
    const predecessorOperationId = '00000000-0000-4000-8000-000000000098';
    const differentOperationId = '00000000-0000-4000-8000-000000000097';

    function terminalState() {
      const savedAt = '2025-01-15T12:00:00.000Z';
      const endedAt = Date.parse(savedAt);
      const startedAt = endedAt - 60_000;
      const snapshot = makeMinimalSnapshot({
        focusMode: false,
        savedAt,
        session: {
          firstDragIntervened: false,
          focusBlurOn: false,
          focusScrimOn: false,
          mainTaskId: null,
          comboSelectIds: [],
          backupIds: [],
          focusSessionId: 'focus-journal-session',
          focusSessionStartedAt: startedAt,
          focusSessionEndedAt: endedAt,
          focusSessionBaseUpdatedAt: predecessorOperationId,
        },
      }) as unknown as DockSnapshot;
      const entry: DockFocusCloseJournalEntry = {
        ownerUserId: owner,
        sessionId: 'focus-journal-session',
        operationId,
        record: {
          id: 'focus-journal-session',
          userId: owner,
          startedAt: new Date(startedAt).toISOString(),
          endedAt: new Date(endedAt).toISOString(),
          snapshot,
          updatedAt: savedAt,
          baseUpdatedAt: predecessorOperationId,
        },
      };
      return { snapshot, entry };
    }

    it('persists the exact predecessor with a terminal snapshot before closing is enqueued', async () => {
      const { snapshot, entry } = terminalState();
      const previous: DockSnapshot = {
        ...snapshot,
        focusMode: true,
        savedAt: '2025-01-15T11:59:45.000Z',
        session: { ...snapshot.session, focusSessionEndedAt: undefined },
      };
      let durable: unknown = previous;
      mockGet.mockImplementation(async key => key === service.localCacheKey(owner) ? durable : null);
      mockUpdate.mockImplementation(async (key, updater) => {
        if (key === service.localCacheKey(owner)) durable = updater(durable);
      });
      await service.recordQueuedSnapshot(owner, previous, predecessorOperationId);
      await expect(service.persistImmediateSnapshot(() => snapshot, owner, entry)).resolves.toBe(true);
      // A fresh service has no in-memory enqueue state and reads only the committed IDB record.
      const restarted = TestBed.runInInjectionContext(() => new serviceClass());
      await restarted.restoreLocalSnapshot(owner, makeNormalizeContext());
      expect(restarted.getFocusCloseJournals(owner)).toEqual([{
        ...entry,
        predecessorOperationId,
      }]);
      expect(durable).not.toHaveProperty('localQueueReceipt');
      await expect(restarted.persistImmediateSnapshot(() => snapshot, owner, entry)).resolves.toBe(true);
      expect(restarted.getFocusCloseJournals(owner)[0]?.predecessorOperationId).toBe(predecessorOperationId);
    });

    it.each(['owner', 'session', 'revision', 'start time', 'future snapshot'])(
      'does not derive a close predecessor from a mismatched %s', async mismatch => {
        const { snapshot, entry } = terminalState();
        let durable: unknown = {
          ...snapshot,
          focusMode: true,
          savedAt: mismatch === 'future snapshot' ? '2025-01-15T12:01:00.000Z' : '2025-01-15T11:59:45.000Z',
          session: {
            ...snapshot.session,
            focusSessionStartedAt: mismatch === 'start time' ? 1 : snapshot.session.focusSessionStartedAt,
            focusSessionEndedAt: undefined,
            focusSessionBaseUpdatedAt: mismatch === 'revision' ? '2025-01-15T11:58:00.000Z' : entry.record.baseUpdatedAt,
          },
          localQueueReceipt: {
            ownerUserId: mismatch === 'owner' ? 'other-owner' : owner,
            sessionId: mismatch === 'session' ? 'other-session' : entry.sessionId,
            operationId: predecessorOperationId,
          },
        };
        mockUpdate.mockImplementation(async (key, updater) => {
          if (key === service.localCacheKey(owner)) durable = updater(durable);
        });
        await expect(service.persistImmediateSnapshot(() => snapshot, owner, entry)).resolves.toBe(true);
        expect(service.getFocusCloseJournals(owner)).toEqual([entry]);
      },
    );

    it('preserves the on-disk journal when another writer replaces the snapshot', async () => {
      const { snapshot, entry } = terminalState();
      let durable: Record<string, unknown> = {
        ...snapshot,
        localFocusCloseJournal: [entry],
      };
      mockGet.mockImplementation(async key => key === service.localCacheKey(owner) ? durable : null);
      mockUpdate.mockImplementation(async (key, updater) => {
        if (key === service.localCacheKey(owner)) durable = updater(durable) as Record<string, unknown>;
      });
      const replacement = makeMinimalSnapshot({
        focusMode: true,
        savedAt: '2025-01-15T12:01:00.000Z',
        session: {
          ...snapshot.session,
          focusSessionId: 'replacement-session',
          focusSessionStartedAt: Date.parse('2025-01-15T12:01:00.000Z'),
          focusSessionEndedAt: undefined,
          focusSessionBaseUpdatedAt: null,
        },
      }) as unknown as DockSnapshot;

      await expect(service.persistImmediateSnapshot(() => replacement, owner)).resolves.toBe(true);

      const restored = await service.restoreLocalSnapshot(owner, makeNormalizeContext());
      expect(restored?.session.focusSessionId).toBe('replacement-session');
      expect(service.getFocusCloseJournals(owner)).toEqual([
        expect.objectContaining({
          ownerUserId: owner,
          sessionId: entry.sessionId,
          operationId: entry.operationId,
          record: expect.objectContaining({
            id: entry.sessionId,
            userId: owner,
            baseUpdatedAt: predecessorOperationId,
          }),
        }),
      ]);
      expect(JSON.parse(localStorage.getItem(service.legacyLocalStorageKey(owner)) ?? '{}'))
        .not.toHaveProperty('localFocusCloseJournal');
    });

    it('freezes a prepared CAS record and rejects a mismatched predecessor', async () => {
      const { snapshot, entry } = terminalState();
      let durable: Record<string, unknown> = {
        ...snapshot,
        localFocusCloseJournal: [entry],
      };
      mockGet.mockImplementation(async key => key === service.localCacheKey(owner) ? durable : null);
      mockUpdate.mockImplementation(async (key, updater) => {
        if (key === service.localCacheKey(owner)) durable = updater(durable) as Record<string, unknown>;
      });
      await service.restoreLocalSnapshot(owner, makeNormalizeContext());
      const prepared: DockFocusCloseJournalEntry = {
        ...entry,
        record: {
          ...entry.record,
          baseUpdatedAt: undefined,
          baseOperationId: predecessorOperationId,
        },
      };

      await expect(service.compareAndSwapFocusCloseJournal(owner, entry, prepared)).resolves.toBe(true);
      expect(service.getFocusCloseJournals(owner)[0].record.baseOperationId).toBe(predecessorOperationId);
      await expect(service.clearFocusCloseJournal(owner, operationId, entry)).resolves.toBe(false);
      await expect(service.readFocusCloseJournal(owner, operationId)).resolves.toEqual(prepared);

      const mismatched = {
        ...entry,
        record: { ...entry.record, startedAt: '2025-01-15T11:58:00.000Z' },
      };
      const mismatchedPrepared = {
        ...prepared,
        record: { ...prepared.record, baseOperationId: differentOperationId },
      };
      await expect(service.compareAndSwapFocusCloseJournal(owner, mismatched, mismatchedPrepared)).resolves.toBe(false);
      expect(service.getFocusCloseJournals(owner)[0].record.baseOperationId).toBe(predecessorOperationId);
    });

    it.each(['queued', 'resolved'] as const)('retains the exact settlement across tabs (%s)', async disposition => {
      const { snapshot, entry } = terminalState();
      let durable: Record<string, unknown> = { ...snapshot, localFocusCloseJournal: [entry],
        localPendingTerminalPush: { ownerUserId: owner, sessionId: entry.sessionId, savedAt: snapshot.savedAt } };
      mockGet.mockImplementation(async () => structuredClone(durable));
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(durable); });
      await expect(service.clearFocusCloseJournal(owner, operationId, entry, disposition)).resolves.toBe(true);
      await expect(service.readFocusCloseJournal(owner, operationId)).resolves.toBeNull();
      await expect(service.readFocusCloseSettlement(owner, operationId)).resolves.toEqual(entry);
      await expect(service.readFocusCloseSettlement('another-owner', operationId)).resolves.toBeUndefined();
      expect(durable).not.toHaveProperty('localPendingTerminalPush');
      await expect(service.settleCoveredTerminalPush(owner, snapshot)).resolves.toBe(true);
      const metadataOnly = { ...snapshot, savedAt: '2025-01-15T12:01:00.000Z',
        session: { ...snapshot.session, focusSessionBaseUpdatedAt: differentOperationId, hasFirstBatchSelected: false } };
      await expect(service.persistImmediateSnapshot(() => metadataOnly, owner, undefined, true)).resolves.toBe(true);
      expect(durable).toHaveProperty('localPendingTerminalPush');
      await expect(service.settleCoveredTerminalPush(owner, metadataOnly)).resolves.toBe(true);
      expect(durable).not.toHaveProperty('localPendingTerminalPush');
      await expect(service.settleCoveredTerminalPush('another-owner', metadataOnly)).resolves.toBe(false);
      await expect(service.reserveTerminalPushJournal(owner, { ...entry, operationId: differentOperationId,
        record: { ...entry.record, snapshot: metadataOnly } })).resolves.toBeUndefined();
      expect(durable.localFocusCloseJournal).toEqual([
        { kind: 'focus-close-settlement', schemaVersion: 1, disposition, original: entry },
      ]);
    });

    it('reads a previously stored cloud fingerprint containing the legacy selection field', async () => {
      const { snapshot, entry } = terminalState();
      const cloud = { ...snapshot, session: { ...snapshot.session, hasFirstBatchSelected: false } };
      const baseline = { kind: 'focus-terminal-cloud-baseline', schemaVersion: 1,
        ownerUserId: owner, sessionId: entry.sessionId, savedAt: cloud.savedAt,
        fingerprint: JSON.stringify({ ...cloud, savedAt: undefined }) };
      let durable = { ...snapshot, localFocusCloseJournal: [baseline],
        localPendingTerminalPush: { ownerUserId: owner, sessionId: entry.sessionId, savedAt: snapshot.savedAt } };
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(durable); });

      await expect(service.settleCoveredTerminalPush(owner, snapshot)).resolves.toBe(true);
      expect(durable).not.toHaveProperty('localPendingTerminalPush');
      expect(durable.localFocusCloseJournal).toEqual([baseline]);
    });

    it('replays a genuine A → B → A edit using only the latest settlement for that session', async () => {
      const { snapshot, entry } = terminalState();
      const editB = { ...snapshot, savedAt: '2025-01-15T12:01:00.000Z', session: { ...snapshot.session, firstDragIntervened: true, hasFirstBatchSelected: true } };
      const editA = { ...snapshot, savedAt: '2025-01-15T12:02:00.000Z' };
      const secondEntry = { ...entry, operationId: differentOperationId,
        record: { ...entry.record, snapshot: editB, updatedAt: editB.savedAt } };
      const thirdEntry = { ...entry, operationId: crypto.randomUUID(),
        record: { ...entry.record, snapshot: editA, updatedAt: editA.savedAt } };
      let durable: Record<string, unknown> = { ...snapshot, localFocusCloseJournal: [entry] };
      mockGet.mockImplementation(async () => structuredClone(durable));
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(durable); });
      await expect(service.clearFocusCloseJournal(owner, operationId, entry, 'queued')).resolves.toBe(true);
      await expect(service.persistImmediateSnapshot(() => editB, owner, undefined, true)).resolves.toBe(true);
      await expect(service.settleCoveredTerminalPush(owner, editB)).resolves.toBe(false);
      await expect(service.reserveTerminalPushJournal(owner, secondEntry)).resolves.toEqual(secondEntry);
      await expect(service.persistImmediateSnapshot(() => editA, owner, undefined, true)).resolves.toBe(true);
      await expect(service.settleCoveredTerminalPush(owner, editA, snapshot)).resolves.toBe(false);
      expect(durable).toHaveProperty('localPendingTerminalPush');
      await expect(service.clearFocusCloseJournal(owner, differentOperationId, secondEntry, 'queued')).resolves.toBe(true);
      await expect(service.settleCoveredTerminalPush(owner, editA, snapshot)).resolves.toBe(false);
      expect(durable).toHaveProperty('localPendingTerminalPush');
      await expect(service.reserveTerminalPushJournal(owner, thirdEntry)).resolves.toEqual(thirdEntry);
      await expect(service.readFocusCloseSettlement(owner, operationId)).resolves.toEqual(entry);
      await expect(service.readFocusCloseSettlement(owner, differentOperationId)).resolves.toEqual(secondEntry);
    });

    it('keeps a genuine reversion after a confirmed cloud edit and a restart before enqueue', async () => {
      const { snapshot, entry } = terminalState();
      const cloud = { ...snapshot, savedAt: '2025-01-15T12:01:00.000Z', muteWaitTone: !snapshot.muteWaitTone };
      const revert = { ...snapshot, savedAt: '2025-01-15T12:02:00.000Z' };
      const edit = { ...entry, operationId: differentOperationId,
        record: { ...entry.record, snapshot: revert, updatedAt: revert.savedAt } };
      let durable: Record<string, unknown> = { ...snapshot, localFocusCloseJournal: [entry] };
      mockGet.mockImplementation(async () => structuredClone(durable));
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(durable); });
      await expect(service.clearFocusCloseJournal(owner, operationId, entry, 'queued')).resolves.toBe(true);
      service.rememberConfirmedTerminalSnapshot(owner, cloud);
      // The user edits before the scheduled cloud snapshot is written, then restarts after the edit's IDB commit.
      await expect(service.persistImmediateSnapshot(() => revert, owner, undefined, true)).resolves.toBe(true);
      await expect(service.settleCoveredTerminalPush(owner, revert)).resolves.toBe(false);
      expect(durable).toHaveProperty('localPendingTerminalPush');
      await expect(service.reserveTerminalPushJournal(owner, edit)).resolves.toEqual(edit);
    });

    it.each(['clean', 'edit', 'receipt', 'shadow', 'pending', 'wrong-owner', 'cancelled', 'write-failed'] as const)(
      'keeps the explicitly chosen cloud revision across restart without overwriting another edit (%s)', async scenario => {
        const fixture = terminalState();
        const source = service.normalizeSnapshot(fixture.snapshot, makeNormalizeContext())!;
        const sessionId = fixture.entry.sessionId;
        const chosen = { ...source, savedAt: '2025-01-15T11:59:30.000Z', muteWaitTone: !source.muteWaitTone,
          session: { ...source.session, focusSessionBaseUpdatedAt: '2025-01-15T12:30:00.000001Z' } };
        const receipt = { ownerUserId: scenario === 'wrong-owner' ? 'another-owner' : owner, sessionId,
          operationId: scenario === 'receipt' ? differentOperationId : operationId };
        const journal = [{ kind: 'focus-close-settlement', schemaVersion: 1, disposition: 'queued', original: fixture.entry }];
        const pending = { ownerUserId: owner, sessionId, savedAt: source.savedAt };
        const key = service.localCacheKey(owner);
        const shadowKey = service.legacyLocalStorageKey(owner);
        const mirror = JSON.stringify({ ...source, localPendingTerminalPush: pending,
          ...(scenario === 'shadow' ? { muteWaitTone: !source.muteWaitTone } : {}) });
        localStorage.setItem(shadowKey, mirror);
        let durable: Record<string, unknown> = { ...source, localQueueReceipt: receipt, localFocusCloseJournal: journal,
          ...(scenario === 'pending' ? { localPendingTerminalPush: pending } : {}),
          ...(scenario === 'edit' ? { muteWaitTone: !source.muteWaitTone } : {}) };
        const before = structuredClone(durable);
        mockGet.mockImplementation(async name => name === key ? structuredClone(durable) : undefined);
        mockUpdate.mockImplementation(async (_key, apply) => {
          if (scenario === 'write-failed') throw new Error('storage unavailable');
          durable = apply(durable);
        });
        const stored = await service.persistKeptRemoteFocus(owner, operationId, source, chosen, () => scenario !== 'cancelled');
        expect(stored).toBe(scenario === 'clean');
        if (scenario !== 'clean') {
          expect(durable).toStrictEqual(before);
          expect(localStorage.getItem(shadowKey)).toBe(mirror);
          return;
        }
        const restarted = TestBed.runInInjectionContext(() => new serviceClass());
        const restored = (await restarted.restoreLocalSnapshot(owner, makeNormalizeContext()))!;
        expect(restored.savedAt).toBe(chosen.savedAt);
        expect(restored.muteWaitTone).toBe(chosen.muteWaitTone);
        expect(restarted.requiresRestoredTerminalPush(owner, restored)).toBe(false);
        expect(restarted.getRestoredQueueOperation(owner, restored)).toBeUndefined();
        expect((durable.localFocusCloseJournal as unknown[])[0]).toStrictEqual(journal[0]);
      },
    );

    it('restores a reversion from the shadow when IndexedDB never committed the cloud baseline', async () => {
      const fixture = terminalState();
      const snapshot = service.normalizeSnapshot(fixture.snapshot, makeNormalizeContext())!;
      const entry = { ...fixture.entry, record: { ...fixture.entry.record, snapshot } };
      const cloud = { ...snapshot, savedAt: '2025-01-15T12:01:00.000Z', muteWaitTone: !snapshot.muteWaitTone };
      const revert = { ...snapshot, savedAt: '2025-01-15T12:02:00.000Z' };
      let durable: Record<string, unknown> = { ...snapshot, localFocusCloseJournal: [entry] };
      mockGet.mockImplementation(async () => structuredClone(durable));
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(durable); });
      await expect(service.clearFocusCloseJournal(owner, operationId, entry, 'queued')).resolves.toBe(true);
      service.rememberConfirmedTerminalSnapshot(owner, cloud);
      mockUpdate.mockRejectedValueOnce(new Error('pre-commit crash')).mockRejectedValueOnce(new Error('pre-commit crash'));
      await expect(service.persistImmediateSnapshot(() => revert, owner, undefined, true)).resolves.toBe(false);
      expect(durable.savedAt).toEqual(snapshot.savedAt);

      const restarted = TestBed.runInInjectionContext(() => new serviceClass());
      const restored = (await restarted.restoreLocalSnapshot(owner, makeNormalizeContext()))!;
      expect(restored.savedAt).toBe(revert.savedAt);
      expect(restarted.requiresRestoredTerminalPush(owner, restored)).toBe(true);
      await expect(restarted.settleCoveredTerminalPush(owner, restored)).resolves.toBe(false);
      const edit = { ...entry, operationId: differentOperationId,
        record: { ...entry.record, snapshot: restored, updatedAt: restored.savedAt } };
      await expect(restarted.reserveTerminalPushJournal(owner, edit)).resolves.toEqual(edit);
    });

    it('distinguishes missing storage from an existing snapshot whose journal was retired', async () => {
      const { snapshot } = terminalState();
      mockGet.mockResolvedValueOnce(undefined).mockResolvedValueOnce(snapshot);
      await expect(service.readFocusCloseJournal(owner, operationId)).resolves.toBeUndefined();
      await expect(service.readFocusCloseJournal(owner, operationId)).resolves.toBeNull();
    });

    it('keeps opaque journal evidence when updating the snapshot and retiring a known operation', async () => {
      const { snapshot, entry } = terminalState();
      const opaque = { schemaVersion: 2, operationId: differentOperationId, payload: ['raw'] };
      let durable: Record<string, unknown> = { ...snapshot, localFocusCloseJournal: [opaque, entry] };
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(durable); });

      await expect(service.persistImmediateSnapshot(() => snapshot, owner)).resolves.toBe(true);
      expect(durable.localFocusCloseJournal).toEqual([opaque, entry]);
      await expect(service.clearFocusCloseJournal(owner, operationId)).resolves.toBe(true);
      expect(durable.localFocusCloseJournal).toEqual([opaque]);
    });

    it('restores the IndexedDB journal when a newer legacy shadow wins snapshot selection', async () => {
      const { snapshot, entry } = terminalState();
      let durable: Record<string, unknown> = { ...snapshot, localFocusCloseJournal: [entry] };
      mockGet.mockImplementation(async key => key === service.localCacheKey(owner) ? durable : null);
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(durable); });
      const newer = { ...snapshot, savedAt: '2025-01-15T12:01:00.000Z' };
      localStorage.setItem(service.legacyLocalStorageKey(owner), JSON.stringify(newer));

      expect(await service.restoreLocalSnapshot(owner, makeNormalizeContext())).toMatchObject({
        savedAt: newer.savedAt,
      });
      expect(service.getFocusCloseJournals(owner).map(value => value.operationId)).toEqual([operationId]);
      expect(durable.localFocusCloseJournal).toEqual([entry]);
    });

    it('refuses a conflicting close without replacing the durable snapshot or either stored version', async () => {
      const { snapshot, entry } = terminalState();
      const divergent = { ...entry, record: { ...entry.record, startedAt: '2025-01-15T11:58:00.000Z' } };
      const original = { ...snapshot, localFocusCloseJournal: [entry, divergent] };
      let durable: Record<string, unknown> = original;
      mockGet.mockImplementation(async key => key === service.localCacheKey(owner) ? durable : null);
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(durable); });

      await expect(service.persistImmediateSnapshot(() => snapshot, owner, entry)).resolves.toBe(false);
      expect(durable).toEqual(original);
      expect(localStorage.getItem(service.legacyLocalStorageKey(owner))).toBeNull();
      await service.restoreLocalSnapshot(owner, makeNormalizeContext());
      expect(service.getFocusCloseJournals(owner)).toEqual([]);
      await expect(service.clearFocusCloseJournal(owner, operationId)).resolves.toBe(false);
      expect(durable).toEqual(original);
    });

    it('drops journal metadata from another owner during restore', async () => {
      const { snapshot, entry } = terminalState();
      const foreignEntry = { ...entry, ownerUserId: 'foreign-owner' };
      mockGet.mockImplementation(async key => key === service.localCacheKey(owner)
        ? { ...snapshot, localFocusCloseJournal: [foreignEntry] }
        : null);

      const restored = await service.restoreLocalSnapshot(owner, makeNormalizeContext());

      expect(restored).not.toBeNull();
      expect(service.getFocusCloseJournals(owner)).toEqual([]);
    });
  });

  describe('writer quiescence', () => {
    it('should wait for pending dock writes and block new writes after freeze', async () => {
      const snapshot = makeMinimalSnapshot({
        entries: [makeMinimalEntry({ taskId: 'task-restore', dockedOrder: 1 })],
        savedAt: '2025-01-15T12:34:56.000Z',
      }) as unknown as DockSnapshot;
      const quiescence = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
      let releasePersist!: () => void;
      mockUpdate.mockImplementation((_key: unknown, updater: (value: unknown) => unknown) =>
        new Promise(resolve => {
          releasePersist = () => resolve(updater(undefined));
        }));
      const localStorageBefore = localStorage.getItem(service.legacyLocalStorageKey('restore-owner'));

      service.scheduleLocalPersist(() => snapshot, 'restore-owner', () => 0);
      const preparing = quiescence.prepare('restore-owner');

      await vi.waitFor(() => expect(releasePersist).toBeTypeOf('function'));
      releasePersist();
      const handle = await preparing;

      expect(() => service.scheduleLocalPersist(() => snapshot, 'restore-owner', () => 0))
        .toThrow(/paused writers for owner restore-owner/i);
      expect(() => service.persistImmediateSnapshot(() => snapshot, 'restore-owner'))
        .toThrow(/paused writers for owner restore-owner/i);
      expect(localStorage.getItem(service.legacyLocalStorageKey('restore-owner'))).toBe(localStorageBefore);
      await handle.abortBeforeMutation();
    });

    it('should release a pending writer when scheduled snapshot materialization throws', async () => {
      const quiescence = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
      let materializationAttempted = false;

      service.scheduleLocalPersist(() => {
        materializationAttempted = true;
        throw new Error('snapshot materialization failed');
      }, 'restore-owner', () => 0);

      await vi.waitFor(() => expect(materializationAttempted).toBe(true));
      const handle = await quiescence.prepare('restore-owner');
      await handle.abortBeforeMutation();
      expect(mockSet).not.toHaveBeenCalled();
    });

    it('should release a pending writer when cancel snapshot materialization throws', async () => {
      const quiescence = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });

      service.scheduleLocalPersist(() => {
        throw new Error('snapshot materialization failed');
      }, 'restore-owner', () => 0);

      expect(() => service.cancelPendingPersist()).toThrow('snapshot materialization failed');
      const handle = await quiescence.prepare('restore-owner');
      await handle.abortBeforeMutation();
      expect(mockSet).not.toHaveBeenCalled();
    });

    it('should not promote a dock snapshot after owner restore quiescence is prepared', async () => {
      const snapshot = makeMinimalSnapshot({
        savedAt: '2025-01-15T12:34:56.000Z',
      });
      const key = service.legacyLocalStorageKey('restore-owner');
      const rawSnapshot = JSON.stringify(snapshot);
      localStorage.setItem(key, rawSnapshot);
      const quiescence = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
      const handle = await quiescence.prepare('restore-owner');

      await expect(service.restoreLocalSnapshot('restore-owner', makeNormalizeContext()))
        .rejects.toThrow(/paused writers for owner restore-owner/i);

      expect(mockUpdate).not.toHaveBeenCalled();
      expect(localStorage.getItem(key)).toBe(rawSnapshot);
      await handle.abortBeforeMutation();
    });

    it('should wait for an in-progress dock snapshot promotion before preparing owner restore', async () => {
      const snapshot = makeMinimalSnapshot({
        savedAt: '2025-01-15T12:34:56.000Z',
      });
      localStorage.setItem(
        service.legacyLocalStorageKey('restore-owner'),
        JSON.stringify(snapshot),
      );
      let releasePromotion!: () => void;
      mockUpdate.mockImplementation((_key, apply) => new Promise(resolve => {
        releasePromotion = () => resolve(apply(undefined));
      }));
      const restoring = service.restoreLocalSnapshot('restore-owner', makeNormalizeContext());
      await vi.waitFor(() => expect(releasePromotion).toBeTypeOf('function'));

      const quiescence = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
      let prepared = false;
      const preparing = quiescence.prepare('restore-owner').then(handle => {
        prepared = true;
        return handle;
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(prepared).toBe(false);

      releasePromotion();
      await restoring;
      const handle = await preparing;
      expect(prepared).toBe(true);
      await handle.abortBeforeMutation();
    });
  });

  // ─── isSnapshotNewer ──────────────────────────

  registerDockSnapshotNewerSpecs({
    getService: () => service,
  });

  // ─── normalizeEntry ───────────────────────────

  describe('normalizeEntry', () => {
    const ctx = makeNormalizeContext();

    it('should normalize a valid entry', () => {
      const raw = makeMinimalEntry();
      const result = service.normalizeEntry(raw, ctx);
      expect(result).not.toBeNull();
      expect(result!.taskId).toBe('task-1');
      expect(result!.title).toBe('Test task');
      expect(result!.lane).toBe('combo-select');
      expect(result!.status).toBe('pending_start');
      expect(result!.load).toBe('low');
    });

    it('should return null for null input', () => {
      expect(service.normalizeEntry(null, ctx)).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(service.normalizeEntry('string', ctx)).toBeNull();
      expect(service.normalizeEntry(42, ctx)).toBeNull();
    });

    it('should return null when taskId is missing', () => {
      const raw = makeMinimalEntry();
      delete (raw as Record<string, unknown>).taskId;
      expect(service.normalizeEntry(raw, ctx)).toBeNull();
    });

    it('should return null when taskId is not a string', () => {
      expect(service.normalizeEntry({ taskId: 123 }, ctx)).toBeNull();
    });

    it('should default title to "Untitled task" when missing', () => {
      const raw = makeMinimalEntry({ title: undefined as unknown as string });
      const result = service.normalizeEntry(raw, ctx);
      expect(result!.title).toBe('Untitled task');
    });

    it('should normalize lane "strong" to "combo-select"', () => {
      const raw = makeMinimalEntry({ lane: 'strong' as unknown as 'combo-select' });
      const result = service.normalizeEntry(raw, ctx);
      expect(result!.lane).toBe('combo-select');
    });

    it('should default unknown lane to "backup"', () => {
      const raw = makeMinimalEntry({ lane: 'unknown-zone' as unknown as 'combo-select' });
      const result = service.normalizeEntry(raw, ctx);
      expect(result!.lane).toBe('backup');
    });

    it('should normalize zoneSource to "auto" for unknown values', () => {
      const raw = makeMinimalEntry({ zoneSource: 'unknown' as unknown as 'auto' });
      const result = service.normalizeEntry(raw, ctx);
      expect(result!.zoneSource).toBe('auto');
    });

    it('should normalize load to "low" for unknown values', () => {
      const raw = makeMinimalEntry({ load: 'medium' as unknown as 'low' });
      const result = service.normalizeEntry(raw, ctx);
      expect(result!.load).toBe('low');
    });

    it('should keep "high" load', () => {
      const raw = makeMinimalEntry({ load: 'high' as unknown as 'low' });
      const result = service.normalizeEntry(raw, ctx);
      expect(result!.load).toBe('high');
    });

    it('should normalize unknown status to "pending_start"', () => {
      const raw = makeMinimalEntry({ status: 'invalid' as unknown as 'pending_start' });
      const result = service.normalizeEntry(raw, ctx);
      expect(result!.status).toBe('pending_start');
    });

    it('should preserve valid statuses', () => {
      for (const status of ['focusing', 'suspended_waiting', 'wait_finished', 'stalled', 'completed'] as const) {
        const raw = makeMinimalEntry({ status });
        const result = service.normalizeEntry(raw, ctx);
        expect(result!.status).toBe(status);
      }
    });

    it('should normalize sourceKind to "project-task" for unknown values', () => {
      const raw = makeMinimalEntry({ sourceKind: 'unknown' as unknown as 'project-task' });
      const result = service.normalizeEntry(raw, ctx);
      expect(result!.sourceKind).toBe('project-task');
    });

    it('should normalize sourceKind "dock-created" correctly', () => {
      const raw = makeMinimalEntry({ sourceKind: 'dock-created' as unknown as 'project-task' });
      const result = service.normalizeEntry(raw, ctx);
      expect(result!.sourceKind).toBe('dock-created');
    });

    it('should use ctx.muteWaitTone as snoozeRingMuted default', () => {
      const ctxMuted = makeNormalizeContext({ muteWaitTone: true });
      const raw = makeMinimalEntry();
      delete (raw as Record<string, unknown>).snoozeRingMuted;
      const result = service.normalizeEntry(raw, ctxMuted);
      expect(result!.snoozeRingMuted).toBe(true);
    });

    it('should default dockedOrder to 0 for non-finite value', () => {
      const raw = makeMinimalEntry({ dockedOrder: NaN as unknown as number });
      const result = service.normalizeEntry(raw, ctx);
      expect(result!.dockedOrder).toBe(0);
    });
  });

  // ─── normalizeDailySlot ───────────────────────

  describe('normalizeDailySlot', () => {
    it('should normalize a valid daily slot', () => {
      const raw = {
        id: 'slot-1',
        title: 'Morning routine',
        maxDailyCount: 3,
        todayCompletedCount: 1,
        isEnabled: true,
        createdAt: '2025-01-01T00:00:00.000Z',
      };
      const result = service.normalizeDailySlot(raw);
      expect(result).not.toBeNull();
      expect(result!.id).toBe('slot-1');
      expect(result!.title).toBe('Morning routine');
      expect(result!.maxDailyCount).toBe(3);
      expect(result!.todayCompletedCount).toBe(1);
      expect(result!.isEnabled).toBe(true);
    });

    it('should return null for null input', () => {
      expect(service.normalizeDailySlot(null)).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(service.normalizeDailySlot('string')).toBeNull();
    });

    it('should return null when id is missing', () => {
      expect(service.normalizeDailySlot({ title: 'test' })).toBeNull();
    });

    it('should return null when id is not a string', () => {
      expect(service.normalizeDailySlot({ id: 123 })).toBeNull();
    });

    it('should default title to "Untitled daily task"', () => {
      const result = service.normalizeDailySlot({ id: 'slot-1' });
      expect(result!.title).toBe('Untitled daily task');
    });

    it('should default maxDailyCount to 1 for non-finite values', () => {
      const result = service.normalizeDailySlot({ id: 'slot-1', maxDailyCount: NaN });
      expect(result!.maxDailyCount).toBe(1);
    });

    it('should enforce minimum maxDailyCount of 1', () => {
      const result = service.normalizeDailySlot({ id: 'slot-1', maxDailyCount: 0 });
      expect(result!.maxDailyCount).toBe(1);
    });

    it('should floor maxDailyCount', () => {
      const result = service.normalizeDailySlot({ id: 'slot-1', maxDailyCount: 2.7 });
      expect(result!.maxDailyCount).toBe(2);
    });

    it('should default todayCompletedCount to 0', () => {
      const result = service.normalizeDailySlot({ id: 'slot-1' });
      expect(result!.todayCompletedCount).toBe(0);
    });

    it('should clamp todayCompletedCount to 0', () => {
      const result = service.normalizeDailySlot({ id: 'slot-1', todayCompletedCount: -5 });
      expect(result!.todayCompletedCount).toBe(0);
    });

    it('should default isEnabled to true when not explicitly false', () => {
      const result = service.normalizeDailySlot({ id: 'slot-1' });
      expect(result!.isEnabled).toBe(true);
    });

    it('should set isEnabled to false when explicitly false', () => {
      const result = service.normalizeDailySlot({ id: 'slot-1', isEnabled: false });
      expect(result!.isEnabled).toBe(false);
    });

    it('should default createdAt to a valid ISO string', () => {
      const result = service.normalizeDailySlot({ id: 'slot-1' });
      expect(result!.createdAt).toBeTruthy();
      expect(Date.parse(result!.createdAt)).not.toBeNaN();
    });
  });

  // ─── normalizeSnapshot ────────────────────────

  describe('normalizeSnapshot', () => {
    const ctx = makeNormalizeContext();

    it('should return null for null input', () => {
      expect(service.normalizeSnapshot(null, ctx)).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(service.normalizeSnapshot('string', ctx)).toBeNull();
      expect(service.normalizeSnapshot(42, ctx)).toBeNull();
    });

    it('should return null for unsupported version', () => {
      expect(service.normalizeSnapshot({ version: 1 }, ctx)).toBeNull();
      expect(service.normalizeSnapshot({ version: 99 }, ctx)).toBeNull();
    });

    it('should return null for missing version', () => {
      expect(service.normalizeSnapshot({ entries: [] }, ctx)).toBeNull();
    });

    it('should normalize supported versions (2-7)', () => {
      for (const v of [2, 3, 4, 5, 6, 7]) {
        const raw = makeMinimalSnapshot({ version: v });
        const result = service.normalizeSnapshot(raw, ctx);
        expect(result).not.toBeNull();
        expect(result!.version).toBe(7); // always upgraded to 7
      }
    });

    it('should normalize a valid snapshot', () => {
      const raw = makeMinimalSnapshot({
        entries: [makeMinimalEntry()],
      });
      const result = service.normalizeSnapshot(raw, ctx);
      expect(result).not.toBeNull();
      expect(result!.entries).toHaveLength(1);
      expect(result!.entries[0].taskId).toBe('task-1');
    });

    it('should filter out invalid entries', () => {
      const raw = makeMinimalSnapshot({
        entries: [
          makeMinimalEntry(),
          null,
          { noTaskId: true },
          makeMinimalEntry({ taskId: 'task-2' }),
        ],
      });
      const result = service.normalizeSnapshot(raw, ctx);
      expect(result).not.toBeNull();
      expect(result!.entries).toHaveLength(2);
    });

    it('should default isDockExpanded to false when undefined', () => {
      const raw = makeMinimalSnapshot();
      delete (raw as Record<string, unknown>).isDockExpanded;
      const result = service.normalizeSnapshot(raw, ctx);
      expect(result!.isDockExpanded).toBe(false);
    });

    it('should default dailyResetDate to todayDateKey', () => {
      const raw = makeMinimalSnapshot();
      delete (raw as Record<string, unknown>).dailyResetDate;
      const result = service.normalizeSnapshot(raw, ctx);
      expect(result!.dailyResetDate).toBe('2025-01-15');
    });

    it('should preserve valid savedAt', () => {
      const raw = makeMinimalSnapshot({ savedAt: '2025-06-01T00:00:00.000Z' });
      const result = service.normalizeSnapshot(raw, ctx);
      expect(result!.savedAt).toBe('2025-06-01T00:00:00.000Z');
    });

    it('should normalize dailySlots', () => {
      const raw = makeMinimalSnapshot({
        dailySlots: [
          { id: 'ds-1', title: 'Slot 1' },
          null,
          { id: 'ds-2' },
        ],
      });
      const result = service.normalizeSnapshot(raw, ctx);
      expect(result!.dailySlots).toHaveLength(2);
    });

    it('should default entries to empty array when not an array', () => {
      const raw = makeMinimalSnapshot({ entries: 'not-an-array' });
      const result = service.normalizeSnapshot(raw, ctx);
      expect(result!.entries).toEqual([]);
    });

    it('should normalize suspendChainRootTaskId', () => {
      const raw = makeMinimalSnapshot({ suspendChainRootTaskId: 123 });
      const result = service.normalizeSnapshot(raw, ctx);
      expect(result!.suspendChainRootTaskId).toBeNull();
    });

    it('should preserve valid suspendChainRootTaskId', () => {
      const raw = makeMinimalSnapshot({ suspendChainRootTaskId: 'root-task-1' });
      const result = service.normalizeSnapshot(raw, ctx);
      expect(result!.suspendChainRootTaskId).toBe('root-task-1');
    });
  });

  describe('restoreLocalSnapshot', () => {
    const operationId = '00000000-0000-4000-8000-000000000011';

    it('restores the original queue operation from the matching local snapshot only', async () => {
      const owner = 'owner-focus';
      const input = makeMinimalSnapshot() as unknown as DockSnapshot;
      const snapshot = { ...input, session: { ...input.session, focusSessionId: 'local-focus-session' } };
      let durable = snapshot;
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(structuredClone(durable)); });
      mockGet.mockImplementation(async key => key === service.localCacheKey(owner) ? durable : undefined);

      await service.recordQueuedSnapshot(owner, snapshot, operationId);
      const restored = await service.restoreLocalSnapshot(owner, makeNormalizeContext());
      expect(restored).not.toBeNull();
      expect(service.getRestoredQueueOperation(owner, restored!)).toBe(operationId);
      expect(service.getRestoredQueueOperation('another-owner', restored!)).toBeUndefined();
      expect(restored).not.toHaveProperty('localQueueReceipt');
    });

    it('restores terminal edits saved before enqueue and retires the marker after exact handoff', async () => {
      const owner = 'owner-focus';
      const fixture = makeMinimalSnapshot({ focusMode: false, savedAt: '2026-12-28T00:00:00.000Z' }) as unknown as DockSnapshot;
      const started = Date.parse(fixture.savedAt) - 60_000;
      const snapshot = { ...fixture, muteWaitTone: true, session: { ...fixture.session,
        focusSessionId: 'terminal-session', focusSessionStartedAt: started, focusSessionEndedAt: started + 30_000 } };
      let durable: unknown;
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(structuredClone(durable)); });
      mockGet.mockImplementation(async key => key === service.localCacheKey(owner) ? durable : undefined);
      service.scheduleLocalPersist(() => snapshot, owner, () => 0, true);
      await vi.waitFor(() => expect(durable).toHaveProperty('localPendingTerminalPush'));

      const restored = await service.restoreLocalSnapshot(owner, makeNormalizeContext());
      expect(restored?.muteWaitTone).toBe(true);
      expect(service.requiresRestoredTerminalPush(owner, restored!)).toBe(true);
      expect(service.requiresRestoredTerminalPush('other-owner', restored!)).toBe(false);
      const terminal = new Date(snapshot.session.focusSessionEndedAt!).toISOString();
      const original = { ownerUserId: owner, sessionId: snapshot.session.focusSessionId!, operationId,
        record: { id: snapshot.session.focusSessionId!, userId: owner, snapshot, updatedAt: snapshot.savedAt,
          startedAt: new Date(started).toISOString(), endedAt: terminal } };
      expect(await service.reserveTerminalPushJournal(owner, original)).toEqual(original);
      const afterRestart = await service.restoreLocalSnapshot(owner, makeNormalizeContext());
      expect(service.requiresRestoredTerminalPush(owner, afterRestart!)).toBe(true);
      expect(await service.reserveTerminalPushJournal(owner, { ...original, operationId: crypto.randomUUID() })).toEqual(original);
      expect(service.getFocusCloseJournals(owner)).toEqual([original]);
      await service.recordQueuedSnapshot(owner, snapshot, operationId);
      const settled = await service.restoreLocalSnapshot(owner, makeNormalizeContext());
      expect(durable).not.toHaveProperty('localPendingTerminalPush');
      expect(service.getRestoredQueueOperation(owner, settled!)).toBe(operationId);
      expect(service.requiresRestoredTerminalPush(owner, settled!)).toBe(false);
    });

    it('does not attach a queue operation to an independently edited snapshot', async () => {
      const owner = 'owner-focus';
      const input = makeMinimalSnapshot() as unknown as DockSnapshot;
      const snapshot = { ...input, session: { ...input.session, focusSessionId: 'local-focus-session' } };
      const edited = { ...snapshot, session: { ...snapshot.session, mainTaskId: 'newer-main' } };
      let durable = edited;
      mockUpdate.mockImplementation(async (_key, apply) => { durable = apply(durable); });
      await service.recordQueuedSnapshot(owner, snapshot, operationId);

      expect(durable).toBe(edited);
      expect(durable).not.toHaveProperty('localQueueReceipt');
    });
    const ctx = makeNormalizeContext();

    it('should prefer a newer legacy snapshot over an older persisted IDB snapshot', async () => {
      mockGet.mockResolvedValue(
        makeMinimalSnapshot({
          focusMode: true,
          session: {
            firstDragIntervened: false,
            focusBlurOn: true,
            focusScrimOn: true,
            mainTaskId: null,
            comboSelectIds: [],
            backupIds: [],
          },
          savedAt: '2025-01-15T10:00:00.000Z',
        }),
      );
      localStorage.setItem(
        service.legacyLocalStorageKey('user-1'),
        JSON.stringify(
          makeMinimalSnapshot({
            focusMode: false,
            session: {
              firstDragIntervened: false,
              focusBlurOn: false,
              focusScrimOn: false,
              mainTaskId: null,
              comboSelectIds: [],
              backupIds: [],
            },
            savedAt: '2025-01-15T10:05:00.000Z',
          }),
        ),
      );

      const restored = await service.restoreLocalSnapshot('user-1', ctx);

      expect(restored?.focusMode).toBe(false);
      expect(restored?.session.focusScrimOn).toBe(false);
      expect(localStorage.getItem(service.legacyLocalStorageKey('user-1'))).toBeNull();
    });

    it('should retain the legacy source when owner IndexedDB promotion fails', async () => {
      const snapshot = makeMinimalSnapshot({
        focusMode: true,
        savedAt: '2025-01-15T12:34:56.000Z',
      });
      const key = service.legacyLocalStorageKey('user-1');
      const rawSnapshot = JSON.stringify(snapshot);
      localStorage.setItem(key, rawSnapshot);
      mockUpdate.mockRejectedValue(new Error('idb unavailable'));

      const restored = await service.restoreLocalSnapshot('user-1', ctx);

      expect(restored?.focusMode).toBe(true);
      expect(localStorage.getItem(key)).toBe(rawSnapshot);
      expect(mockDel).not.toHaveBeenCalled();
    });

    it('should migrate legacy anonymous IDB snapshot into local-user bucket on restore', async () => {
      const anonymousSnapshot = makeMinimalSnapshot({
        focusMode: true,
        savedAt: '2025-01-15T11:00:00.000Z',
      });
      mockGet.mockImplementation(async (key: string) => {
        if (key === service.localCacheKey(null)) {
          return anonymousSnapshot;
        }

        return null;
      });

      const restored = await service.restoreLocalSnapshot('local-user', ctx);

      expect(restored?.focusMode).toBe(true);
      expect(mockUpdate).toHaveBeenCalledWith(service.localCacheKey('local-user'), expect.any(Function));
      await expect(mockUpdate.mock.results[0]?.value).resolves.toMatchObject({ focusMode: true });
      expect(mockDel).toHaveBeenCalledWith(service.localCacheKey(null));
      expect(localStorage.getItem(service.legacyLocalStorageKey('local-user'))).not.toBeNull();
      expect(localStorage.getItem(service.legacyLocalStorageKey(null))).toBeNull();
    });

    it('should prefer a newer anonymous snapshot over an older local-user snapshot during migration', async () => {
      const localUserSnapshot = makeMinimalSnapshot({
        focusMode: false,
        savedAt: '2025-01-15T10:00:00.000Z',
      });
      const anonymousSnapshot = makeMinimalSnapshot({
        focusMode: true,
        savedAt: '2025-01-15T12:00:00.000Z',
      });
      mockGet.mockImplementation(async (key: string) => {
        if (key === service.localCacheKey('local-user')) {
          return localUserSnapshot;
        }

        if (key === service.localCacheKey(null)) {
          return anonymousSnapshot;
        }

        return null;
      });

      const restored = await service.restoreLocalSnapshot('local-user', ctx);

      expect(restored?.focusMode).toBe(true);
      expect(mockUpdate).toHaveBeenCalledWith(service.localCacheKey('local-user'), expect.any(Function));
      await expect(mockUpdate.mock.results[0]?.value).resolves.toMatchObject({ focusMode: true });
      expect(mockDel).toHaveBeenCalledWith(service.localCacheKey(null));
    });

    it('should keep a newer local-user snapshot and clean up stale anonymous fallback bucket', async () => {
      const localUserSnapshot = makeMinimalSnapshot({
        focusMode: true,
        savedAt: '2025-01-15T12:00:00.000Z',
      });
      const anonymousSnapshot = makeMinimalSnapshot({
        focusMode: false,
        savedAt: '2025-01-15T10:00:00.000Z',
      });
      mockGet.mockImplementation(async (key: string) => {
        if (key === service.localCacheKey('local-user')) {
          return localUserSnapshot;
        }

        if (key === service.localCacheKey(null)) {
          return anonymousSnapshot;
        }

        return null;
      });

      const restored = await service.restoreLocalSnapshot('local-user', ctx);

      expect(restored?.focusMode).toBe(true);
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockDel).toHaveBeenCalledWith(service.localCacheKey(null));
    });

    it('should migrate legacy anonymous localStorage snapshot into local-user bucket on restore', async () => {
      mockGet.mockResolvedValue(null);
      localStorage.setItem(
        service.legacyLocalStorageKey(null),
        JSON.stringify(
          makeMinimalSnapshot({
            focusMode: true,
            savedAt: '2025-01-15T12:00:00.000Z',
          }),
        ),
      );

      const restored = await service.restoreLocalSnapshot('local-user', ctx);

      expect(restored?.focusMode).toBe(true);
      expect(mockUpdate).toHaveBeenCalledWith(service.localCacheKey('local-user'), expect.any(Function));
      await expect(mockUpdate.mock.results[0]?.value).resolves.toMatchObject({ focusMode: true });
      expect(mockDel).toHaveBeenCalledWith(service.localCacheKey(null));
      expect(localStorage.getItem(service.legacyLocalStorageKey('local-user'))).not.toBeNull();
      expect(localStorage.getItem(service.legacyLocalStorageKey(null))).toBeNull();
    });
  });

  // ─── normalizePendingDecision ─────────────────

  describe('normalizePendingDecision', () => {
    it('should return null for null input', () => {
      expect(service.normalizePendingDecision(null)).toBeNull();
    });

    it('should return null when rootTaskId is missing', () => {
      expect(service.normalizePendingDecision({ candidateGroups: [] })).toBeNull();
    });

    it('should return null when candidateGroups are empty and reason is not tight-blank', () => {
      expect(service.normalizePendingDecision({
        rootTaskId: 'root-1',
        candidateGroups: [],
      })).toBeNull();
    });

    it('should normalize valid pending decision', () => {
      const raw = {
        rootTaskId: 'root-1',
        rootRemainingMinutes: 10,
        candidateGroups: [{ type: 'homologous-advancement', taskIds: ['t1', 't2'] }],
        reason: 'Test reason',
      };
      const result = service.normalizePendingDecision(raw);
      expect(result).not.toBeNull();
      expect(result!.rootTaskId).toBe('root-1');
      expect(result!.candidateGroups).toHaveLength(1);
    });

    it('should allow tight-blank reason with empty groups', () => {
      const raw = {
        rootTaskId: 'root-1',
        candidateGroups: [],
        reason: 'tight-blank explanation',
      };
      const result = service.normalizePendingDecision(raw);
      expect(result).not.toBeNull();
    });
  });

  // ─── normalizeRuleDecision ────────────────────

  describe('normalizeRuleDecision', () => {
    it('should return null for null input', () => {
      expect(service.normalizeRuleDecision(null)).toBeNull();
    });

    it('should return null when type is missing', () => {
      expect(service.normalizeRuleDecision({ reason: 'test' })).toBeNull();
    });

    it('should normalize valid rule decision', () => {
      const raw = {
        type: 'completion_followup',
        reason: 'Test reason',
        recommendedTaskIds: ['t1'],
        createdAt: '2025-01-15T10:00:00.000Z',
      };
      const result = service.normalizeRuleDecision(raw);
      expect(result).not.toBeNull();
      expect(result!.type).toBe('completion_followup');
      expect(result!.recommendedTaskIds).toEqual(['t1']);
    });

    it('should default reason when missing', () => {
      const raw = { type: 'idle_promote' };
      const result = service.normalizeRuleDecision(raw);
      expect(result).not.toBeNull();
      expect(result!.reason).toBe('规则引擎已完成调度');
    });

    it('should default recommendedTaskIds to empty array', () => {
      const raw = { type: 'idle_promote' };
      const result = service.normalizeRuleDecision(raw);
      expect(result!.recommendedTaskIds).toEqual([]);
    });
  });

  // ─── recoverLegacyExternalDragDefaultBackup ───

  describe('recoverLegacyExternalDragDefaultBackup', () => {
    it('should return same array reference when no entries match', () => {
      const entries = [
        { taskId: 't1', lane: 'combo-select', zoneSource: 'auto', sourceKind: 'project-task' },
      ] as DockEntry[];
      const result = service.recoverLegacyExternalDragDefaultBackup(entries);
      expect(result).toBe(entries); // same reference = no change
    });

    it('should migrate legacy manual combo entries from external drag sources', () => {
      const entries = [
        {
          taskId: 't1',
          lane: 'combo-select',
          zoneSource: 'manual',
          sourceKind: 'project-task',
          sourceSection: 'text',
          relationReason: null,
        },
      ] as unknown as DockEntry[];
      const result = service.recoverLegacyExternalDragDefaultBackup(entries);
      expect(result[0].lane).toBe('backup');
      expect(result[0].relationReason).toBe('manual:default-backup');
      expect(result[0].relationScore).toBe(20);
    });

    it('should migrate entries with "flow" sourceSection', () => {
      const entries = [
        {
          taskId: 't1',
          lane: 'combo-select',
          zoneSource: 'manual',
          sourceKind: 'project-task',
          sourceSection: 'flow',
          relationReason: 'manual:combo-select',
        },
      ] as unknown as DockEntry[];
      const result = service.recoverLegacyExternalDragDefaultBackup(entries);
      expect(result[0].lane).toBe('backup');
    });

    it('should not migrate non-external-drag entries', () => {
      const entries = [
        {
          taskId: 't1',
          lane: 'combo-select',
          zoneSource: 'manual',
          sourceKind: 'project-task',
          sourceSection: 'dock-create',
          relationReason: null,
        },
      ] as unknown as DockEntry[];
      const result = service.recoverLegacyExternalDragDefaultBackup(entries);
      expect(result).toBe(entries);
    });
  });

  // ─── cancelPendingPersist ─────────────────────

  registerDockSnapshotPendingPersistSpecs({
    getService: () => service,
    makeMinimalSnapshot,
    mockSet: () => mockSet,
  });
});

// ─── Standalone normalizeNullableNumber ─────

registerNormalizeNullableNumberSpecs();
