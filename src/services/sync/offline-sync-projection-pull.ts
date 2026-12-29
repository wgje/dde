import { compareOfflineSyncCommandOrder, type JsonObject } from './offline-sync-command-envelope';
import type { OfflineSyncFieldVersion, OfflineSyncProjectionState } from './offline-sync-reconcile-policy';
import type { OfflineCommandStore } from './offline-command-store';

export interface OfflineSyncRemoteProjectionRow {
  readonly ownerUserId: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly fields: Record<string, unknown>;
  readonly fieldVersions: Record<string, unknown>;
  readonly tombstone?: unknown;
  readonly restoreVersion?: unknown;
  readonly updatedAt: string;
  readonly version?: number;
}

export interface ApplyOfflineSyncProjectionPullInput {
  readonly ownerUserId: string;
  readonly rows: readonly OfflineSyncRemoteProjectionRow[];
  readonly store: OfflineCommandStore;
  readonly isCurrentOwner?: () => boolean;
  readonly now?: () => string;
}

export interface ApplyOfflineSyncProjectionPullResult {
  readonly applied: number;
  readonly skipped: number;
}

interface CanonicalProjectionValue {
  readonly taskReplayHolds?: unknown;
  readonly taskHistoryUnverified?: unknown;
  readonly taskHistory?: OfflineSyncProjectionState['taskHistory'];
  readonly fields: Record<string, unknown>;
  readonly fieldVersions: Record<string, OfflineSyncFieldVersion>;
  readonly tombstone?: OfflineSyncFieldVersion;
  readonly restoreVersion?: OfflineSyncFieldVersion;
}

interface NormalizedRemoteProjectionRow {
  readonly ownerUserId: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly fields: Record<string, unknown>;
  readonly fieldVersions: Record<string, OfflineSyncFieldVersion>;
  readonly tombstone?: OfflineSyncFieldVersion;
  readonly restoreVersion?: OfflineSyncFieldVersion;
  readonly updatedAt: string;
  readonly version?: number;
}

const UNSAFE_FIELD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
class ProjectionValidationError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'ProjectionValidationError';
  }
}

/**
 * Applies the server's shadow field-LWW projection without creating a local
 * command or audit record. Pulls merge by canonical HLC instead of treating
 * the server wall-clock updated_at as field authority. Domain stores remain
 * untouched until a separately gated domain-application path is deployed.
 */
export async function applyOfflineSyncProjectionPull(
  input: ApplyOfflineSyncProjectionPullInput,
): Promise<ApplyOfflineSyncProjectionPullResult> {
  const rows = [...input.rows].sort(compareRemoteProjectionRows);
  const now = input.now ?? (() => new Date().toISOString());
  let applied = 0;
  let skipped = 0;

  for (const row of rows) {
    if (input.isCurrentOwner?.() === false) break;

    let normalized: NormalizedRemoteProjectionRow | null;
    try {
      normalized = normalizeRemoteProjectionRow(row, input.ownerUserId);
    } catch (error) {
      if (input.isCurrentOwner?.() === false) break;
      if (!(error instanceof ProjectionValidationError)) throw error;
      await quarantineRejectedRow(input.store, input.ownerUserId, row, error.reason, now);
      skipped += 1;
      continue;
    }
    if (!normalized) {
      skipped += 1;
      continue;
    }

    const rowToMerge = normalized;
    const key = `${input.ownerUserId}:projection:${rowToMerge.entityType}:${rowToMerge.entityId}`;
    try {
      const written = await input.store.updateProjection<CanonicalProjectionValue>(
        input.ownerUserId,
        key,
        current => {
          if (input.isCurrentOwner?.() === false) return null;
          let currentValue: CanonicalProjectionValue | undefined;
          try {
            currentValue = current ? normalizeProjectionValue(current.value) : undefined;
          } catch (error) {
            if (error instanceof ProjectionValidationError) {
              throw new ProjectionValidationError(`invalid-current-projection:${error.reason}`);
            }
            throw error;
          }

          const merged = mergeProjectionValues(currentValue, rowToMerge);
          if (!merged.changed) return null;
          return {
            key,
            ownerUserId: input.ownerUserId,
            entityType: rowToMerge.entityType,
            entityId: rowToMerge.entityId,
            value: preserveLocalLifecycleHolds(current?.value, merged.value),
            version: current ? current.version + 1 : rowToMerge.version ?? 1,
            updatedAt: latestTimestamp(current?.updatedAt, rowToMerge.updatedAt),
            tombstone: merged.value.tombstone !== undefined,
          };
        },
      );
      if (written) applied += 1;
      else skipped += 1;
    } catch (error) {
      if (input.isCurrentOwner?.() === false) break;
      if (!(error instanceof ProjectionValidationError)) throw error;
      await quarantineRejectedRow(input.store, input.ownerUserId, row, error.reason, now);
      skipped += 1;
    }
  }

  return { applied, skipped };
}

