import { describe, expect, it, vi } from 'vitest';
import type { DeadLetterItem, FocusSessionPayload } from './action-queue.types';
import type { FocusSessionRecord } from '../models/parking-dock';
import { QueueBackupService, QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import {
  focusRecoveryComparisonSignature,
  isEquivalentFocusConflictRecoveryAction,
  isValidFocusConflictLocalReplacement,
  payloadBoundFocusConflictReplacementOperationId,
} from './focus-conflict-archive.helpers';

export function focusConflictItem(owner = 'user-1', suffix = 'one'): DeadLetterItem {
  const record: FocusSessionRecord = {
    id: `focus-${suffix}`, userId: owner, startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null, updatedAt: '2026-01-01T00:00:03.000Z',
    snapshot: { version: 6, savedAt: '2026-01-01T00:00:03.000Z', entries: [],
      focusMode: true, isDockExpanded: true, muteWaitTone: false,
      session: { firstDragIntervened: true, focusBlurOn: true, focusScrimOn: true,
        mainTaskId: null, comboSelectIds: [], backupIds: [] },
      dailySlots: [], suspendChainRootTaskId: null, suspendRecommendationLocked: false,
      pendingDecision: null, lastRuleDecision: null, dailyResetDate: '2026-01-01' },
  };
  return { action: { id: `action-${suffix}`, operationId: `operation-${suffix}`,
    type: 'update', entityType: 'focus-session', entityId: record.id,
    payload: { record, sourceUserId: owner }, timestamp: 1, retryCount: 1, syncState: 'dead_letter',
    lastError: 'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理' },
    failedAt: '2026-01-01T00:01:00.000Z', reason: 'remote-newer' };
}

export function focusRemoteEvidence(item: DeadLetterItem) {
  const record = structuredClone((item.action.payload as FocusSessionPayload).record);
  record.updatedAt = '2026-01-01T00:02:00.000Z';
  record.snapshot.savedAt = record.updatedAt;
  return { record, readAt: '2026-01-01T00:03:00.000Z' };
}

type DockEntry = FocusSessionRecord['snapshot']['entries'][number];

function comparisonDockEntry(taskId: string, dockedOrder: number): DockEntry {
  return {
    taskId,
    title: `Task ${taskId}`,
    sourceProjectId: null,
    status: 'pending_start',
    load: 'high',
    expectedMinutes: null,
    waitMinutes: null,
    waitStartedAt: null,
    lane: 'combo-select',
    zoneSource: 'auto',
    isMain: dockedOrder === 1,
    dockedOrder,
    detail: '',
    sourceKind: 'project-task',
    systemSelected: false,
    recommendedScore: null,
  };
}

function comparisonFocusItem(): DeadLetterItem {
  const item = focusConflictItem('user-1', 'comparison');
  item.action.id = crypto.randomUUID();
  item.action.operationId = crypto.randomUUID();
  const payload = item.action.payload as FocusSessionPayload;
  payload.record.snapshot.entries = [
    comparisonDockEntry('task-1', 1),
    comparisonDockEntry('task-2', 2),
  ];
  return item;
}

function replacementPayload(
  item: DeadLetterItem,
  withOptionalUndefinedFields: boolean,
): FocusSessionPayload {
  const payload = structuredClone(item.action.payload as FocusSessionPayload);
  payload.record.updatedAt = '2026-01-01T00:02:00.001Z';
  payload.record.snapshot.savedAt = payload.record.updatedAt;
  payload.record.endedAt = null;
  if (withOptionalUndefinedFields) {
    const entries = payload.record.snapshot.entries as unknown as Array<Record<string, unknown>>;
    entries[0]!.manualOrder = undefined;
    entries[0]!.inlineArchiveStatus = undefined;
    entries[1]!.manualOrder = undefined;
  }
  return payload;
}

async function rawRecord(id: string): Promise<unknown> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const request = tx.objectStore(QUEUE_BACKUP_STORE_NAME).get(id);
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export function registerQueueBackupFocusConflictArchiveSpecs(getService: () => QueueBackupService): void {
  describe('durable owner-scoped Focus conflict archive', () => {
    it('moves the exact local operation into a durable archive in the same transaction', async () => {
      const service = getService(); const item = focusConflictItem(); const other = focusConflictItem('user-1', 'two');
      await service.backupDeadLetters([item, other], 'user-1');
      const result = await service.archiveFocusConflict('user-1', item, focusRemoteEvidence(item));
      expect(result.status).toBe('archived');
      await expect(service.restoreDeadLetters('user-1')).resolves.toEqual([other]);
      const archives = await service.restoreFocusConflictArchives('user-1');
      expect(archives).toHaveLength(1);
      expect(archives?.[0]).toMatchObject({ ownerUserId: 'user-1', decision: 'keep-remote-preserve-local',
        item, remoteEvidence: focusRemoteEvidence(item), actionDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) });
      expect(archives?.[0].archiveId).toMatch(/^[a-f0-9-]{36}$/);
      expect(await rawRecord(service.getFocusConflictArchiveRecordId('user-1'))).toBeDefined();
      await expect(service.restoreFocusConflictArchives('user-2')).resolves.toEqual([]);
    });

    it('retains the source when an archive write fails', async () => {
      const service = getService(); const item = focusConflictItem(); await service.backupDeadLetters([item], 'user-1');
      const original = IDBObjectStore.prototype.put;
      const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, value, ...args) {
        if ((value as { kind?: string }).kind === 'focus-conflict-archive') throw new Error('quota');
        return original.apply(this, [value, ...args]);
      });
      const result = await service.archiveFocusConflict('user-1', item, focusRemoteEvidence(item));
      put.mockRestore();
      expect(result.status).toBe('storage-failed');
      await expect(service.restoreDeadLetters('user-1')).resolves.toEqual([item]);
      await expect(service.restoreFocusConflictArchives('user-1')).resolves.toEqual([]);
    });

    it('does not consume a record with a different payload under the same operation identity', async () => {
      const service = getService(); const item = focusConflictItem(); await service.backupDeadLetters([item], 'user-1');
      const changed = structuredClone(item); (changed.action.payload as FocusSessionPayload).record.snapshot.focusMode = false;
      expect((await service.archiveFocusConflict('user-1', changed, focusRemoteEvidence(changed))).status).toBe('rejected');
      await expect(service.restoreDeadLetters('user-1')).resolves.toEqual([item]);
      await expect(service.restoreFocusConflictArchives('user-1')).resolves.toEqual([]);
    });

    it('serializes two tabs archiving the same identity idempotently', async () => {
      const service = getService(); const item = focusConflictItem(); await service.backupDeadLetters([item], 'user-1');
      const results = await Promise.all([1, 2].map(() => service.archiveFocusConflict('user-1', item, focusRemoteEvidence(item))));
      expect(results.map(value => value.status).sort()).toEqual(['already-archived', 'archived']);
      expect(await service.restoreFocusConflictArchives('user-1')).toHaveLength(1);
      await expect(service.restoreDeadLetters('user-1')).resolves.toEqual([]);
    });

    it('preserves independent concurrent archive entries', async () => {
      const service = getService(); const one = focusConflictItem(); const two = focusConflictItem('user-1', 'two');
      await service.backupDeadLetters([one, two], 'user-1');
      const results = await Promise.all([one, two].map(item => service.archiveFocusConflict('user-1', item, focusRemoteEvidence(item))));
      expect(results.every(result => result.status === 'archived')).toBe(true);
      expect(await service.restoreFocusConflictArchives('user-1')).toHaveLength(2);
      await expect(service.restoreDeadLetters('user-1')).resolves.toEqual([]);
    });

    it('refuses another owner or session as comparison evidence', async () => {
      const service = getService(); const item = focusConflictItem(); await service.backupDeadLetters([item], 'user-1');
      for (const remote of [focusRemoteEvidence(focusConflictItem('user-2')), focusRemoteEvidence(focusConflictItem('user-1', 'other'))]) {
        expect((await service.archiveFocusConflict('user-1', item, remote)).status).toBe('rejected');
      }
      await expect(service.restoreDeadLetters('user-1')).resolves.toEqual([item]);
    });

    it('refuses a lost owner fence without changing any durable source', async () => {
      const service = getService(); const item = focusConflictItem(); await service.backupDeadLetters([item], 'user-1');
      expect((await service.archiveFocusConflict('user-1', item, focusRemoteEvidence(item), () => false)).status).toBe('owner-stale');
      await expect(service.restoreDeadLetters('user-1')).resolves.toEqual([item]);
    });

    it('prevents stale full-snapshot backup from reviving an archived operation', async () => {
      const service = getService(); const item = focusConflictItem(); await service.backupDeadLetters([item], 'user-1');
      await service.archiveFocusConflict('user-1', item, focusRemoteEvidence(item));
      await expect(service.backupDeadLetters([item], 'user-1')).resolves.toBe(true);
      await expect(service.restoreDeadLetters('user-1')).resolves.toEqual([]);
      await expect(service.filterArchivedFocusConflictDeadLetters('user-1', [item])).resolves.toEqual([]);
    });

    it('retains evidence of an identity collision instead of hiding different content', async () => {
      const service = getService(); const item = focusConflictItem(); await service.backupDeadLetters([item], 'user-1');
      await service.archiveFocusConflict('user-1', item, focusRemoteEvidence(item));
      const changed = structuredClone(item); (changed.action.payload as FocusSessionPayload).record.snapshot.focusMode = false;
      const incoming = structuredClone(changed);
      const archiveBefore = await rawRecord(service.getFocusConflictArchiveRecordId('user-1'));
      // A different payload under the same identity cannot become replayable.
      // null is the caller's existing HOLD contract; neither source is modified.
      await expect(service.filterArchivedFocusConflictDeadLetters('user-1', [changed])).resolves.toBeNull();
      expect(changed).toEqual(incoming);
      expect(await service.archiveFocusConflict('user-1', changed, focusRemoteEvidence(changed)))
        .toEqual({ status: 'rejected', reason: 'identity-conflict' });
      expect(await rawRecord(service.getFocusConflictArchiveRecordId('user-1'))).toEqual(archiveBefore);
      expect(changed).toEqual(incoming);
    });

    describe('Focus recovery comparison normalization', () => {
      it('omits object undefined fields for wire comparison without changing exact canonicalization', () => {
        const omitted = { entries: [{ taskId: 'task-1' }, { taskId: 'task-2' }] };
        const explicit = {
          entries: [
            { taskId: 'task-1', manualOrder: undefined, inlineArchiveStatus: undefined },
            { taskId: 'task-2', manualOrder: undefined },
          ],
        };
        const before = structuredClone(explicit);

        expect(focusRecoveryComparisonSignature(explicit))
          .toBe(focusRecoveryComparisonSignature(omitted));
        expect(canonicalizePersistedValue(explicit))
          .not.toBe(canonicalizePersistedValue(omitted));
        expect(focusRecoveryComparisonSignature({ optional: null }))
          .not.toBe(focusRecoveryComparisonSignature({ optional: undefined }));
        expect(explicit).toEqual(before);
      });

      it('matches full Focus action metadata variants without weakening exact persisted identity', () => {
        const item = comparisonFocusItem();
        const durableAction = item.action;
        const memoryAction = {
          ...structuredClone(durableAction),
          retryQueueSupersessions: undefined,
          payload: replacementPayload(item, true),
        };
        const before = structuredClone(memoryAction);

        expect(focusRecoveryComparisonSignature(memoryAction))
          .toBe(focusRecoveryComparisonSignature({
            ...durableAction,
            payload: replacementPayload(item, false),
          }));
        expect(canonicalizePersistedValue(memoryAction))
          .not.toBe(canonicalizePersistedValue({
            ...durableAction,
            payload: replacementPayload(item, false),
          }));
        expect(memoryAction).toEqual(before);
      });

      it('accepts wire-equivalent optional snapshot omissions in replacement and recovery equivalence checks', () => {
        const item = comparisonFocusItem();
        const before = structuredClone(item);
        const remote = focusRemoteEvidence(item);
        const payload = replacementPayload(item, true);
        const replacement = {
          kind: 'apply-local-as-new-operation' as const,
          operationId: payloadBoundFocusConflictReplacementOperationId(item, payload),
          payload,
          createdAt: '2026-01-01T00:02:01.000Z',
        };
        const equivalentAction = {
          ...item.action,
          id: crypto.randomUUID(),
          operationId: crypto.randomUUID(),
          payload,
        };

        expect(isValidFocusConflictLocalReplacement('user-1', item, remote, replacement)).toBe(true);
        expect(isEquivalentFocusConflictRecoveryAction('user-1', item, equivalentAction)).toBe(true);
        expect(item).toEqual(before);
      });

      it('rejects actual snapshot content and explicit-null differences', () => {
        const item = comparisonFocusItem();
        const remote = focusRemoteEvidence(item);
        const payload = replacementPayload(item, true);
        const changedContent = structuredClone(payload);
        changedContent.record.snapshot.entries[0]!.title = 'Changed content';
        const explicitNull = structuredClone(payload);
        (explicitNull.record.snapshot.entries[0] as unknown as Record<string, unknown>).manualOrder = null;

        expect(isEquivalentFocusConflictRecoveryAction('user-1', item, {
          ...item.action,
          id: crypto.randomUUID(),
          operationId: crypto.randomUUID(),
          payload: changedContent,
        })).toBe(false);
        expect(isEquivalentFocusConflictRecoveryAction('user-1', item, {
          ...item.action,
          id: crypto.randomUUID(),
          operationId: crypto.randomUUID(),
          payload: explicitNull,
        })).toBe(false);
        expect(isValidFocusConflictLocalReplacement('user-1', item, remote, {
          kind: 'apply-local-as-new-operation',
          operationId: payloadBoundFocusConflictReplacementOperationId(item, explicitNull),
          payload: explicitNull,
          createdAt: '2026-01-01T00:02:01.000Z',
        })).toBe(false);
      });

      it('keeps payload-bound operation IDs on exact canonical provenance', () => {
        const item = comparisonFocusItem();
        const withoutUndefined = replacementPayload(item, false);
        const withUndefined = replacementPayload(item, true);

        expect(payloadBoundFocusConflictReplacementOperationId(item, withUndefined))
          .not.toBe(payloadBoundFocusConflictReplacementOperationId(item, withoutUndefined));
      });

      it('rejects unsupported arrays, non-finite numbers, cycles, objects and excess depth', () => {
        const sparse: unknown[] = new Array(2);
        sparse[0] = 'value';
        const withUndefinedElement: unknown[] = ['value', undefined];
        const withExtraProperty = Object.assign(['value'], { extra: true });
        const cyclic: Record<string, unknown> = {};
        cyclic['self'] = cyclic;
        const accessor = Object.defineProperty({}, 'value', {
          enumerable: true,
          get: () => 'value',
        });
        const withSymbol = [] as unknown[];
        (withSymbol as unknown as Record<PropertyKey, unknown>)[Symbol('extra')] = true;

        for (const value of [
          sparse,
          withUndefinedElement,
          withExtraProperty,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          cyclic,
          new Date('2026-01-01T00:00:00.000Z'),
          new Map([['key', 'value']]),
          accessor,
          withSymbol,
          new (class Unsupported { value = 1; })(),
        ]) {
          expect(focusRecoveryComparisonSignature(value)).toBeNull();
        }

        let atDepthLimit: Record<string, unknown> = { leaf: true };
        for (let depth = 0; depth < 99; depth += 1) atDepthLimit = { next: atDepthLimit };
        expect(focusRecoveryComparisonSignature(atDepthLimit)).not.toBeNull();
        expect(focusRecoveryComparisonSignature({ next: atDepthLimit })).toBeNull();
      });
    });
  });
}
