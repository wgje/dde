import { describe, expect, it, vi } from 'vitest';
import {
  buildAttachmentCleanupQuarantineRecord,
  mergeAttachmentCleanupQuarantineIntoExport,
  mergeAttachmentCleanupQuarantineRecords,
  quarantineAttachmentCleanupEvidence,
  stripUnverifiedLegacyCleanupEntries,
  type AttachmentCleanupSource,
} from './attachment-cleanup-quarantine.helpers';
import { OFFLINE_COMMAND_STORE_SCHEMA_VERSION, type OfflineCommandStore } from './sync/offline-command-store';

function source(): AttachmentCleanupSource {
  return {
    sourceChecksum: 'original-source-checksum',
    ownerUserId: 'owner-a',
    metadata: {
      schemaVersion: 1, ownerUserId: 'owner-a', nextSequence: 3,
      recordCount: 0, legacyEvidenceCount: 0,
      readWindow: { startedAt: '2026-12-08T00:00:00Z', finishedAt: '2026-12-08T00:00:01Z' },
    },
    entries: [],
  };
}

function legacy(queryOwnerUserId: string) {
  return {
    source: 'unverified-legacy' as const, queryOwnerUserId, ownerUserId: null,
    storageKey: 'legacy-evidence', raw: { path: 'unknown-original-owner/project/task/object.png' },
  };
}

function cleanup(ownerUserId: string, path = `${ownerUserId}/project/task/object.png`) {
  return {
    source: 'cleanup-outbox' as const, ownerUserId, path, operationId: 'original-operation',
    createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z', attemptCount: 0,
  };
}

function emptyExport() {
  return { schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION, ownerUserId: 'owner-a', commands: [], projections: [], audits: [], quarantine: [] };
}

describe('cleanup quarantine owner provenance at the shared restore boundary', () => {
  it('drops unverified legacy bytes before an owner restore adopts cleanup evidence', () => {
    expect(stripUnverifiedLegacyCleanupEntries([cleanup('owner-a'), legacy('owner-a')]))
      .toEqual([expect.objectContaining({ source: 'cleanup-outbox', ownerUserId: 'owner-a' })]);
    expect(stripUnverifiedLegacyCleanupEntries(undefined)).toEqual([]);
  });

  it('rejects metadata from another owner without changing the source evidence', () => {
    const value = source();
    value.metadata = { ...value.metadata!, ownerUserId: 'owner-b' };
    const original = structuredClone(value);
    expect(() => buildAttachmentCleanupQuarantineRecord(value)).toThrow(/owner.*mismatch/i);
    expect(value).toEqual(original);
  });

  it('rejects foreign query-owner legacy evidence even when metadata is omitted', () => {
    const value = { ...source(), metadata: undefined, entries: [legacy('owner-b')] };
    expect(() => buildAttachmentCleanupQuarantineRecord(value)).toThrow(/owner.*mismatch/i);
  });

  it.each([
    cleanup('owner-b'),
    cleanup('owner-a', 'owner-b/project/task/object.png'),
  ])('rejects a cleanup record with mismatched owner/path before any store write', async entry => {
    const value = { ...source(), metadata: undefined, entries: [entry] };
    const quarantine = vi.fn();
    const exportOwner = vi.fn(async () => emptyExport());
    const store = { quarantine, exportOwner } as unknown as OfflineCommandStore;
    await expect(quarantineAttachmentCleanupEvidence(value, store)).rejects.toThrow(/owner.*mismatch/i);
    expect(quarantine).not.toHaveBeenCalled();
  });

  it('applies the same owner gate to the export-merge path and leaves its snapshot untouched', async () => {
    const snapshot = emptyExport();
    const original = structuredClone(snapshot);
    await expect(mergeAttachmentCleanupQuarantineIntoExport(snapshot, {
      ...source(), entries: [legacy('owner-b')],
    })).rejects.toThrow(/owner.*mismatch/i);
    expect(snapshot).toEqual(original);
  });

  it('retains raw legacy bytes without claiming the unknown original entry belongs to this owner', () => {
    const value = { ...source(), metadata: undefined, entries: [legacy('owner-a')] };
    const original = structuredClone(value);
    const record = buildAttachmentCleanupQuarantineRecord(value);
    expect(record.ownerUserId).toBe('owner-a');
    expect(record.raw).toMatchObject({ entries: [legacy('owner-a')] });
    expect(value).toEqual(original);
  });
});