function preserveLocalLifecycleHolds(
  current: CanonicalProjectionValue | undefined,
  merged: CanonicalProjectionValue,
): CanonicalProjectionValue {
  const checkpoint = createTaskCheckpoint(merged);
  const replayHolds = current?.taskReplayHolds === undefined
    ? {} : { taskReplayHolds: current.taskReplayHolds };
  if (checkpoint) {
    // A complete versioned projection is a forward-only checkpoint. Older
    // command operations remain held by their HLC and stay inspectable.
    return { ...merged, taskHistory: checkpoint, ...replayHolds };
  }
  return {
    ...merged,
    ...replayHolds,
    ...(current?.taskHistory === undefined ? {} : { taskHistory: current.taskHistory }),
    ...(current?.taskHistoryUnverified === true || current?.taskHistory !== undefined
      || merged.tombstone !== undefined || merged.restoreVersion !== undefined
      ? { taskHistoryUnverified: true } : {}),
  };
}

function createTaskCheckpoint(
  merged: CanonicalProjectionValue,
): OfflineSyncProjectionState['taskHistory'] | undefined {
  const versions = Object.values(merged.fieldVersions);
  if (Object.keys(merged.fields).some(field => merged.fieldVersions[field] === undefined)) return undefined;
  if (merged.tombstone) versions.push(merged.tombstone);
  if (merged.restoreVersion) versions.push(merged.restoreVersion);
  if (versions.length === 0) return undefined;
  const frontier = versions.reduce((latest, version) =>
    compareVersions(version, latest) > 0 ? version : latest);
  return {
    operationIds: [],
    checkpoint: {
      fields: merged.fields as JsonObject,
      fieldVersions: merged.fieldVersions,
      frontier,
    },
  };
}
function normalizeRemoteProjectionRow(
  row: OfflineSyncRemoteProjectionRow,
  ownerUserId: string,
): NormalizedRemoteProjectionRow | null {
  if (!isRecord(row)) throw new ProjectionValidationError('invalid-row');
  if (row.ownerUserId !== ownerUserId) return null;
  if (typeof row.entityType !== 'string' || row.entityType.length === 0) {
    throw new ProjectionValidationError('invalid-entity-type');
  }
  if (typeof row.entityId !== 'string' || row.entityId.length === 0) {
    throw new ProjectionValidationError('invalid-entity-id');
  }
  if (!isRecord(row.fields)) throw new ProjectionValidationError('invalid-fields');
  if (!isRecord(row.fieldVersions)) throw new ProjectionValidationError('invalid-field-versions');
  if (typeof row.updatedAt !== 'string' || !Number.isFinite(Date.parse(row.updatedAt))) {
    throw new ProjectionValidationError('invalid-updated-at');
  }
  if (row.version !== undefined
    && (typeof row.version !== 'number' || !Number.isSafeInteger(row.version) || row.version < 0)) {
    throw new ProjectionValidationError('invalid-projection-version');
  }

  for (const field of Object.keys(row.fields)) assertSafeFieldName(field);
  const fieldVersions = normalizeFieldVersions(row.fieldVersions);
  assertFieldVersionsHaveValues(row.fields, fieldVersions, 'field-version-without-value');
  const tombstone = normalizeOptionalVersion(row.tombstone, 'tombstone');
  const restoreVersion = normalizeOptionalVersion(row.restoreVersion, 'restore-version');

  return {
    ownerUserId,
    entityType: row.entityType,
    entityId: row.entityId,
    fields: { ...row.fields },
    fieldVersions,
    ...(tombstone === undefined ? {} : { tombstone }),
    ...(restoreVersion === undefined ? {} : { restoreVersion }),
    updatedAt: row.updatedAt,
    ...(row.version === undefined ? {} : { version: row.version }),
  };
}

