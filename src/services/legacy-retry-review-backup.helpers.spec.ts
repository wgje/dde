import { describe, expect, it } from 'vitest';
import {
  collectLegacyRetryReviewQueueIdentityOverlapErrors,
  extractLegacyRetryReviewFromPackage,
  mergeLegacyRetryReviewArchiveMarks,
  parseLegacyRetryReviewArchiveStorageValue,
  serializeLegacyRetryReviewArchiveMarks,
  mergeLegacyRetryReviewItems,
  parseLegacyRetryReviewItems,
  parseLegacyRetryReviewStorageValue,
} from './legacy-retry-review-backup.helpers';

function makeReviewItem(
  id: string,
  operationId: string,
  ownerUserId = 'user-1',
) {
  return {
    item: {
      id,
      operationId,
      sourceUserId: ownerUserId,
      type: 'task',
      operation: 'upsert',
      data: { id: `task-${id}`, content: 'review only' },
      retryCount: 3,
      createdAt: 1781539200000,
    },
    reason: 'terminal outcome requires review',
    quarantinedAt: '2026-06-16T00:00:00.000Z',
    ownerUserId,
  };
}

describe('legacy RetryQueue review backup helpers', () => {
  it('merges review records without changing IDs or operation IDs', () => {
    const existing = makeReviewItem('retry-existing', 'operation-existing');
    const incoming = makeReviewItem('retry-backup', 'operation-backup');
    const merged = mergeLegacyRetryReviewItems([existing], [incoming], 'user-1');

    expect(merged.map(record => [record.item.id, record.item.operationId])).toEqual([
      ['retry-existing', 'operation-existing'],
      ['retry-backup', 'operation-backup'],
    ]);
  });

  it('merges same-id evidence versions without remapping, and preserves all versions on repeated restore', () => {
    const a = makeReviewItem('same', 'op-a');
    const b = makeReviewItem('same', 'op-b');
    const incoming = { ...a, retainedVersions: [b] };
    const merged = mergeLegacyRetryReviewItems([a], [incoming], 'user-1');
    expect(merged[0]['retainedVersions']).toEqual([b]);
    expect(mergeLegacyRetryReviewItems(merged, [incoming], 'user-1')).toEqual(merged);
    expect(() => parseLegacyRetryReviewItems([{ ...a, retainedVersions: [{ ...b, ownerUserId: 'foreign' }] }], 'user-1')).toThrow(/ownerUserId/);
    expect(collectLegacyRetryReviewQueueIdentityOverlapErrors([{ id: 'other', operationId: 'op-b' }], merged)).not.toEqual([]);
  });

  it('retains an incoming top-level same-ID same-operation changed payload and explanation', () => {
    const original = makeReviewItem('same', 'same-op');
    const changed = { ...original, item: { ...original.item, data: { ...original.item.data, content: 'changed' } }, reason: 'new failure evidence' };
    const merged = mergeLegacyRetryReviewItems([original], [changed], 'user-1');
    expect(merged[0].item.data.content).toBe('review only');
    expect(merged[0]['retainedVersions']).toEqual([changed]);
    expect(mergeLegacyRetryReviewItems(merged, [changed], 'user-1')).toEqual(merged);
  });

  it('rejects operation aliases hidden in retained versions before merging another envelope', () => {
    const base = makeReviewItem('queue-a', 'op-a');
    const retained = makeReviewItem('queue-a', 'op-retained');
    const alias = makeReviewItem('queue-b', 'op-retained');
    expect(() => mergeLegacyRetryReviewItems([{ ...base, retainedVersions: [retained] }], [alias], 'user-1'))
      .toThrow(/identity conflict/);
    expect(() => mergeLegacyRetryReviewItems([alias], [{ ...base, retainedVersions: [retained] }], 'user-1'))
      .toThrow(/identity conflict/);
  });

  it('rejects a retained operation alias across envelopes without mutating either input', () => {
    const base = makeReviewItem('queue-a', 'op-a');
    const retained = makeReviewItem('queue-a', 'op-retained');
    const alias = makeReviewItem('queue-b', 'op-retained');
    const records = [{ ...base, retainedVersions: [retained] }, alias];
    const bytes = JSON.stringify(records);
    expect(() => parseLegacyRetryReviewItems(records, 'user-1')).toThrow(/identity conflict/);
    expect(JSON.stringify(records)).toBe(bytes);
  });

  it('rejects retained-to-retained aliases in both merge directions', () => {
    const a = { ...makeReviewItem('a', 'op-a'), retainedVersions: [makeReviewItem('a', 'shared')] };
    const b = { ...makeReviewItem('b', 'op-b'), retainedVersions: [makeReviewItem('b', 'shared')] };
    const bytes = JSON.stringify([a, b]);
    for (const [current, incoming] of [[a, b], [b, a]]) {
      expect(() => mergeLegacyRetryReviewItems([current], [incoming], 'user-1')).toThrow(/identity conflict/);
    }
    expect(() => parseLegacyRetryReviewItems([a, b], 'user-1')).toThrow(/identity conflict/);
    expect(JSON.stringify([a, b])).toBe(bytes);
  });

  it.each(['entity', 'project', 'type', 'operation'] as const)(
    'rejects a reused operation ID bound to another %s without losing evidence', field => {
      const original = { ...makeReviewItem('same', 'same-op'), item: {
        ...makeReviewItem('same', 'same-op').item, projectId: 'project-a',
      } };
      const changed = structuredClone(original);
      if (field === 'entity') changed.item.data.id = 'another-task';
      if (field === 'project') changed.item.projectId = 'project-b';
      if (field === 'type') changed.item.type = 'project';
      if (field === 'operation') changed.item.operation = 'delete';
      const bytes = JSON.stringify([original, changed]);
      expect(() => parseLegacyRetryReviewItems([{ ...original, retainedVersions: [changed] }], 'user-1'))
        .toThrow(/identity conflict/);
      expect(() => mergeLegacyRetryReviewItems([original], [changed], 'user-1')).toThrow(/identity conflict/);
      expect(() => mergeLegacyRetryReviewItems([changed], [original], 'user-1')).toThrow(/identity conflict/);
      expect(JSON.stringify([original, changed])).toBe(bytes);
    },
  );

  it('keeps later evidence under the original queue ID while rejecting operation aliases', () => {
    const base = makeReviewItem('queue-a', 'op-a');
    const version = makeReviewItem('queue-a', 'op-other');
    version.item.data.id = 'another-entity';
    const records = [{ ...base, retainedVersions: [version] }];
    const bytes = JSON.stringify(records);
    expect(parseLegacyRetryReviewItems(records, 'user-1')[0]['retainedVersions']).toEqual([version]);
    expect(JSON.stringify(records)).toBe(bytes);
    // A retained operation alias now clashes with the base envelope's queue binding.
    const alias = makeReviewItem('queue-b', 'op-other');
    expect(() => parseLegacyRetryReviewItems([{ ...base, retainedVersions: [alias] }], 'user-1'))
      .toThrow(/queue id must match|identity conflict/);
  });

  it('merges the same evidence container whose first observed operation differs across backups', () => {
    const original = makeReviewItem('same-container', 'original-op');
    const later = makeReviewItem('same-container', 'later-op');
    later.item.data.id = 'later-entity';
    const current = [original];
    const incoming = [later];
    const bytes = JSON.stringify([current, incoming]);
    const forward = mergeLegacyRetryReviewItems(current, incoming, 'user-1');
    expect(forward[0].item).toEqual(original.item);
    expect(forward[0]['retainedVersions']).toEqual([later]);
    expect(mergeLegacyRetryReviewItems(forward, incoming, 'user-1')).toEqual(forward);
    const reverse = mergeLegacyRetryReviewItems(incoming, current, 'user-1');
    expect(reverse[0].item).toEqual(later.item);
    expect(reverse[0]['retainedVersions']).toEqual([original]);
    expect(JSON.stringify([current, incoming])).toBe(bytes);
  });

  it('preserves valid evidence and original bytes across repeated restores', () => {
    const original = makeReviewItem('same', 'op-a');
    const history = makeReviewItem('same', 'op-history');
    const changed = { ...history, item: { ...history.item, data: { ...history.item.data, content: 'new evidence' } } };
    const current = [{ ...original, retainedVersions: [history] }];
    const incoming = [{ ...original, retainedVersions: [changed, history] }];
    const bytes = JSON.stringify([current, incoming]);
    const result = mergeLegacyRetryReviewItems(current, incoming, 'user-1');
    expect(result[0]['retainedVersions']).toEqual([history, changed]);
    expect(mergeLegacyRetryReviewItems(result, incoming, 'user-1')).toEqual(result);
    expect(parseLegacyRetryReviewStorageValue(JSON.stringify(result), 'user-1')).toEqual(result);
    expect(JSON.stringify([current, incoming])).toBe(bytes);
  });

  it('validates and deduplicates a large flat evidence archive', () => {
    const original = makeReviewItem('same', 'op-a');
    const retainedVersions = Array.from({ length: 2000 }, (_, index) => makeReviewItem('same', `history-${index}`));
    const archive = [{ ...original, retainedVersions }];
    const merged = mergeLegacyRetryReviewItems(archive, archive, 'user-1');
    expect(merged[0]['retainedVersions']).toHaveLength(2000);
    expect(parseLegacyRetryReviewItems(merged, 'user-1')).toEqual(archive);
  });

  it('rejects owner mismatches, missing identity, and duplicate queue identity', () => {
    const foreign = makeReviewItem('retry-foreign', 'operation-foreign', 'user-2');
    expect(() => parseLegacyRetryReviewItems([foreign], 'user-1')).toThrow(/ownerUserId/);

    const missingOperationId = makeReviewItem('retry-missing-operation', 'operation-missing');
    delete (missingOperationId.item as { operationId?: string }).operationId;
    expect(() => parseLegacyRetryReviewItems([missingOperationId], 'user-1')).toThrow(/operationId/);

    const duplicate = makeReviewItem('retry-duplicate', 'operation-duplicate');
    expect(() => parseLegacyRetryReviewItems([duplicate, duplicate], 'user-1')).toThrow(/unique/);
  });

  it('rejects review identity that is also present in the active RetryQueue', () => {
    const review = makeReviewItem('retry-1', 'operation-1');
    const errors = collectLegacyRetryReviewQueueIdentityOverlapErrors(
      [{ id: 'retry-other', operationId: 'operation-1' }],
      [review],
    );

    expect(errors).toContain(
      'localState.legacyRetryReview[0].item.operationId also appears in localState.retryQueue',
    );
  });

  it('parses exact owner storage without synthesizing a new operation identity', () => {
    const review = makeReviewItem('retry-stored', 'operation-stored');

    expect(parseLegacyRetryReviewStorageValue(JSON.stringify([review]), 'user-1'))
      .toMatchObject([{ item: { id: 'retry-stored', operationId: 'operation-stored' } }]);
  });
});

