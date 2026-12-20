import { Injector } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';

import {
  ATTACHMENT_CLEANUP_QUARANTINE_KEY_PREFIX,
  buildAttachmentCleanupQuarantineRecord,
  mergeAttachmentCleanupQuarantineRecords,
  quarantineAttachmentCleanupEvidence,
  readAttachmentCleanupQuarantineEnvelope,
} from './attachment-cleanup-quarantine.helpers';
import {
  AttachmentCleanupOutboxService,
  type AttachmentCleanupStorageClient,
} from './attachment-cleanup-outbox.service';
import {
  readLocalStateRestoreSnapshot,
  restoreLocalStateSnapshot,
} from './data-safety-indexeddb-local-state';
import { createOfflineCommandStore, type OfflineCommandStore } from './sync/offline-command-store';
import type { OfflineSyncCommandEnvelope } from './sync/offline-sync-command-envelope';

const STORE_DB = 'attachment-cleanup-quarantine-roundtrip';
const ownerA = 'roundtrip-owner-a';
const ownerB = 'roundtrip-owner-b';

function cleanupSource(owner: string, checksum: string, sequence = 73) {
  return {
    ownerUserId: owner,
    sourceChecksum: checksum,
    metadata: {
      schemaVersion: 1 as const,
      ownerUserId: owner,
      nextSequence: sequence,
      recordCount: 0,
      legacyEvidenceCount: 0,
      readWindow: {
        startedAt: '2026-12-08T00:00:00.000Z',
        finishedAt: '2026-12-08T00:00:01.000Z',
      },
    },
    entries: [],
  };
}

