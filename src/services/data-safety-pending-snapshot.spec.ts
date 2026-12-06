import { IDBFactory } from 'fake-indexeddb';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { offlineSnapshotWriteOrder as registry } from './offline-snapshot-write-order.controller';
import { buildDataSafetyExportPackage } from './data-safety-package';
import {
  capturePendingSnapshotEvidence,
  collectPendingSnapshotJournalRestoreConflicts,
  collectPendingSnapshotJournalValidationErrors,
  collectPendingSnapshotRestoreValidationErrors,
  importPendingSnapshotEvidenceInspectOnly,
  readPendingSnapshotJournalExport,
  readPendingSnapshotJournalExportResult,
  resolveExportPendingWrites,
} from './data-safety-pending-snapshot.helpers';
import { SnapshotDurableAuthority, type SnapshotCandidate } from './offline-snapshot-durable-authority';
import type { BackupPendingOfflineSnapshotWrite } from '../../supabase/functions/_shared/backup-utils';

const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ID_FOREIGN = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const ID_EXISTING = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ID_SUPPLIED = '55555555-5555-4555-8555-555555555555';
const ID_SAME = '99999999-9999-4999-8999-999999999999';
const ID_BAD = '77777777-7777-4777-8777-777777777777';

let OWNER = '';
let FOREIGN_OWNER = '';
beforeEach(() => {
  OWNER = `pending-spec-${randomUUID()}`;
  FOREIGN_OWNER = `pending-spec-foreign-${randomUUID()}`;
});

function payload(owner: string, savedAt: string, content = 'pending body'): string {
  return JSON.stringify({
    ownerUserId: owner,
    savedAt,
    projects: [{ id: 'project-1', name: 'P', tasks: [{ id: 'task-1', content }], connections: [] }],
  });
}

type PendingWriteOverrides = Partial<BackupPendingOfflineSnapshotWrite> & Record<string, unknown>;

/** Real contract shape; deliberately malformed variants are cast at their own call site. */
function pendingWrite(overrides: PendingWriteOverrides = {}): BackupPendingOfflineSnapshotWrite {
  const savedAt = (overrides['savedAt'] as string | undefined) ?? '2026-12-06T00:00:00.000Z';
  const owner = (overrides['ownerUserId'] as string | undefined) ?? OWNER;
  return {
    id: (overrides['id'] as string | undefined) ?? randomUUID(),
    ownerUserId: owner,
    savedAt,
    payload: (overrides['payload'] as string | undefined) ?? payload(owner, savedAt),
    state: 'failed',
    reason: 'write-failed',
    ...overrides,
  } as BackupPendingOfflineSnapshotWrite;
}

