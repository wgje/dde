import {
  applyOfflineSyncProjectionPull,
  type ApplyOfflineSyncProjectionPullResult,
  type OfflineSyncRemoteProjectionRow,
} from './offline-sync-projection-pull';
import type { OfflineCommandStore } from './offline-command-store';

export interface OfflineSyncProjectionPullTransport {
  fetchProjections(ownerUserId: string): Promise<unknown>;
}

export interface OfflineSyncProjectionRpcClient {
  pullOfflineProjections(ownerUserId: string): Promise<unknown[]>;
}

export function createOfflineSyncProjectionRpcTransport(
  client: OfflineSyncProjectionRpcClient,
): OfflineSyncProjectionPullTransport {
  return { fetchProjections: ownerUserId => client.pullOfflineProjections(ownerUserId) };
}

export interface PullAndApplyOfflineSyncProjectionsInput {
  readonly ownerUserId: string;
  readonly transport: OfflineSyncProjectionPullTransport;
  readonly store: OfflineCommandStore;
  readonly isCurrentOwner?: () => boolean;
}

/**
 * Boundary for the future Supabase `sync_pull_offline_projections` RPC.
 * Transport parsing stays here so malformed/foreign rows cannot cross into
 * the owner-scoped local projection store.
 */
export async function pullAndApplyOfflineSyncProjections(
  input: PullAndApplyOfflineSyncProjectionsInput,
): Promise<ApplyOfflineSyncProjectionPullResult> {
  if (input.isCurrentOwner?.() === false) return { applied: 0, skipped: 0 };
  const raw = await input.transport.fetchProjections(input.ownerUserId);
  if (input.isCurrentOwner?.() === false) return { applied: 0, skipped: 0 };
  if (!Array.isArray(raw)) {
    await quarantineRpcEvidence(input, raw, 'offline-projection-rpc-invalid-response');
    if (input.isCurrentOwner?.() === false) return { applied: 0, skipped: 0 };
    throw new Error('offline-projection-rpc-invalid-response');
  }
  const normalized = normalizeProjectionRows(raw, input.ownerUserId);
  for (const rejected of normalized.rejected) {
    if (input.isCurrentOwner?.() === false) return { applied: 0, skipped: 0 };
    await quarantineRpcEvidence(input, rejected.raw, rejected.reason);
  }
  if (input.isCurrentOwner?.() === false) return { applied: 0, skipped: 0 };
  const result = await applyOfflineSyncProjectionPull({
    ownerUserId: input.ownerUserId,
    rows: normalized.rows,
    store: input.store,
    isCurrentOwner: input.isCurrentOwner,
  });
  return { ...result, skipped: result.skipped + normalized.rejected.length };
}

function normalizeProjectionRows(
  raw: readonly unknown[],
  ownerUserId: string,
): { rows: OfflineSyncRemoteProjectionRow[]; rejected: Array<{ raw: unknown; reason: string }> } {
  const rows: OfflineSyncRemoteProjectionRow[] = [];
  const rejected: Array<{ raw: unknown; reason: string }> = [];
  for (const value of raw) {
    if (isRecord(value) && !hasCompatibleOwnerBinding(value, ownerUserId)) continue;
    if (!isRecord(value)) {
      rejected.push({ raw: value, reason: 'offline-projection-rpc-invalid-row' });
      continue;
    }
    const entityType = value['entity_type'];
    const entityId = value['entity_id'];
    const fields = value['fields'];
    const fieldVersions = value['field_versions'];
    const updatedAt = value['updated_at'];
    if (typeof entityType !== 'string' || entityType.length === 0
      || typeof entityId !== 'string' || entityId.length === 0
      || !isRecord(fields) || !isRecord(fieldVersions)
      || typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) {
      rejected.push({ raw: value, reason: 'offline-projection-rpc-invalid-row-shape' });
      continue;
    }
    const tombstone = value['tombstone'];
    const restoreVersion = value['restore_version'];
    const version = value['version'];
    if (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)) {
      rejected.push({ raw: value, reason: 'offline-projection-rpc-invalid-version' });
      continue;
    }
    rows.push({
      ownerUserId,
      entityType,
      entityId,
      fields,
      fieldVersions,
      ...(tombstone === undefined ? {} : { tombstone }),
      ...(restoreVersion === undefined ? {} : { restoreVersion }),
      updatedAt,
      ...(version === undefined ? {} : { version }),
    });
  }
  return { rows, rejected };
}

async function quarantineRpcEvidence(
  input: PullAndApplyOfflineSyncProjectionsInput,
  raw: unknown,
  reason: string,
): Promise<void> {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (typeof randomUUID !== 'function') throw new Error('crypto.randomUUID is required for quarantine identities');
  await input.store.quarantine({
    ownerUserId: input.ownerUserId,
    reason,
    raw,
    quarantinedAt: new Date().toISOString(),
    key: `${input.ownerUserId}:quarantine:offline-projection-rpc:${randomUUID.call(globalThis.crypto)}`,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** Missing owner fields are the legacy owner-scoped RPC shape; explicit bindings must all agree. */
function hasCompatibleOwnerBinding(row: Record<string, unknown>, ownerUserId: string): boolean {
  return ['owner_user_id', 'ownerUserId', 'user_id', 'userId'].every(key =>
    !Object.prototype.hasOwnProperty.call(row, key) || row[key] === ownerUserId);
}
