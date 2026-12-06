import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  collectPendingSnapshotJournalRestoreConflicts,
  collectPendingSnapshotJournalValidationErrors,
  readPendingSnapshotJournalExportResult,
  restorePendingSnapshotJournalInspectOnly,
  type DataSafetyPendingSnapshotJournal,
} from './data-safety-pending-snapshot.helpers';

const OWNER = 'pending-review-owner';
const OTHER_OWNER = 'pending-review-other';
const CANDIDATE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_CANDIDATE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SAVED_AT = '2026-12-06T00:00:00.000Z';

function envelope(owner: string, savedAt: string): string {
  return JSON.stringify({ ownerUserId: owner, savedAt, projects: [] });
}

function candidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    candidateId: CANDIDATE, ownerUserId: OWNER, savedAt: SAVED_AT,
    payload: envelope(OWNER, SAVED_AT), ordinal: 1, origin: 'reservation',
    ...overrides,
  };
}

function journalWith(candidates: Array<Record<string, unknown>>): DataSafetyPendingSnapshotJournal {
  return {
    schemaVersion: 1,
    ownerUserId: OWNER,
    export: {
      schemaVersion: 1, ownerUserId: OWNER,
      counter: null, current: null, snapshot: null,
      candidates: candidates as never,
      receipts: [], journal: [], unreadable: [],
    },
  } as DataSafetyPendingSnapshotJournal;
}

function journal(candidates: Array<Record<string, unknown>> = [candidate()]) {
  return journalWith(candidates);
}

async function restoreOutcome(input: DataSafetyPendingSnapshotJournal, factory: IDBFactory | null) {
  return restorePendingSnapshotJournalInspectOnly(input, factory).then(
    value => ({ rejected: false as const, value }),
    (error: Error) => ({ rejected: true as const, message: error.message }),
  );
}

async function persistedCandidateIds(factory: IDBFactory): Promise<string[]> {
  const readback = await readPendingSnapshotJournalExportResult(OWNER, factory);
  return readback.status === 'exported'
    ? readback.journal.export.candidates.map(row => row.candidateId).sort()
    : [];
}

describe('pending snapshot journal inspect-only boundary', () => {
  it.each([
    ['malformed JSON', { payload: 'not-json-bytes' }, /payload must be valid JSON/],
    ['foreign-owner payload', { payload: envelope(OTHER_OWNER, SAVED_AT) }, /payload\.ownerUserId must match/],
    ['wrong savedAt payload', { payload: envelope(OWNER, '2026-01-01T00:00:00.000Z') }, /payload\.savedAt must match/],
  ])('rejects a %s candidate before importing it and leaves the database untouched', async (_label, override, expected) => {
    const factory = new IDBFactory();
    const outcome = await restoreOutcome(journal([candidate(override)]), factory);
    expect(outcome.rejected).toBe(true);
    if (outcome.rejected) expect(outcome.message).toMatch(expected);
    expect(await persistedCandidateIds(factory)).toEqual([]);
  });

  it('does not create the snapshot database when it rejects a malformed journal', async () => {
    const factory = new IDBFactory();
    expect((await restoreOutcome(journal([candidate({ payload: 'not-json-bytes' })]), factory)).rejected).toBe(true);
    const databases = await factory.databases();
    expect(databases.some(database => database.name === 'nanoflow-offline-snapshots')).toBe(false);
  });
  it('rejects a required-but-absent journal with a clear error instead of a TypeError', async () => {
    const factory = new IDBFactory();
    const outcome = await (restoreOutcome as (input: unknown, f: IDBFactory) => ReturnType<typeof restoreOutcome>)(
      undefined, factory,
    );
    expect(outcome.rejected).toBe(true);
    if (outcome.rejected) {
      expect(outcome.message).toMatch(/pendingJournal is required/);
      expect(outcome.message).not.toMatch(/Cannot read properties/);
    }
    const databases = await factory.databases();
    expect(databases.some(database => database.name === 'nanoflow-offline-snapshots')).toBe(false);
  });
  it('rejects malformed journals before touching storage, even with no factory', async () => {
    const outcome = await restoreOutcome(journal([candidate({ payload: 'not-json-bytes' })]), null);
    expect(outcome.rejected).toBe(true);
  });

  it('rejects a same-ID collision with different bytes as a whole journal, importing no partial candidates', async () => {
    const factory = new IDBFactory();
    const original = candidate();
    expect((await restoreOutcome(journal([original]), factory)).rejected).toBe(false);
    const collision = journal([
      candidate({ candidateId: OTHER_CANDIDATE }),
      candidate({ payload: envelope(OWNER, '2026-02-02T00:00:00.000Z'), savedAt: '2026-02-02T00:00:00.000Z' }),
    ]);
    const outcome = await restoreOutcome(collision, factory);
    expect(outcome.rejected).toBe(true);
    if (outcome.rejected) expect(outcome.message).toMatch(/same candidate id|different bytes/i);
    expect(await persistedCandidateIds(factory)).toEqual([CANDIDATE]);
  });

  it('still imports a valid journal inspect-only and leaves current, counter and journal unadvanced', async () => {
    const factory = new IDBFactory();
    const outcome = await restoreOutcome(journal([candidate()]), factory);
    expect(outcome.rejected).toBe(false);
    if (!outcome.rejected) expect(outcome.value).toMatchObject({ ownerUserId: OWNER, imported: [CANDIDATE], retained: [] });
    const readback = await readPendingSnapshotJournalExportResult(OWNER, factory);
    if (readback.status !== 'exported') throw new Error('expected exported journal');
    expect(readback.journal.export.current).toBeNull();
    expect(readback.journal.export.counter).toBeNull();
    expect(readback.journal.export.journal).toEqual([]);
  });

  it('reports malformed identity, ordinal and origin as validation errors', () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ candidateId: 'not-a-uuid' }, /candidateId must be a UUID/],
      [{ ownerUserId: OTHER_OWNER }, /ownerUserId must match ownerUserId/],
      [{ ordinal: 0 }, /ordinal must be a positive integer/],
      [{ origin: 'mystery' }, /origin must be reservation or restore-inspect/],
    ];
    for (const [override, expected] of cases) {
      expect(collectPendingSnapshotJournalValidationErrors(OWNER, journal([candidate(override)])).join('\n')).toMatch(expected);
    }
  });

  it('is fail-closed UNKNOWN when database listing cannot prove absence', async () => {
    class ListingFails extends IDBFactory { databases(): Promise<IDBDatabaseInfo[]> { return Promise.reject(new Error('listing blocked')); } }
    const conflicts = await collectPendingSnapshotJournalRestoreConflicts(journal(), new ListingFails());
    expect(conflicts.some(line => /UNKNOWN/.test(line) && /listing failed/.test(line))).toBe(true);
  });
});