function normalizeProjectionValue(value: unknown): CanonicalProjectionValue {
  if (!isRecord(value)) throw new ProjectionValidationError('invalid-projection-value');
  if (!isRecord(value['fields'])) throw new ProjectionValidationError('invalid-current-fields');
  if (!isRecord(value['fieldVersions'])) throw new ProjectionValidationError('invalid-current-field-versions');
  for (const field of Object.keys(value['fields'])) assertSafeFieldName(field);
  const fieldVersions = normalizeFieldVersions(value['fieldVersions']);
  assertFieldVersionsHaveValues(
    value['fields'] as Record<string, unknown>,
    fieldVersions,
    'current-field-version-without-value',
  );
  const tombstone = normalizeOptionalVersion(value['tombstone'], 'current-tombstone');
  const restoreVersion = normalizeOptionalVersion(value['restoreVersion'], 'current-restore-version');
  return {
    fields: { ...value['fields'] },
    fieldVersions,
    ...(tombstone === undefined ? {} : { tombstone }),
    ...(restoreVersion === undefined ? {} : { restoreVersion }),
  };
}

function normalizeFieldVersions(
  value: Record<string, unknown>,
): Record<string, OfflineSyncFieldVersion> {
  const versions: Record<string, OfflineSyncFieldVersion> = {};
  for (const [field, candidate] of Object.entries(value)) {
    assertSafeFieldName(field);
    try {
      versions[field] = normalizeVersion(candidate);
    } catch (error) {
      if (error instanceof ProjectionValidationError) {
        throw new ProjectionValidationError(`invalid-field-version:${field}:${error.reason}`);
      }
      throw error;
    }
  }
  return versions;
}

function normalizeVersion(value: unknown): OfflineSyncFieldVersion {
  if (!isRecord(value)) throw new ProjectionValidationError('invalid-version');
  const hasLogicalClock = Object.prototype.hasOwnProperty.call(value, 'logicalClock');
  const clock = hasLogicalClock ? value['logicalClock'] : value;
  if (!isRecord(clock)) throw new ProjectionValidationError('invalid-logical-clock');
  const physicalMs = clock['physicalMs'];
  const logical = clock['logical'];
  const deviceId = value['deviceId'];
  const operationId = value['operationId'];
  if (typeof physicalMs !== 'number' || !Number.isSafeInteger(physicalMs) || physicalMs < 0
    || typeof logical !== 'number' || !Number.isSafeInteger(logical) || logical < 0
    || typeof deviceId !== 'string' || deviceId.length === 0
    || typeof operationId !== 'string' || operationId.length === 0) {
    throw new ProjectionValidationError('invalid-clock');
  }
  return {
    ...value,
    deviceId,
    operationId,
    logicalClock: { physicalMs, logical },
  };
}

function normalizeOptionalVersion(
  value: unknown,
  label: string,
): OfflineSyncFieldVersion | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    return normalizeVersion(value);
  } catch (error) {
    if (error instanceof ProjectionValidationError) {
      throw new ProjectionValidationError(`invalid-${label}:${error.reason}`);
    }
    throw error;
  }
}

function mergeProjectionValues(
  current: CanonicalProjectionValue | undefined,
  incoming: CanonicalProjectionValue,
): { value: CanonicalProjectionValue; changed: boolean } {
  const fieldMerge = mergeProjectionFields(current, incoming);
  const lifecycle = mergeProjectionLifecycle(current, incoming);
  return {
    value: {
      fields: fieldMerge.fields,
      fieldVersions: fieldMerge.fieldVersions,
      ...(lifecycle.tombstone === undefined ? {} : { tombstone: lifecycle.tombstone }),
      ...(lifecycle.restoreVersion === undefined ? {} : { restoreVersion: lifecycle.restoreVersion }),
    },
    changed: fieldMerge.changed || lifecycle.changed,
  };
}