describe('attachment cleanup quarantine roundtrip', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('restores the exact owner metadata and leaves a second export unchanged', async () => {
    const store = createOfflineCommandStore({ dbName: STORE_DB, indexedDb: indexedDB });
    const source = cleanupSource(ownerA, 'same-owner-checksum');
    const quarantined = await quarantineAttachmentCleanupEvidence(source, store);

    const first = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerA);
    const second = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerA);

    expect(first.quarantine).toEqual([quarantined]);
    expect(second.quarantine).toEqual(first.quarantine);
    expect(readAttachmentCleanupQuarantineEnvelope(first.quarantine[0], ownerA)).toEqual({
      schemaVersion: 1,
      kind: 'attachment-cleanup-inspect-only',
      sourceChecksum: source.sourceChecksum,
      packageOwnerUserId: ownerA,
      metadata: source.metadata,
      entries: [],
    });
    expect(first.commands).toEqual([]);
    expect(second.commands).toEqual([]);
  });

  it('uses owner-scoped keys for equal checksums and keeps both helper records', () => {
    const existing = buildAttachmentCleanupQuarantineRecord(cleanupSource(ownerA, 'shared-checksum'));
    const incoming = buildAttachmentCleanupQuarantineRecord(cleanupSource(ownerB, 'shared-checksum'));
    const merged = mergeAttachmentCleanupQuarantineRecords([existing], [incoming]);

    expect(existing.key).not.toBe(incoming.key);
    expect(existing.key.startsWith(ATTACHMENT_CLEANUP_QUARANTINE_KEY_PREFIX)).toBe(true);
    expect(incoming.key.startsWith(ATTACHMENT_CLEANUP_QUARANTINE_KEY_PREFIX)).toBe(true);
    expect(merged).toEqual(expect.arrayContaining([existing, incoming]));
    expect(readAttachmentCleanupQuarantineEnvelope(
      merged.find(record => record.ownerUserId === ownerA)!,
      ownerA,
    )?.packageOwnerUserId).toBe(ownerA);
    expect(readAttachmentCleanupQuarantineEnvelope(
      merged.find(record => record.ownerUserId === ownerB)!,
      ownerB,
    )?.packageOwnerUserId).toBe(ownerB);
  });

  it('merges legacy same-key records without replacing owner A', () => {
    const legacyKey = ATTACHMENT_CLEANUP_QUARANTINE_KEY_PREFIX + 'legacy-shared-checksum';
    const existing = {
      ...buildAttachmentCleanupQuarantineRecord(cleanupSource(ownerA, 'legacy-shared-checksum')),
      key: legacyKey,
    };
    const incoming = {
      ...buildAttachmentCleanupQuarantineRecord(cleanupSource(ownerB, 'legacy-shared-checksum')),
      key: legacyKey,
    };
    const merged = mergeAttachmentCleanupQuarantineRecords([existing], [incoming]);

    expect(merged).toHaveLength(2);
    expect(merged).toEqual(expect.arrayContaining([existing, incoming]));
    expect(readAttachmentCleanupQuarantineEnvelope(
      merged.find(record => record.ownerUserId === ownerA)!,
      ownerA,
    )?.packageOwnerUserId).toBe(ownerA);
    expect(readAttachmentCleanupQuarantineEnvelope(
      merged.find(record => record.ownerUserId === ownerB)!,
      ownerB,
    )?.packageOwnerUserId).toBe(ownerB);
  });

  it('does not overwrite owner A when owner B stores an equal checksum', async () => {
    const store = createOfflineCommandStore({ dbName: STORE_DB, indexedDb: indexedDB });
    await quarantineAttachmentCleanupEvidence(cleanupSource(ownerA, 'shared-stored-checksum'), store);
    const ownerABefore = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerA);

    await quarantineAttachmentCleanupEvidence(cleanupSource(ownerB, 'shared-stored-checksum'), store);

    const ownerAAfter = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerA);
    const ownerBAfter = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerB);
    expect(ownerAAfter.quarantine).toEqual(ownerABefore.quarantine);
    expect(ownerBAfter.quarantine).toHaveLength(1);
    expect(ownerBAfter.quarantine[0]?.ownerUserId).toBe(ownerB);
    expect(ownerAAfter.commands).toEqual([]);
    expect(ownerAAfter.audits).toEqual([]);
  });

  it('keeps repeated empty metadata exportable without timestamp churn', async () => {
    const store = createOfflineCommandStore({ dbName: STORE_DB, indexedDb: indexedDB });
    const source = cleanupSource(ownerA, 'empty-metadata-checksum', 73);
    const first = await quarantineAttachmentCleanupEvidence(source, store);
    await new Promise(resolve => setTimeout(resolve, 5));
    const second = await quarantineAttachmentCleanupEvidence(source, store);

    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerA);
    expect(second.quarantinedAt).toBe(first.quarantinedAt);
    expect(exported.quarantine).toHaveLength(1);
    expect(exported.quarantine[0]?.quarantinedAt).toBe(first.quarantinedAt);
    expect(readAttachmentCleanupQuarantineEnvelope(exported.quarantine[0], ownerA)).toEqual({
      schemaVersion: 1,
      kind: 'attachment-cleanup-inspect-only',
      sourceChecksum: source.sourceChecksum,
      packageOwnerUserId: ownerA,
      metadata: source.metadata,
      entries: [],
    });
    expect(exported.commands).toEqual([]);
  });

  it('keeps same-owner pending commands and audits enqueued during atomic quarantine reconciliation', async () => {
    const real = createOfflineCommandStore({ dbName: STORE_DB, indexedDb: indexedDB });
    const source = cleanupSource(ownerA, 'pending-race-checksum');
    const existing = await quarantineAttachmentCleanupEvidence(source, real);
    let concurrentWriteInjected = false;

    // Inject a separate command at the real atomic capability boundary. The
    // quarantine operation must not replace a whole-owner snapshot.
    const raceStore = new Proxy(real, {
      get(target, property) {
        if (property === 'quarantineIfAbsentOrEqual' && !concurrentWriteInjected) {
          return async (input: Parameters<NonNullable<OfflineCommandStore['quarantineIfAbsentOrEqual']>>[0]) => {
            concurrentWriteInjected = true;
            await target.commitLocalChange({
              ownerUserId: ownerA,
              projection: {
                ownerUserId: ownerA,
                entityType: 'task',
                entityId: 'task-concurrent',
                value: { id: 'task-concurrent', title: 'pending' },
                version: 1,
                updatedAt: '2026-12-08T00:00:02.000Z',
              },
              command: {
                ownerUserId: ownerA,
                operationId: 'op-concurrent',
                entityType: 'task',
                entityId: 'task-concurrent',
                command: { kind: 'task.update' },
                status: 'pending',
                createdAt: '2026-12-08T00:00:02.000Z',
                updatedAt: '2026-12-08T00:00:02.000Z',
              },
              audit: {
                ownerUserId: ownerA,
                operationId: 'op-concurrent',
                entityType: 'task',
                entityId: 'task-concurrent',
                operation: 'task.update',
                localTimestamp: '2026-12-08T00:00:02.000Z',
              },
            });
            return target.quarantineIfAbsentOrEqual!(input);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const rewritten = await quarantineAttachmentCleanupEvidence(source, raceStore);

    const after = await real.exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerA);
    expect(concurrentWriteInjected).toBe(true);
    expect(after.commands.map(command => command.operationId)).toContain('op-concurrent');
    expect(after.commands.find(command => command.operationId === 'op-concurrent')?.status)
      .toBe('pending');
    expect(after.audits.map(audit => audit.operationId)).toContain('op-concurrent');
    expect(after.projections.map(projection => projection.entityId)).toContain('task-concurrent');
    expect(after.quarantine).toHaveLength(1);
    expect(after.quarantine[0]?.quarantinedAt).toBe(existing.quarantinedAt);
    expect(rewritten.quarantinedAt).toBe(existing.quarantinedAt);
  });
  it('restores the exact quarantine preimage and leaves owner B untouched', async () => {
    const store = createOfflineCommandStore({ indexedDb: indexedDB });
    const ownerAPreimage = await quarantineAttachmentCleanupEvidence(
      cleanupSource(ownerA, 'preimage-owner-a'),
      store,
    );
    const ownerBPreimage = await quarantineAttachmentCleanupEvidence(
      cleanupSource(ownerB, 'preimage-owner-b'),
      store,
    );
    const snapshot = await readLocalStateRestoreSnapshot(ownerA, [], {
      captureOfflineCommandStore: true,
    });

    await quarantineAttachmentCleanupEvidence(cleanupSource(ownerA, 'new-owner-a'), store);
    expect((await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerA)).quarantine)
      .toHaveLength(2);

    await restoreLocalStateSnapshot(ownerA, snapshot);

    const ownerAAfter = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerA);
    const ownerBAfter = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerB);
    expect(ownerAAfter.quarantine).toEqual([ownerAPreimage]);
    expect(ownerBAfter.quarantine).toEqual([ownerBPreimage]);
  });

  it('leaves live cleanup outbox pending records unchanged and never calls Storage remove', async () => {
    const service = Injector.create({ providers: [AttachmentCleanupOutboxService] })
      .get(AttachmentCleanupOutboxService);
    const remove = vi.fn().mockResolvedValue({ data: [], error: null });
    const client = {
      rpc: vi.fn(),
      storage: { from: vi.fn(() => ({ remove })) },
    } as unknown as AttachmentCleanupStorageClient;
    try {
      await service.clearPendingCleanupsForTests();
      await service.enqueuePaths([`${ownerA}/project/task/live.png`], {
        ownerUserId: ownerA,
        operationId: 'live-cleanup-operation',
        createdAt: '2026-12-08T00:00:00.000Z',
      });
      const before = await service.snapshotPendingCleanups(ownerA);

      const store = createOfflineCommandStore({ dbName: STORE_DB, indexedDb: indexedDB });
      await quarantineAttachmentCleanupEvidence(cleanupSource(ownerA, 'live-outbox-checksum'), store);

      const after = await service.snapshotPendingCleanups(ownerA);
      expect(after.records).toEqual(before.records);
      expect(after.legacyRecords).toEqual(before.legacyRecords);
      expect(after.nextSequence).toBe(before.nextSequence);
      expect(client.storage.from).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally {
      await service.clearPendingCleanupsForTests();
      service.ngOnDestroy();
    }
  });
});