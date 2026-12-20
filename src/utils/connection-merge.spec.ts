import { describe, expect, it } from 'vitest';
import type { Connection } from '../models';
import { mergeConnections } from './connection-merge';

function conn(overrides: Partial<Connection>): Connection {
  return { id: 'conn-1', source: 'a', target: 'b', ...overrides };
}

describe('mergeConnections', () => {
  it('uses real sub-millisecond freshness for the same id', () => {
    const result = mergeConnections({
      local: [conn({ title: 'stale', updatedAt: '2026-12-07T04:00:00.123100+00:00' })],
      remote: [conn({ title: 'fresh', updatedAt: '2026-12-07T04:00:00.123900+00:00' })],
    });
    expect(result.connections).toHaveLength(1);
    expect(result.connections[0].title).toBe('fresh');
  });

  it('keeps an independent v2 relation with the same endpoints', () => {
    const result = mergeConnections({
      local: [conn({ id: 'rel-a', identityVersion: 2 })],
      remote: [conn({ id: 'rel-b', identityVersion: 2 })],
    });
    expect(result.connections.map(item => item.id)).toEqual(['rel-a', 'rel-b']);
    expect(result.issues).toEqual([]);
  });

  it('prefers the remote copy when both deletion timestamps are exactly equal', () => {
    const deletedAt = '2026-12-07T04:00:00.123900+00:00';
    const result = mergeConnections({
      local: [conn({ id: 'c', title: 'local', deletedAt, updatedAt: deletedAt })],
      remote: [conn({ id: 'c', title: 'remote', deletedAt, updatedAt: deletedAt })],
    });
    expect(result.connections[0].title).toBe('remote');
  });

  it('preserves unknown metadata on the winning connection', () => {
    const local = { ...conn({ id: 'c', title: 'local', updatedAt: '2026-12-07T04:00:00.123100+00:00' }), localOnly: { keep: true } } as Connection & { localOnly: unknown };
    const remote = { ...conn({ id: 'c', title: 'remote', updatedAt: '2026-12-07T04:00:00.123900+00:00' }), remoteOnly: { keep: true } } as Connection & { remoteOnly: unknown };
    const result = mergeConnections({ local: [local], remote: [remote] });
    expect(result.connections[0].title).toBe('remote');
    expect((result.connections[0] as typeof remote).remoteOnly).toEqual({ keep: true });
  });

  it('does not downgrade a v2 identity when the local legacy copy has no identityVersion', () => {
    const result = mergeConnections({
      local: [conn({ id: 'c', updatedAt: '2026-12-07T04:00:00.123900+00:00' })],
      remote: [conn({ id: 'c', updatedAt: '2026-12-07T04:00:00.123100+00:00', identityVersion: 2 })],
    });
    expect(result.connections[0].identityVersion).toBe(2);
  });

  it('does not merge the same id with conflicting source/target payloads', () => {
    const result = mergeConnections({
      local: [conn({ id: 'c', source: 'a', target: 'b' })],
      remote: [conn({ id: 'c', source: 'a', target: 'c' })],
    });
    expect(result.connections).toEqual([
      expect.objectContaining({ id: 'c', source: 'a', target: 'b' }),
      expect.objectContaining({ id: 'c', source: 'a', target: 'c' }),
    ]);
    expect(result.issues).toEqual([
      expect.objectContaining({ code: 'connection-id-payload-conflict', id: 'c' }),
    ]);
  });

  it('reports an explicitly conflicting identityVersion instead of silently choosing one', () => {
    const result = mergeConnections({
      local: [conn({ id: 'c', identityVersion: 1 })],
      remote: [conn({ id: 'c', identityVersion: 2 })],
    });
    expect(result.issues).toEqual([
      expect.objectContaining({ code: 'connection-identity-version-conflict', id: 'c', versions: [1, 2] }),
    ]);
  });

  it('reports legacy v1 endpoint conflicts with both candidates without inventing v2 identity', () => {
    const result = mergeConnections({
      local: [conn({ id: 'rel-a', identityVersion: 1 })],
      remote: [conn({ id: 'rel-b', identityVersion: 1 })],
    });
    expect(result.connections).toHaveLength(2);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'connection-endpoint-identity-conflict',
        candidateIds: ['rel-a', 'rel-b'],
      }),
    ]);
    expect(result.connections.every(connection => connection.identityVersion === 1)).toBe(true);
  });

  it('reports duplicate active v1 relations on a single side', () => {
    const result = mergeConnections({
      local: [conn({ id: 'rel-a', identityVersion: 1 }), conn({ id: 'rel-b', identityVersion: 1 })],
      remote: [],
    });
    expect(result.connections).toHaveLength(2);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'connection-endpoint-identity-conflict',
        candidateIds: ['rel-a', 'rel-b'],
      }),
    ]);
  });

  it('reports an exact duplicate id on one side without silently collapsing it', () => {
    const duplicate = conn({ id: 'c' });
    const result = mergeConnections({ local: [duplicate, { ...duplicate }], remote: [] });

    expect(result.connections).toEqual([duplicate, duplicate]);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'connection-duplicate-id',
        id: 'c',
        duplicates: [{ side: 'local', count: 2 }],
      }),
    ]);
  });

  it('handles many endpoint buckets and many ids on one endpoint without pairwise scans', () => {
    const manyBuckets = Array.from({ length: 300 }, (_, index) => conn({
      id: 'bucket-' + index,
      source: 's-' + index,
      target: 't-' + index,
    }));
    const manyIdsOnOneEndpoint = Array.from({ length: 300 }, (_, index) => conn({
      id: 'shared-' + index,
      source: 'same-source',
      target: 'same-target',
      identityVersion: 2,
    }));

    const result = mergeConnections({ local: manyBuckets, remote: manyIdsOnOneEndpoint });

    expect(result.connections).toHaveLength(600);
    expect(result.issues).toHaveLength(0);
  });

  it('does not collide endpoint keys when ids contain delimiter-like text', () => {
    const result = mergeConnections({
      local: [conn({ id: 'left', source: 'a', target: 'b->c' })],
      remote: [conn({ id: 'right', source: 'a->b', target: 'c' })],
    });
    expect(result.connections.map(connection => connection.id)).toEqual(['left', 'right']);
    expect(result.issues).toEqual([]);
  });
});