describe('cleanup quarantine source identity is immutable', () => {
  it('rejects changed evidence for an existing owner/checksum instead of replacing it', async () => {
    const value = source();
    const existing = buildAttachmentCleanupQuarantineRecord(value);
    const quarantine = vi.fn();
    const snapshot = { ...emptyExport(), quarantine: [existing] };
    const original = structuredClone(snapshot);
    const store = { quarantine, exportOwner: vi.fn(async () => snapshot),
      quarantineIfAbsentOrEqual: vi.fn(async () => ({ status: 'conflict', existing })),
    } as unknown as OfflineCommandStore;
    await expect(quarantineAttachmentCleanupEvidence({
      ...value, metadata: { ...value.metadata!, nextSequence: 99 },
    }, store)).rejects.toThrow(/evidence.*(collision|mismatch)/i);
    expect(quarantine).not.toHaveBeenCalled();
    expect(snapshot).toEqual(original);
  });

  it('rejects same-key conflicts during snapshot merge and retains the original records', () => {
    const existing = buildAttachmentCleanupQuarantineRecord(source());
    const changed = buildAttachmentCleanupQuarantineRecord({
      ...source(), metadata: { ...source().metadata!, nextSequence: 99 },
    });
    const original = structuredClone(existing);
    expect(() => mergeAttachmentCleanupQuarantineRecords([existing], [changed])).toThrow(/evidence.*(collision|mismatch)/i);
    expect(existing).toEqual(original);
  });

  it('does not confuse distinct non-JSON legacy evidence with the same JSON placeholder', () => {
    const existing = buildAttachmentCleanupQuarantineRecord({
      ...source(), metadata: undefined,
      entries: [{ ...legacy('owner-a'), raw: { value: Number.NaN } }],
    });
    const changed = buildAttachmentCleanupQuarantineRecord({
      ...source(), metadata: undefined,
      entries: [{ ...legacy('owner-a'), raw: { value: null } }],
    });
    expect(() => mergeAttachmentCleanupQuarantineRecords([existing], [changed])).toThrow(/evidence.*(collision|mismatch)/i);
  });
});


describe('cleanup quarantine canonical legacy identity', () => {
  it('merges legacy-key and scoped-key evidence once while retaining the exact original', () => {
    const existing = buildAttachmentCleanupQuarantineRecord(source());
    existing.key = 'attachment-cleanup-quarantine:original-source-checksum';
    const incoming = buildAttachmentCleanupQuarantineRecord(source());
    const original = structuredClone(existing);
    const merged = mergeAttachmentCleanupQuarantineRecords([existing], [incoming]);
    expect(merged).toEqual([original]);
    expect(merged[0]).toBe(existing);
  });

  it('rejects conflicting legacy-key and scoped-key evidence for the same owner/checksum', () => {
    const existing = buildAttachmentCleanupQuarantineRecord(source());
    existing.key = 'attachment-cleanup-quarantine:original-source-checksum';
    const incoming = buildAttachmentCleanupQuarantineRecord({
      ...source(), metadata: { ...source().metadata!, nextSequence: 101 },
    });
    expect(() => mergeAttachmentCleanupQuarantineRecords([existing], [incoming])).toThrow(/evidence.*collision/i);
  });

  it('accepts equivalent JSON objects with reordered properties without changing retained bytes', () => {
    const first = buildAttachmentCleanupQuarantineRecord({
      ...source(), metadata: undefined,
      entries: [{ ...legacy('owner-a'), raw: { a: { x: 1, y: 2 }, b: Number.NaN, c: undefined } }],
    });
    const reordered = buildAttachmentCleanupQuarantineRecord({
      ...source(), metadata: undefined,
      entries: [{ ...legacy('owner-a'), raw: { c: undefined, b: Number.NaN, a: { y: 2, x: 1 } } }],
    });
    const original = structuredClone(first);
    expect(mergeAttachmentCleanupQuarantineRecords([first], [reordered])).toEqual([original]);
  });

  it('rejects stores without atomic reconcile capability before writing evidence', async () => {
    const quarantine = vi.fn();
    const store = { quarantine, exportOwner: vi.fn(async () => emptyExport()) } as unknown as OfflineCommandStore;
    await expect(quarantineAttachmentCleanupEvidence(source(), store)).rejects.toThrow(/atomicity.*unavailable/i);
    expect(quarantine).not.toHaveBeenCalled();
  });
});


