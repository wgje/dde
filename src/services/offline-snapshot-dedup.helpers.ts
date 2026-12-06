/**
 * Content-addressed, lossless storage for immutable offline snapshots.
 *
 * The authority still exposes the original payload string, while candidate
 * rows persist only a manifest that references immutable shared chunks.
 */
export const SNAPSHOT_CHUNK_SCHEMA_VERSION = 1 as const;
/** Boundary-mask target; actual content-defined chunks stay within MIN..MAX. */
export const SNAPSHOT_CHUNK_BYTES = 1024;
export const SNAPSHOT_CHUNK_MIN_BYTES = 4 * 1024;
export const SNAPSHOT_CHUNK_MAX_BYTES = 32 * 1024;

export interface SnapshotChunkRef {
  readonly digest: string;
  readonly length: number;
}

export interface SnapshotChunkManifest {
  readonly schemaVersion: typeof SNAPSHOT_CHUNK_SCHEMA_VERSION;
  readonly wholeDigest: string;
  readonly payloadLength: number;
  readonly chunks: readonly SnapshotChunkRef[];
}

export interface SnapshotChunkRecord extends SnapshotChunkRef {
  readonly data: string;
}

export interface EncodedSnapshotPayload {
  readonly manifest: SnapshotChunkManifest;
  readonly chunks: readonly SnapshotChunkRecord[];
}

const SNAPSHOT_CHUNK_WINDOW = 31;
const SNAPSHOT_CHUNK_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = (index + 0x9e3779b9) >>> 0;
  value ^= value >>> 16;
  value = Math.imul(value, 0x7feb352d);
  value ^= value >>> 15;
  return value >>> 0;
});

function rotateLeft(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

export async function snapshotWholeDigest(payload: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Snapshot chunking requires Web Crypto SHA-256');
  const bytes = new TextEncoder().encode(payload);
  const digest = await subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** Fast chunk identity; whole-payload SHA-256 remains the integrity authority. */
export function snapshotChunkDigest(data: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b1;
  for (let index = 0; index < data.length; index += 1) {
    const code = data.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `fnv1a:${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

function snapshotChunkEnd(payload: string, start: number): number {
  const limit = Math.min(start + SNAPSHOT_CHUNK_MAX_BYTES, payload.length);
  let end = start;
  let hash = 0;
  while (end < limit) {
    hash = rotateLeft(hash, 1) ^ SNAPSHOT_CHUNK_TABLE[payload.charCodeAt(end) & 0xff];
    if (end - start >= SNAPSHOT_CHUNK_WINDOW) {
      hash ^= rotateLeft(SNAPSHOT_CHUNK_TABLE[payload.charCodeAt(end - SNAPSHOT_CHUNK_WINDOW) & 0xff], SNAPSHOT_CHUNK_WINDOW);
    }
    hash >>>= 0;
    end += 1;
    if (end - start >= SNAPSHOT_CHUNK_MIN_BYTES && (hash & (SNAPSHOT_CHUNK_BYTES - 1)) === 0) break;
  }
  return end;
}

export async function encodeSnapshotChunkPayload(payload: string): Promise<EncodedSnapshotPayload> {
  if (typeof payload !== 'string') throw new TypeError('Snapshot chunk payload must be a string');
  const chunks: SnapshotChunkRecord[] = [];
  const refs: SnapshotChunkRef[] = [];
  for (let offset = 0; offset < payload.length;) {
    const end = snapshotChunkEnd(payload, offset);
    const data = payload.slice(offset, end);
    const digest = snapshotChunkDigest(data);
    refs.push({ digest, length: data.length });
    chunks.push({ digest, length: data.length, data });
    offset = end;
  }
  return {
    manifest: {
      schemaVersion: SNAPSHOT_CHUNK_SCHEMA_VERSION,
      wholeDigest: await snapshotWholeDigest(payload),
      payloadLength: payload.length,
      chunks: refs,
    },
    chunks,
  };
}

function isChunkRecord(value: unknown): value is SnapshotChunkRecord {
  if (value === null || typeof value !== 'object') return false;
  const row = value as Partial<SnapshotChunkRecord>;
  return typeof row.digest === 'string' && typeof row.data === 'string'
    && Number.isSafeInteger(row.length) && row.length === row.data.length;
}

function isChunkRef(value: unknown): value is SnapshotChunkRef {
  if (value === null || typeof value !== 'object') return false;
  const ref = value as Partial<SnapshotChunkRef>;
  return typeof ref.digest === 'string' && Number.isSafeInteger(ref.length) && (ref.length as number) > 0;
}

export function decodeSnapshotChunkPayload(
  manifest: SnapshotChunkManifest,
  chunks: readonly SnapshotChunkRecord[],
): string {
  if (manifest.schemaVersion !== SNAPSHOT_CHUNK_SCHEMA_VERSION
    || !Array.isArray(manifest.chunks)
    || !Number.isSafeInteger(manifest.payloadLength)
    || manifest.payloadLength < 0) {
    throw new Error('Snapshot chunk manifest is malformed');
  }
  const byDigest = new Map<string, SnapshotChunkRecord>();
  for (const chunk of chunks) {
    if (!isChunkRecord(chunk)) throw new Error('Snapshot chunk row is malformed');
    const existing = byDigest.get(chunk.digest);
    if (existing !== undefined) {
      if (existing.data !== chunk.data) throw new Error('Snapshot chunk digest collision');
      continue;
    }
    byDigest.set(chunk.digest, chunk);
  }
  const parts: string[] = [];
  for (const ref of manifest.chunks) {
    if (!isChunkRef(ref)) throw new Error('Snapshot chunk ref is malformed');
    const chunk = byDigest.get(ref.digest);
    if (!chunk) throw new Error('Snapshot chunk is missing or incomplete');
    if (chunk.length !== ref.length) throw new Error('Snapshot chunk length mismatch');
    if (snapshotChunkDigest(chunk.data) !== ref.digest) throw new Error('Snapshot chunk digest mismatch');
    parts.push(chunk.data);
  }
  const payload = parts.join('');
  if (payload.length !== manifest.payloadLength) throw new Error('Snapshot chunk payload length mismatch');
  return payload;
}

export function assertSnapshotChunkManifest(value: unknown): asserts value is SnapshotChunkManifest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Snapshot chunk manifest is malformed');
  const row = value as Record<string, unknown>;
  if (row['schemaVersion'] !== SNAPSHOT_CHUNK_SCHEMA_VERSION
    || typeof row['wholeDigest'] !== 'string'
    || !Number.isSafeInteger(row['payloadLength'])
    || (row['payloadLength'] as number) < 0
    || !Array.isArray(row['chunks'])) {
    throw new Error('Snapshot chunk manifest is malformed');
  }
}

export async function assertSnapshotWholeDigest(payload: string, expectedDigest: string): Promise<void> {
  if (await snapshotWholeDigest(payload) !== expectedDigest) {
    throw new Error('Snapshot chunk whole digest mismatch');
  }
}
