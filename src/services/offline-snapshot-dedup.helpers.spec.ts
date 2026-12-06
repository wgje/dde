import { describe, expect, it } from 'vitest';
import {
  decodeSnapshotChunkPayload,
  encodeSnapshotChunkPayload,
  snapshotChunkDigest,
} from './offline-snapshot-dedup.helpers';

function bigProject(edit: number, taskCount = 240): string {
  const tasks = Array.from({ length: taskCount }, (_, index) => ({
    id: `task-${index}`, title: `任务 ${index}`, content: `大段内容 ${index} `.repeat(160),
  }));
  if (edit > 0) tasks[tasks.length - 1] = { ...tasks[tasks.length - 1], title: `任务 ${edit}` };
  return JSON.stringify({ ownerUserId: 'owner', savedAt: '2026-12-07T00:00:00.000Z', projects: [{ id: 'project-1', name: 'project', tasks }] });
}

describe('offline snapshot content-addressed chunks', () => {
  it('round-trips exact UTF-8 bytes and deduplicates unchanged blocks across edits', async () => {
    const edits = Array.from({ length: 6 }, (_, index) => bigProject(index));
    const encoded = await Promise.all(edits.map(payload => encodeSnapshotChunkPayload(payload)));
    expect(new Set(encoded.map(value => value.manifest.wholeDigest)).size).toBe(edits.length);
    const reusable = encoded[0].chunks.map(chunk => chunk.digest);
    const shared = reusable.filter(digest => encoded[2].chunks.some(chunk => chunk.digest === digest));
    expect(shared.length).toBeGreaterThan(0);
    for (const [index, value] of encoded.entries()) {
      expect(decodeSnapshotChunkPayload(value.manifest, value.chunks)).toBe(edits[index]);
    }
  });

  it('fails closed when one chunk is missing', async () => {
    const encoded = await encodeSnapshotChunkPayload(bigProject(1));
    const chunks = encoded.chunks.slice(1);
    expect(() => decodeSnapshotChunkPayload(encoded.manifest, chunks)).toThrow(/missing|incomplete/i);
  });

  it('fails closed when one chunk digest does not match its bytes', async () => {
    const encoded = await encodeSnapshotChunkPayload(bigProject(1));
    expect(snapshotChunkDigest(encoded.chunks[0].data)).toBe(encoded.chunks[0].digest);
    const damaged = [{ ...encoded.chunks[0], data: `${encoded.chunks[0].data}x` }, ...encoded.chunks.slice(1)];
    expect(() => decodeSnapshotChunkPayload(encoded.manifest, damaged)).toThrow(/malformed|digest|mismatch|corrupt/i);
  });
});
