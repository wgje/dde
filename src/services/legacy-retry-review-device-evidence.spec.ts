import { describe, expect, it } from 'vitest';
import { buildDataSafetyExportPackage, validateDataSafetyExportPackage } from './data-safety-package';
import {
  buildActionQueueEscapeExportJson,
  parseActionQueueEscapeExportJson,
} from './action-queue-escape-export.helpers';
import {
  LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY,
  LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID,
  appendLegacyRetryReviewDeviceArchive,
  assertLegacyRetryReviewDeviceEnvelope,
  captureLegacyRetryReviewDeviceRecovery,
  exportLegacyRetryReviewDeviceEvidenceJson,
  getLegacyRetryReviewDeviceState,
  ownerScopedLegacyRetryReviewArchiveStorageKey,
  ownerScopedLegacyRetryReviewStorageKey,
  restoreLegacyRetryReviewDeviceEvidence,
} from './legacy-retry-review-backup.helpers';

class MemoryStorage {
  private readonly values = new Map<string, string>();
  get length(): number { return this.values.size; }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null; }
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

function reviewRecord(id = 'review-1') {
  return {
    item: {
      id,
      operationId: `operation-${id}`,
      sourceUserId: 'local-user',
      type: 'task',
      operation: 'upsert',
      data: { id: `task-${id}`, content: 'device-only evidence' },
      retryCount: 1,
      createdAt: 1781539200000,
    },
    reason: 'legacy owner unknown',
    quarantinedAt: '2026-06-16T00:00:00.000Z',
    ownerUserId: LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID,
  };
}

function storageWithUnknown(raw: string): MemoryStorage {
  const storage = new MemoryStorage();
  storage.setItem(
    ownerScopedLegacyRetryReviewStorageKey(LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID),
    raw,
  );
  return storage;
}

function buildPackage(storage: MemoryStorage) {
  const device = captureLegacyRetryReviewDeviceRecovery(storage as unknown as Storage);
  return {
    device,
    pkg: buildDataSafetyExportPackage({
      exportedAt: '2026-12-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      localData: { projects: [], tasks: [], connections: [], syncCursors: [] },
      localState: {
        retryQueue: [],
        actionQueue: [],
        deadLetters: [],
        conflicts: [],
        taskTombstones: {},
        connectionTombstones: [],
        legacyRetryReviewDevice: device,
      },
      syncSnapshot: {
        syncState: { lastSyncTime: null, pendingCount: 0 },
        projectCursors: [],
        queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
      },
    }),
  };
}

