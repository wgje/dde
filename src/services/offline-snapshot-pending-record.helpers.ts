import type { BackupPendingOfflineSnapshotWrite } from '../../supabase/functions/_shared/backup-utils';

/** Validation is inspect-only: preserve original payload bytes and IDs, never materialize a working graph. */
export function normalizePendingOfflineSnapshotWrites(value: unknown, owner?: string): BackupPendingOfflineSnapshotWrite[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Pending offline snapshots must be an array');
  const byId = new Map<string, BackupPendingOfflineSnapshotWrite>();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('Invalid pending offline snapshot');
    const r = candidate as Record<string, unknown>;
    const record = readPendingRecord(r);
    if (owner !== undefined && record.ownerUserId !== owner) throw new Error('Pending snapshot owner mismatch');
    const previous = byId.get(record.id);
    if (previous) {
      if (previous.ownerUserId !== record.ownerUserId || previous.savedAt !== record.savedAt || previous.payload !== record.payload) {
        throw new Error('Ambiguous pending offline snapshot identity');
      }
      continue; // Same immutable evidence; preserve the current inspection state rather than replaying stale bookkeeping.
    }
    byId.set(record.id, record);
  }
  return Array.from(byId.values());
}

function readPendingRecord(r: Record<string, unknown>): BackupPendingOfflineSnapshotWrite {
  const id = r['id']; const ownerUserId = r['ownerUserId']; const savedAt = r['savedAt']; const payload = r['payload'];
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    || typeof ownerUserId !== 'string' || !ownerUserId || typeof savedAt !== 'string'
    || !Number.isFinite(Date.parse(savedAt)) || typeof payload !== 'string') throw new Error('Invalid pending snapshot identity');
  const state = r['state']; const reason = r['reason'];
  if (state !== 'pending' && state !== 'writing' && state !== 'failed' && state !== 'superseded') throw new Error('Invalid pending snapshot state');
  if (reason !== null && reason !== 'write-failed' && reason !== 'writer-paused' && reason !== 'superseded') throw new Error('Invalid pending snapshot reason');
  assertPayloadBinding(payload, ownerUserId, savedAt);
  return { id, ownerUserId, savedAt, payload, state, reason };
}

function assertPayloadBinding(raw: string, owner: string, savedAt: string): void {
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { throw new Error('Invalid pending offline snapshot payload'); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid pending snapshot payload');
  const record = payload as Record<string, unknown>;
  if (record['ownerUserId'] !== owner || record['savedAt'] !== savedAt || !Array.isArray(record['projects'])) {
    throw new Error('Pending offline snapshot payload binding mismatch');
  }
}
