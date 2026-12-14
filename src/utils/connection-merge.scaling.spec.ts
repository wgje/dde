import { describe, expect, it } from 'vitest';
import type { Connection } from '../models';
import { mergeConnections } from './connection-merge';

/** Count real input access rather than noisy wall time; quadratic scans exceed this bound. */
function observedConnections(count: number, duplicateId = false) {
  let reads = 0;
  const sharedId = crypto.randomUUID();
  const connections = Array.from({ length: count }, (_, index): Connection => {
    const id = duplicateId ? sharedId : crypto.randomUUID();
    return Object.freeze({
      get id() { reads += 1; return id; },
      get source() { reads += 1; return `source-${index}`; },
      get target() { reads += 1; return `target-${index}`; },
      identityVersion: 1 as const,
    });
  });
  return { connections: Object.freeze(connections), reads: () => reads };
}

describe('connection merge bounded preflight work', () => {
  it.each([128, 1024])('does not rescan all inputs for each of %i distinct endpoint groups', count => {
    const input = observedConnections(count);
    const merged = mergeConnections({ local: input.connections, remote: [] });
    const reads = input.reads();
    expect(reads).toBeLessThanOrEqual(64 * count);
    expect(merged.issues).toEqual([]);
    expect(merged.connections).toHaveLength(count);
    expect(merged.connections.every((connection, index) => connection === input.connections[index])).toBe(true);
  });

  it.each([128, 1024])('groups %i conflicting same-ID payloads without pairwise comparisons or losing evidence', count => {
    const input = observedConnections(count, true);
    const merged = mergeConnections({ local: input.connections, remote: [] });
    const reads = input.reads();
    expect(reads).toBeLessThanOrEqual(64 * count);
    expect(merged.connections).toHaveLength(count);
    expect(merged.connections.every((connection, index) => connection === input.connections[index])).toBe(true);
    expect(merged.issues).toEqual([
      expect.objectContaining({ code: 'connection-duplicate-id', duplicates: [{ side: 'local', count }] }),
      expect.objectContaining({ code: 'connection-id-payload-conflict', sourceTargets: expect.any(Array) }),
    ]);
    const payloadIssue = merged.issues.find(issue => issue.code === 'connection-id-payload-conflict');
    expect(payloadIssue?.sourceTargets).toHaveLength(count);
  });
});