describe('legacy RetryQueue inspect-only device evidence', () => {
  it('captures unknown-owner raw bytes verbatim', () => {
    const raw = JSON.stringify([reviewRecord()]);
    const storage = storageWithUnknown(raw);
    const envelope = captureLegacyRetryReviewDeviceRecovery(storage as unknown as Storage);

    expect(envelope.scope).toBe('inspect-only-device');
    expect(envelope.verifiedAbsent).toBe(false);
    expect(envelope.snapshots).toHaveLength(1);
    expect(envelope.snapshots[0]).toMatchObject({
      storageKey: ownerScopedLegacyRetryReviewStorageKey(LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID),
      ownerUserId: LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID,
      state: 'parsed',
      rawValue: raw,
    });
    expect(getLegacyRetryReviewDeviceState(storage as unknown as Storage)).toMatchObject({
      present: true, recordCount: 1, exportable: true, damaged: false,
    });
  });

  it('captures malformed bytes without losing them', () => {
    const raw = '{"broken":';
    const storage = storageWithUnknown(raw);
    const envelope = captureLegacyRetryReviewDeviceRecovery(storage as unknown as Storage);

    expect(envelope.snapshots).toHaveLength(1);
    expect(envelope.snapshots[0].state).toBe('damaged');
    expect(envelope.snapshots[0].rawValue).toBe(raw);
    expect(getLegacyRetryReviewDeviceState(storage as unknown as Storage)).toMatchObject({
      present: true, recordCount: 1, damaged: true, exportable: true,
    });
  });

  it('keeps unknown-owner bytes exportable when the device archive is unreadable', () => {
    const raw = JSON.stringify([reviewRecord('survivor')]);
    const storage = storageWithUnknown(raw);
    storage.setItem(
      LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY,
      '{"schemaVersion":99,"scope":"inspect-only-device","checkedAt":"2026-01-01T00:00:00.000Z"}',
    );

    const envelope = captureLegacyRetryReviewDeviceRecovery(storage as unknown as Storage);
    expect(envelope.coverage).toBe('blocked');
    expect(envelope.snapshots).toHaveLength(1);
    expect(envelope.snapshots[0].rawValue).toBe(raw);
    expect(() => assertLegacyRetryReviewDeviceEnvelope(envelope)).not.toThrow();
    expect(getLegacyRetryReviewDeviceState(storage as unknown as Storage)).toMatchObject({
      present: true, recordCount: 1, archivedEvidenceCount: 0,
      exportable: true, coverage: 'blocked', damaged: false,
    });

    const json = buildActionQueueEscapeExportJson({
      pendingActions: [],
      deadLetterQueue: [],
      frozenState: false,
      freezeReason: null,
      ownerUserId: 'user-1',
      legacyRetryReviewDeviceRecovery: envelope,
    });
    expect(parseActionQueueEscapeExportJson(json, 'user-1').evidence['legacyRetryReviewDeviceRecovery'])
      .toEqual(envelope);
  });

  it('rejects arbitrary storage-key and foreign-owner injection', () => {
    const envelope = captureLegacyRetryReviewDeviceRecovery(
      storageWithUnknown(JSON.stringify([reviewRecord()])) as unknown as Storage,
    );
    expect(() => assertLegacyRetryReviewDeviceEnvelope(envelope)).not.toThrow();
    expect(() => assertLegacyRetryReviewDeviceEnvelope({
      ...envelope,
      snapshots: [{ ...envelope.snapshots[0], storageKey: 'nanoflow.retry-queue.legacy-review.user-1' }],
    })).toThrow(/storageKey/);
    expect(() => assertLegacyRetryReviewDeviceEnvelope({
      ...envelope,
      snapshots: [{ ...envelope.snapshots[0], ownerUserId: 'user-1' }],
    })).toThrow(/ownerUserId/);
    expect(() => assertLegacyRetryReviewDeviceEnvelope({
      ...envelope,
      snapshots: [{ ...envelope.snapshots[0], state: 'parsed', rawValue: '{broken' }],
    })).toThrow(/parsed/);
    expect(() => assertLegacyRetryReviewDeviceEnvelope({
      ...envelope, scope: 'owner',
    })).toThrow(/scope/);
  });

  it('appends device evidence without touching the active unknown quarantine or owner keys', () => {
    const activeRaw = JSON.stringify([reviewRecord('active')]);
    const storage = storageWithUnknown(activeRaw);
    const ownerKey = ownerScopedLegacyRetryReviewStorageKey('user-1');
    const ownerArchiveKey = ownerScopedLegacyRetryReviewArchiveStorageKey('user-1');
    storage.setItem(ownerKey, 'owner-bytes');
    storage.setItem(ownerArchiveKey, 'owner-archive');

    const incoming = captureLegacyRetryReviewDeviceRecovery(
      storageWithUnknown(JSON.stringify([reviewRecord('incoming')])) as unknown as Storage,
    );
    const first = appendLegacyRetryReviewDeviceArchive(incoming, { storage: storage as unknown as Storage });
    const second = appendLegacyRetryReviewDeviceArchive(incoming, { storage: storage as unknown as Storage });

    expect(first.appended).toBe(true);
    expect(second.appended).toBe(false);
    expect(storage.getItem(ownerScopedLegacyRetryReviewStorageKey(LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID))).toBe(activeRaw);
    expect(storage.getItem(ownerKey)).toBe('owner-bytes');
    expect(storage.getItem(ownerArchiveKey)).toBe('owner-archive');
    const merged = captureLegacyRetryReviewDeviceRecovery(storage as unknown as Storage);
    expect(merged.snapshots.map(snapshot => JSON.parse(snapshot.rawValue)[0].item.id)).toEqual(['active', 'incoming']);
  });

  it('restore keeps existing unknown bytes and appends different-source evidence', () => {
    const existingRaw = JSON.stringify([reviewRecord('existing')]);
    const storage = storageWithUnknown(existingRaw);
    const ownerKey = ownerScopedLegacyRetryReviewStorageKey('user-1');
    storage.setItem(ownerKey, 'owner-bytes');
    const incoming = captureLegacyRetryReviewDeviceRecovery(
      storageWithUnknown(JSON.stringify([reviewRecord('incoming')])) as unknown as Storage,
    );

    const result = restoreLegacyRetryReviewDeviceEvidence(incoming, { storage: storage as unknown as Storage });

    expect(result.appended).toBe(true);
    expect(storage.getItem(ownerScopedLegacyRetryReviewStorageKey(LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID))).toBe(existingRaw);
    expect(storage.getItem(ownerKey)).toBe('owner-bytes');
    expect(storage.getItem(LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY)).toContain('incoming');
  });

  it('round-trips a full package without authorizing owner archive or replay', () => {
    const raw = JSON.stringify([reviewRecord('package')]);
    const storage = storageWithUnknown(raw);
    const ownerArchiveKey = ownerScopedLegacyRetryReviewArchiveStorageKey('user-1');
    storage.setItem(ownerArchiveKey, 'owner-archive-sentinel');

    const { pkg, device } = buildPackage(storage);
    expect(validateDataSafetyExportPackage(pkg).valid).toBe(true);
    expect(pkg.localState.legacyRetryReviewDevice).toEqual(device);
    expect(pkg.integrity.tableCounts.legacyRetryReviewDevice).toBe(1);
    expect(pkg.replayPlan.steps).toEqual([]);
    const exported = JSON.parse(exportLegacyRetryReviewDeviceEvidenceJson(storage as unknown as Storage));
    expect(exported.snapshots[0].rawValue).toBe(raw);
    expect(storage.getItem(ownerArchiveKey)).toBe('owner-archive-sentinel');
  });

  it('keeps the device envelope inspect-only in escape exports', () => {
    const device = captureLegacyRetryReviewDeviceRecovery(
      storageWithUnknown(JSON.stringify([reviewRecord('escape')])) as unknown as Storage,
    );
    const json = buildActionQueueEscapeExportJson({
      pendingActions: [],
      deadLetterQueue: [],
      frozenState: false,
      freezeReason: null,
      ownerUserId: 'user-1',
      legacyRetryReviewDeviceRecovery: device,
    });
    const parsed = parseActionQueueEscapeExportJson(json, 'user-1');
    expect(parsed.evidence['legacyRetryReviewDeviceRecovery']).toEqual(device);
    expect(parsed.actions).toEqual([]);
  });

  it('keeps old packages valid when device evidence is absent', () => {
    const oldPackage = buildDataSafetyExportPackage({
      exportedAt: '2026-12-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      localData: { projects: [], tasks: [], connections: [], syncCursors: [] },
      localState: {
        retryQueue: [],
        actionQueue: [],
        deadLetters: [],
        conflicts: [],
        taskTombstones: {},
        connectionTombstones: [],
      },
      syncSnapshot: {
        syncState: { lastSyncTime: null, pendingCount: 0 },
        projectCursors: [],
        queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
      },
    });
    expect(oldPackage.localState.legacyRetryReviewDevice).toBeUndefined();
    expect(validateDataSafetyExportPackage(oldPackage).valid).toBe(true);
  });
});