describe('legacy retry review archive overlay', () => {
  const digest = (char: string) => `sha256:${char.repeat(64)}`;
  const mark = (char: string, operationId = `operation-${char}`) => ({
    evidenceDigest: digest(char),
    operationId,
    id: `retry-${char}`,
    reason: 'terminal outcome requires review',
    quarantinedAt: '2026-06-16T00:00:00.000Z',
    archivedAt: '2026-06-17T00:00:00.000Z',
    exportToken: `export-token-${char}`,
    exportedAt: '2026-06-17T00:00:00.000Z',
  });

  it('round-trips owner archive marks and rejects malformed storage', () => {
    const ownerMark = mark('a');
    const serialized = serializeLegacyRetryReviewArchiveMarks([ownerMark]);
    expect(parseLegacyRetryReviewArchiveStorageValue(serialized, 'user-1')).toEqual([ownerMark]);
    expect(parseLegacyRetryReviewArchiveStorageValue(null, 'user-1')).toEqual([]);

    expect(() => parseLegacyRetryReviewArchiveStorageValue('{bad', 'user-1')).toThrow();
    expect(() => parseLegacyRetryReviewArchiveStorageValue(JSON.stringify({
      schemaVersion: 1, marks: [{ ...ownerMark, evidenceDigest: 'sha256:xyz' }],
    }), 'user-1')).toThrow();
  });

  it('merges archive marks by digest without dropping either side', () => {
    const first = mark('a');
    const second = mark('b');
    const merged = mergeLegacyRetryReviewArchiveMarks([first], [second, first]);
    expect(merged.overflow).toBe(false);
    expect(merged.marks).toEqual([first, second]);
  });

  it('reports overflow instead of silently trimming an oversized archive overlay', () => {
    const uniqueMark = (index: number) => ({
      ...mark('a'),
      evidenceDigest: `sha256:${index.toString(16).padStart(64, '0')}`,
      operationId: `op-${index}`,
      id: `retry-${index}`,
    });
    const existing = Array.from({ length: 500 }, (_, index) => uniqueMark(index));
    const merged = mergeLegacyRetryReviewArchiveMarks(existing, [uniqueMark(500)]);
    expect(merged.overflow).toBe(true);
    expect(merged.marks).toHaveLength(500);
  });

  it('extracts the legacy review array from a recovery package string or object', () => {
    const review = makeReviewItem('retry-package', 'operation-package');
    const pkg = { localState: { legacyRetryReview: [review] } };
    expect(extractLegacyRetryReviewFromPackage(JSON.stringify(pkg))).toEqual([review]);
    expect(extractLegacyRetryReviewFromPackage(pkg)).toEqual([review]);
    expect(extractLegacyRetryReviewFromPackage({ localState: {} })).toBeNull();
    expect(extractLegacyRetryReviewFromPackage('{bad')).toBeNull();
  });
});