describe('pending snapshot evidence helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('captures a deterministic owner-fenced snapshot synchronously and never clears the registry', () => {
    registry.restoreOwner(OWNER, [pendingWrite({ id: ID_B }), pendingWrite({ id: ID_A })]);
    registry.restoreOwner(FOREIGN_OWNER, [pendingWrite({ id: ID_FOREIGN, ownerUserId: FOREIGN_OWNER })]);

    const captured = capturePendingSnapshotEvidence(OWNER);

    expect(captured.map(record => record.id)).toEqual([ID_A, ID_B]);
    expect(captured.every(record => record.ownerUserId === OWNER)).toBe(true);
    expect(Object.isFrozen(captured[0])).toBe(true);
    expect(registry.exportOwner(OWNER)).toHaveLength(2);
    expect(registry.exportOwner(FOREIGN_OWNER)).toHaveLength(1);
  });

  it('merges supplied pendingWrites with the registry using shared normalization and rejects rebinding', () => {
    const existing = pendingWrite({ id: ID_EXISTING });
    registry.restoreOwner(OWNER, [existing]);
    const supplied = pendingWrite({ id: ID_SUPPLIED });

    const merged = resolveExportPendingWrites(OWNER, [supplied, existing]);
    expect(merged.map(record => record.id)).toEqual([ID_EXISTING, ID_SUPPLIED]);

    const rebound = { ...existing, payload: payload(OWNER, existing['savedAt'] as string, 'different') };
    expect(() => resolveExportPendingWrites(OWNER, [rebound as never])).toThrow(/Ambiguous/);

    const foreign = pendingWrite({ id: ID_FOREIGN, ownerUserId: FOREIGN_OWNER });
    expect(() => resolveExportPendingWrites(OWNER, [foreign as never])).toThrow(/owner mismatch/);
  });

  it('rejects malformed, foreign, and rebound pending evidence during validation', () => {
    expect(collectPendingSnapshotRestoreValidationErrors(OWNER, 'not-array')).toEqual([
      'localState.offlineSnapshots.pendingWrites must be an array',
    ]);
    expect(collectPendingSnapshotRestoreValidationErrors(OWNER, [pendingWrite({ id: ID_FOREIGN, ownerUserId: FOREIGN_OWNER })]))
      .toContain('localState.offlineSnapshots.pendingWrites[0]: Pending snapshot owner mismatch');
    const malformedPayload = { ...pendingWrite({ id: ID_BAD }), payload: '{"ownerUserId":"user-1"' };
    expect(collectPendingSnapshotRestoreValidationErrors(OWNER, [malformedPayload])[0])
      .toContain('Invalid pending offline snapshot payload');

    const existing = pendingWrite({ id: ID_SAME });
    registry.restoreOwner(OWNER, [existing]);
    const rebound = { ...existing, payload: payload(OWNER, existing['savedAt'] as string, 'rebound') };
    expect(collectPendingSnapshotRestoreValidationErrors(OWNER, [rebound])[0])
      .toMatch(/Same candidate ID carries different bytes/);
    expect(collectPendingSnapshotRestoreValidationErrors(OWNER, [existing])).toEqual([]);
  });

  it('validates the optional versioned journal owner binding', () => {
    expect(collectPendingSnapshotJournalValidationErrors(OWNER, undefined)).toEqual([]);
    expect(collectPendingSnapshotJournalValidationErrors(OWNER, { schemaVersion: 2 }))
      .not.toEqual([]);
    expect(collectPendingSnapshotJournalValidationErrors(OWNER, {
      schemaVersion: 1,
      ownerUserId: FOREIGN_OWNER,
      export: emptyExport(FOREIGN_OWNER),
    })).toContain('localState.offlineSnapshots.pendingJournal.ownerUserId must match ownerUserId');
    expect(collectPendingSnapshotJournalValidationErrors(OWNER, {
      schemaVersion: 1,
      ownerUserId: OWNER,
      export: emptyExport(OWNER),
    })).toEqual([]);
  });

  it('rejects malformed journal candidate identity, payload rebinding, and dangling current refs', () => {
    const savedAt = '2026-12-06T00:00:00.000Z';
    const good = {
      candidateId: ID_A, ownerUserId: OWNER, savedAt,
      payload: payload(OWNER, savedAt), ordinal: 1, origin: 'reservation',
    };
    const base = (patch: Record<string, unknown>) => ({
      schemaVersion: 1, ownerUserId: OWNER,
      export: { schemaVersion: 1, ownerUserId: OWNER, counter: null, current: null,
        snapshot: null, candidates: [good], receipts: [], journal: [], unreadable: [], ...patch },
    });

    expect(collectPendingSnapshotJournalValidationErrors(OWNER, base({}))).toEqual([]);
    expect(collectPendingSnapshotJournalValidationErrors(OWNER, base({
      candidates: [{ ...good, candidateId: 'not-a-uuid' }],
    }))).toContain('localState.offlineSnapshots.pendingJournal.export.candidates[0].candidateId must be a UUID');
    expect(collectPendingSnapshotJournalValidationErrors(OWNER, base({
      candidates: [{ ...good, ownerUserId: 'user-2' }],
    }))).toContain('localState.offlineSnapshots.pendingJournal.export.candidates[0].ownerUserId must match ownerUserId');
    expect(collectPendingSnapshotJournalValidationErrors(OWNER, base({
      candidates: [{ ...good, payload: payload('user-2', savedAt, 'rebound') }],
    }))).toContain('localState.offlineSnapshots.pendingJournal.export.candidates[0].payload.ownerUserId must match ownerUserId');
    expect(collectPendingSnapshotJournalValidationErrors(OWNER, base({
      current: { candidateId: ID_B, ordinal: 1, savedAt, snapshotRecordId: 'r', receiptId: 'x' },
    }))).toContain('localState.offlineSnapshots.pendingJournal.export.current.candidateId must reference export.candidates');
    expect(collectPendingSnapshotJournalValidationErrors(OWNER, base({
      candidates: [good, { ...good, payload: payload(OWNER, savedAt, 'other') }],
    })).some(error => /different bytes/.test(error))).toBe(true);
  });

  it('reports durable journal presence as UNKNOWN when the database listing throws, never as absence', async () => {
    const throwing = {
      databases: () => Promise.reject(new Error('IDBFactory.databases unavailable')),
    } as unknown as IDBFactory;
    const result = await readPendingSnapshotJournalExportResult(OWNER, throwing);
    expect(result).toEqual({ status: 'unknown', reason: 'IndexedDB database listing failed' });
    // UNKNOWN must fail closed for journal restore conflicts, not be treated as "no data".
    const savedAt = '2026-12-06T00:00:00.000Z';
    const conflicts = await collectPendingSnapshotJournalRestoreConflicts({
      schemaVersion: 1, ownerUserId: OWNER,
      export: { schemaVersion: 1, ownerUserId: OWNER, counter: null, current: null,
        snapshot: null, candidates: [{ candidateId: ID_A, ownerUserId: OWNER, savedAt,
          payload: payload(OWNER, savedAt), ordinal: 1, origin: 'reservation' }],
        receipts: [], journal: [], unreadable: [] },
    }, throwing);
    expect(conflicts.some(error => /UNKNOWN/.test(error))).toBe(true);
  });

  it('imports evidence inspect-only with original IDs and raw bytes, preserving other owners', () => {
    const foreignRecord = pendingWrite({ id: ID_FOREIGN, ownerUserId: FOREIGN_OWNER });
    registry.restoreOwner(FOREIGN_OWNER, [foreignRecord]);
    const incoming = [
      pendingWrite({ id: ID_A, state: 'pending', reason: null }),
      pendingWrite({ id: ID_B, state: 'superseded', reason: 'superseded' }),
    ];

    const receipt = importPendingSnapshotEvidenceInspectOnly(OWNER, incoming);

    expect(receipt).toEqual({ ownerUserId: OWNER, imported: [ID_A, ID_B], retained: [] });
    const owned = registry.exportOwner(OWNER);
    expect(owned.map(record => [record['id'], record['payload']])).toEqual(
      incoming.map(record => [record['id'], record['payload']]),
    );
    expect(registry.exportOwner(FOREIGN_OWNER)).toEqual([foreignRecord]);

    const retry = importPendingSnapshotEvidenceInspectOnly(OWNER, incoming);
    expect(retry).toEqual({ ownerUserId: OWNER, imported: [], retained: [ID_A, ID_B] });
    expect(registry.exportOwner(OWNER)).toHaveLength(2);
  });

  it('reads the durable journal only when the database already exists and never creates it', async () => {
    const factory = new IDBFactory();
    const absent = await readPendingSnapshotJournalExport(OWNER, factory);
    expect(absent).toBeNull();
    const databases = await factory.databases();
    expect(databases.some(database => database.name === 'nanoflow-offline-snapshots')).toBe(false);

    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: OWNER });
    const savedAt = '2026-12-06T01:00:00.000Z';
    const candidate: SnapshotCandidate = { id: randomUUID(), ownerUserId: OWNER, savedAt, payload: payload(OWNER, savedAt) };
    await authority.reserve(candidate);
    authority.close();

    const exported = await readPendingSnapshotJournalExport(OWNER, factory);
    expect(exported?.schemaVersion).toBe(1);
    expect(exported?.ownerUserId).toBe(OWNER);
    expect(exported?.export.candidates.map(record => record.candidateId)).toEqual([candidate.id]);
    await expect(readPendingSnapshotJournalExport(FOREIGN_OWNER, factory)).resolves.toBeNull();
    await expect(readPendingSnapshotJournalExport(OWNER, null)).resolves.toBeNull();
  });

  it('changes the package checksum when evidence changes and keeps the legacy shape', () => {
    const legacy = buildDataSafetyExportPackage(legacyPackageInput());
    expect(Object.keys(legacy.localState.offlineSnapshots ?? {}).sort()).toEqual(['indexedDb', 'localStorage']);

    const withEvidence = buildDataSafetyExportPackage({
      ...legacyPackageInput(),
      localState: {
        ...legacyPackageInput().localState,
        offlineSnapshots: { localStorage: null, indexedDb: null, pendingWrites: [pendingWrite({ id: ID_A }) as never] },
      },
    });
    expect(withEvidence.integrity.checksum).not.toBe(legacy.integrity.checksum);
    expect(withEvidence.integrity.tableCounts.pendingSnapshots).toBe(1);
    expect(withEvidence.replayPlan.steps.map(step => step.source)).toEqual(['pendingSnapshot']);
    expect(withEvidence.replayPlan.summary.inspectOnly).toBe(1);
  });
});

function emptyExport(owner: string) {
  return {
    schemaVersion: 1,
    ownerUserId: owner,
    counter: null,
    current: null,
    snapshot: null,
    candidates: [],
    receipts: [],
    journal: [],
    unreadable: [],
  };
}

function legacyPackageInput(): Parameters<typeof buildDataSafetyExportPackage>[0] {
  return {
    exportedAt: '2026-12-06T00:00:00.000Z',
    ownerUserId: OWNER,
    app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    localData: { projects: [], tasks: [], connections: [], syncCursors: [] },
    localState: {
      retryQueue: [],
      actionQueue: [],
      deadLetters: [],
      conflicts: [],
      taskTombstones: {},
      connectionTombstones: [],
      offlineSnapshots: { localStorage: null, indexedDb: null },
    },
    syncSnapshot: {
      syncState: { lastSyncTime: null, pendingCount: 0 },
      projectCursors: [],
      queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
    },
    replayLog: [],
    lastWriteExplain: null,
  };
}