function mergeProjectionFields(
  current: CanonicalProjectionValue | undefined,
  incoming: CanonicalProjectionValue,
): {
  fields: Record<string, unknown>;
  fieldVersions: Record<string, OfflineSyncFieldVersion>;
  changed: boolean;
} {
  const fields = { ...(current?.fields ?? {}) };
  const fieldVersions = { ...(current?.fieldVersions ?? {}) };
  let changed = false;

  for (const [field, value] of Object.entries(incoming.fields)) {
    const incomingVersion = incoming.fieldVersions[field];
    const currentVersion = current?.fieldVersions[field];
    const currentHasField = current !== undefined && Object.prototype.hasOwnProperty.call(current.fields, field);
    if (!incomingVersion) {
      // Legacy rows may carry fields without versions. Never overwrite an existing local field/frontier.
      if (!currentHasField && !currentVersion) {
        fields[field] = value;
        changed = true;
      }
      continue;
    }
    if (currentVersion === undefined || compareVersions(incomingVersion, currentVersion) > 0) {
      // A valid remote frontier may establish the first version for a legacy local field.
      fields[field] = value;
      fieldVersions[field] = incomingVersion;
      changed = true;
    }
  }

  return { fields, fieldVersions, changed };
}

function mergeProjectionLifecycle(
  current: CanonicalProjectionValue | undefined,
  incoming: CanonicalProjectionValue,
): {
  tombstone?: OfflineSyncFieldVersion;
  restoreVersion?: OfflineSyncFieldVersion;
  changed: boolean;
} {
  let tombstone = current?.tombstone;
  let restoreVersion = current?.restoreVersion;
  let changed = false;
  if (incoming.tombstone && (!tombstone || compareVersions(incoming.tombstone, tombstone) > 0)) {
    tombstone = incoming.tombstone;
    changed = true;
  }
  if (incoming.restoreVersion
    && (!restoreVersion || compareVersions(incoming.restoreVersion, restoreVersion) > 0)) {
    restoreVersion = incoming.restoreVersion;
    changed = true;
  }
  if (tombstone && restoreVersion && compareVersions(restoreVersion, tombstone) > 0) {
    tombstone = undefined;
    changed = true;
  }
  return { tombstone, restoreVersion, changed };
}

function compareVersions(left: OfflineSyncFieldVersion, right: OfflineSyncFieldVersion): number {
  return compareOfflineSyncCommandOrder(left, right);
}

function latestTimestamp(current: string | undefined, incoming: string): string {
  if (!current) return incoming;
  const currentMs = Date.parse(current);
  const incomingMs = Date.parse(incoming);
  if (!Number.isFinite(currentMs)) return incoming;
  if (!Number.isFinite(incomingMs)) return current;
  return currentMs >= incomingMs ? current : incoming;
}

async function quarantineRejectedRow(
  store: OfflineCommandStore,
  ownerUserId: string,
  row: OfflineSyncRemoteProjectionRow,
  reason: string,
  now: () => string,
): Promise<void> {
  const record: Record<string, unknown> = isRecord(row) ? row : {};
  const entityType = typeof record['entityType'] === 'string' ? record['entityType'] : 'unknown';
  const entityId = typeof record['entityId'] === 'string' ? record['entityId'] : 'unknown';
  await store.quarantine({
    ownerUserId,
    reason: `offline-projection-rejected:${reason}`,
    raw: row,
    quarantinedAt: now(),
    key: `${ownerUserId}:quarantine:offline-projection:${encodeURIComponent(entityType)}:${encodeURIComponent(entityId)}:${encodeURIComponent(reason)}`,
  });
}

function compareRemoteProjectionRows(
  left: OfflineSyncRemoteProjectionRow,
  right: OfflineSyncRemoteProjectionRow,
): number {
  const leftRecord: Record<string, unknown> = isRecord(left) ? left : {};
  const rightRecord: Record<string, unknown> = isRecord(right) ? right : {};
  return stringValue(leftRecord['entityType']).localeCompare(stringValue(rightRecord['entityType']))
    || stringValue(leftRecord['entityId']).localeCompare(stringValue(rightRecord['entityId']))
    || stringValue(leftRecord['updatedAt']).localeCompare(stringValue(rightRecord['updatedAt']));
}

function assertFieldVersionsHaveValues(
  fields: Record<string, unknown>,
  fieldVersions: Record<string, OfflineSyncFieldVersion>,
  label: string,
): void {
  for (const field of Object.keys(fieldVersions)) {
    if (!Object.prototype.hasOwnProperty.call(fields, field)) {
      throw new ProjectionValidationError(`${label}:${field}`);
    }
  }
}
function assertSafeFieldName(field: string): void {
  if (field.length === 0 || UNSAFE_FIELD_KEYS.has(field)) {
    throw new ProjectionValidationError(`unsafe-field:${field}`);
  }
}
function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}