describe('cleanup quarantine keeps physical keys collision-safe', () => {
  it('does not allow a malformed cleanup envelope to bypass an existing physical key', () => {
    const existing = buildAttachmentCleanupQuarantineRecord(source());
    const malformed = { ...existing, raw: { other: 'not a cleanup envelope' } };
    expect(() => mergeAttachmentCleanupQuarantineRecords([existing], [malformed])).toThrow(/evidence.*collision/i);
  });

  it('does not let a different source checksum reuse the same physical key', () => {
    const existing = buildAttachmentCleanupQuarantineRecord(source());
    const incoming = buildAttachmentCleanupQuarantineRecord({ ...source(), sourceChecksum: 'other-source' });
    incoming.key = existing.key;
    expect(() => mergeAttachmentCleanupQuarantineRecords([existing], [incoming])).toThrow(/evidence.*collision/i);
  });
});


describe('cleanup quarantine verifies atomic-store readback without JSON collapse', () => {
  it('rejects an adapter that claims success after collapsing raw NaN to null', async () => {
    const value = { ...source(), metadata: undefined,
      quarantinedAt: '2026-12-08T00:00:00Z',
      entries: [{ ...legacy('owner-a'), raw: { value: Number.NaN } }],
    };
    const original = structuredClone(value);
    const collapsed = JSON.parse(JSON.stringify(buildAttachmentCleanupQuarantineRecord(value)));
    const store = {
      exportOwner: vi.fn(async () => ({ ...emptyExport(), quarantine: [] })),
      quarantineIfAbsentOrEqual: vi.fn(async () => ({ status: 'inserted', record: collapsed })),
    } as unknown as OfflineCommandStore;
    await expect(quarantineAttachmentCleanupEvidence(value, store)).rejects.toThrow(/evidence.*collision/i);
    expect(value).toEqual(original);
  });

  it('uses the atomic result for an existing legacy identity and retains its timestamp', async () => {
    const value = source();
    const retained = buildAttachmentCleanupQuarantineRecord({ ...value, quarantinedAt: '2026-12-01T00:00:00Z' });
    retained.key = 'attachment-cleanup-quarantine:original-source-checksum';
    const snapshot = { ...emptyExport(), quarantine: [retained] };
    const atomic = vi.fn(async () => ({ status: 'existing', record: retained }));
    const quarantine = vi.fn();
    const store = { exportOwner: vi.fn(async () => snapshot), quarantineIfAbsentOrEqual: atomic,
      quarantine } as unknown as OfflineCommandStore;
    const result = await quarantineAttachmentCleanupEvidence(value, store);
    expect(result).toBe(retained);
    expect(atomic).toHaveBeenCalledOnce();
    expect(store.exportOwner).not.toHaveBeenCalled();
    expect(quarantine).not.toHaveBeenCalled();
  });
});
