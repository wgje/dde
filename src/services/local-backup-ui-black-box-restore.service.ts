import { Injectable, inject } from '@angular/core';

import type { BlackBoxEntry } from '../models/focus';
import type { BackupData } from '../../supabase/functions/_shared/backup-utils';
import { setBlackBoxEntries } from '../state/focus-stores';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { createSyncOperationId } from '../utils/sync-operation-id';
import { BlackBoxSyncService } from './black-box-sync.service';
import { blackBoxCursorGenerationKey, blackBoxCursorQuarantineKey, blackBoxSyncCursorKey, isBlackBoxCursorGeneration, isValidBlackBoxCursor, parseStoredSyncCursor, readBlackBoxCursorGeneration } from './black-box-sync-cursor';
import type {
  LocalBackupUiBlackBoxPersistedEntry,
  LocalBackupUiBlackBoxRestoreCursor,
  LocalBackupUiBlackBoxRestoreDependencies,
  LocalBackupUiBlackBoxRestoreSnapshot,
} from './local-backup-ui-black-box-restore.types';

export interface PrepareLocalBackupUiBlackBoxRestoreInput {
  ownerUserId: string;
  sourceDigest: string;
  backup: BackupData;
}

@Injectable({ providedIn: 'root' })
export class LocalBackupUiBlackBoxRestoreService {
  private readonly sync = inject(BlackBoxSyncService);
  private readonly dependencies: LocalBackupUiBlackBoxRestoreDependencies = {
    createGeneration: createSyncOperationId,
    withDatabase: operation => this.sync.withLocalRestoreDatabase(operation),
    invalidateSyncCursor: owner => this.sync.invalidateLocalRestoreSyncCursor(owner),
    publish: setBlackBoxEntries,
  };

  prepare(input: PrepareLocalBackupUiBlackBoxRestoreInput): Promise<LocalBackupUiBlackBoxRestoreSnapshot> {
    return prepareLocalBackupUiBlackBoxRestore(input, this.dependencies);
  }

  decode(value: unknown, ownerUserId: string, sourceDigest: string): LocalBackupUiBlackBoxRestoreSnapshot {
    return decodeLocalBackupUiBlackBoxRestoreSnapshot(value, ownerUserId, sourceDigest);
  }

  apply(
    snapshot: LocalBackupUiBlackBoxRestoreSnapshot,
    checkpoint: () => Promise<void>,
  ): Promise<number> {
    return applyLocalBackupUiBlackBoxRestore(snapshot, this.dependencies, checkpoint);
  }

  read(ownerUserId: string): Promise<LocalBackupUiBlackBoxPersistedEntry[]> {
    return readLocalBackupUiBlackBoxRestoreOwnerState(ownerUserId, this.dependencies);
  }

  rollback(
    snapshot: LocalBackupUiBlackBoxRestoreSnapshot,
    checkpoint: () => Promise<void>,
  ): Promise<void> {
    return rollbackLocalBackupUiBlackBoxRestore(snapshot, this.dependencies, checkpoint);
  }
}

export async function prepareLocalBackupUiBlackBoxRestore(
  input: PrepareLocalBackupUiBlackBoxRestoreInput,
  dependencies: LocalBackupUiBlackBoxRestoreDependencies,
): Promise<LocalBackupUiBlackBoxRestoreSnapshot> {
  requireOwnerAndDigest(input.ownerUserId, input.sourceDigest);
  const restored = validateBackupEntries(input.backup, input.ownerUserId);
  const { rows: allRows, cursorRecord, generation: beforeGeneration } = await readDurableState(input.ownerUserId, dependencies);
  const before = ownerRows(allRows, input.ownerUserId);
  const foreignIds = new Set(allRows.filter(row => row.userId !== input.ownerUserId).map(row => row.id));
  if (restored.some(entry => foreignIds.has(entry.id))) {
    throw new Error('Black Box restore entry collides with a foreign-owner row');
  }
  const targetById = new Map<string, LocalBackupUiBlackBoxPersistedEntry>(
    before.map(entry => [entry.id, entry]),
  );
  for (const entry of restored) {
    const generation = dependencies.createGeneration();
    if (!isUuid(generation)) throw new Error('Black Box restore generation authority returned an invalid value');
    targetById.set(entry.id, { ...entry, _localVersion: generation });
  }
  const image = {
    ownerUserId: input.ownerUserId,
    sourceDigest: input.sourceDigest,
    before,
    target: sortRows([...targetById.values()]),
  };
  const cursorKey = blackBoxSyncCursorKey(input.ownerUserId);
  const restoreId = dependencies.createGeneration();
  if (!isUuid(restoreId)) throw new Error('Black Box restore ID is invalid');
  const evidence = { schemaVersion: 4 as const, ...image, restoreId, beforeGeneration };
  try {
    return { ...evidence, cursor: { beforeCursor: readCursorRecord(cursorRecord, cursorKey) } };
  } catch {
    return { ...evidence, cursor: { beforeCursorRecord: encodeDamagedCursorRecord(cursorRecord, cursorKey) } };
  }
}

export async function applyLocalBackupUiBlackBoxRestore(
  snapshot: LocalBackupUiBlackBoxRestoreSnapshot,
  dependencies: LocalBackupUiBlackBoxRestoreDependencies,
  checkpoint: () => Promise<void>,
): Promise<number> {
  const validated = decodeLocalBackupUiBlackBoxRestoreSnapshot(
    snapshot,
    snapshot.ownerUserId,
    snapshot.sourceDigest,
  );
  await checkpoint();
  const restoredCount = await mutateExactOwnerState(validated, dependencies, 'apply');
  const invalidated = changesRestoreCheckpoint(validated);
  const expectedCursor = invalidated ? undefined : snapshotCursorRecord(validated);
  const readBack = await readDurableState(validated.ownerUserId, dependencies, invalidated || validated.schemaVersion !== 1);
  if (!sameRows(ownerRows(readBack.rows, validated.ownerUserId), validated.target)
    || (invalidated || validated.schemaVersion !== 1) && !sameValue(readBack.cursorRecord, expectedCursor)
    || validated.schemaVersion === 4 && readBack.generation !== (invalidated ? 'apply:' + validated.restoreId : validated.beforeGeneration)) {
    throw new Error('Black Box restore durable readback mismatch');
  }
  await checkpoint();
  if (invalidated) dependencies.invalidateSyncCursor?.(validated.ownerUserId);
  dependencies.publish(stripLocalVersions(ownerRows(readBack.rows, validated.ownerUserId)));
  return restoredCount;
}

export async function readLocalBackupUiBlackBoxRestoreOwnerState(
  ownerUserId: string,
  dependencies: LocalBackupUiBlackBoxRestoreDependencies,
): Promise<LocalBackupUiBlackBoxRestoreSnapshot['before']> {
  if (!ownerUserId) throw new Error('Black Box restore owner is required');
  return ownerRows((await readDurableState(ownerUserId, dependencies, false)).rows, ownerUserId);
}

export async function rollbackLocalBackupUiBlackBoxRestore(
  snapshot: LocalBackupUiBlackBoxRestoreSnapshot,
  dependencies: LocalBackupUiBlackBoxRestoreDependencies,
  checkpoint: () => Promise<void>,
): Promise<void> {
  const validated = decodeLocalBackupUiBlackBoxRestoreSnapshot(
    snapshot,
    snapshot.ownerUserId,
    snapshot.sourceDigest,
  );
  await checkpoint();
  await mutateExactOwnerState(validated, dependencies, 'rollback');
  const readBack = await readDurableState(validated.ownerUserId, dependencies, validated.schemaVersion !== 1);
  if (!sameRows(ownerRows(readBack.rows, validated.ownerUserId), validated.before)
    || validated.schemaVersion !== 1 && !sameValue(readBack.cursorRecord, snapshotCursorRecord(validated))
    || validated.schemaVersion === 4 && readBack.generation !== validated.beforeGeneration
      && readBack.generation !== 'rollback:' + validated.restoreId) {
    throw new Error('Black Box restore rollback readback mismatch');
  }
  await checkpoint();
  dependencies.invalidateSyncCursor?.(validated.ownerUserId);
  dependencies.publish(stripLocalVersions(ownerRows(readBack.rows, validated.ownerUserId)));
}

export function decodeLocalBackupUiBlackBoxRestoreSnapshot(
  value: unknown,
  ownerUserId: string,
  sourceDigest: string,
): LocalBackupUiBlackBoxRestoreSnapshot {
  if (!isRecord(value) || value['ownerUserId'] !== ownerUserId || value['sourceDigest'] !== sourceDigest) {
    throw new Error('Black Box restore snapshot is invalid');
  }
  const version = value['schemaVersion'];
  const keys = ['schemaVersion', 'ownerUserId', 'sourceDigest', 'before', 'target'];
  if (version === 2) keys.push('beforeCursor');
  if (version === 3) keys.push('quarantineId', 'beforeCursorRecord');
  if (version === 4) keys.push('restoreId', 'beforeGeneration', 'cursor');
  if ((version !== 1 && version !== 2 && version !== 3 && version !== 4) || !hasExactKeys(value, keys)) {
    throw new Error('Black Box restore snapshot is invalid');
  }
  const beforeValue = value['before'];
  const targetValue = value['target'];
  if (!Array.isArray(beforeValue) || !Array.isArray(targetValue)
    || !beforeValue.every(isPersistedEntry) || !targetValue.every(isPersistedEntry)) {
    throw new Error('Black Box restore snapshot is invalid');
  }
  const before = sortRows(beforeValue);
  const target = sortRows(targetValue);
  if (!rowsBelongToOwner(before, ownerUserId) || !rowsBelongToOwner(target, ownerUserId)
    || !uniqueIds(before) || !uniqueIds(target)) {
    throw new Error('Black Box restore snapshot owner or identity is invalid');
  }
  const image = { ownerUserId, sourceDigest, before, target };
  if (version === 1) return { schemaVersion: 1, ...image };
  if (version === 2) return { schemaVersion: 2, ...image, beforeCursor: validateCursor(value['beforeCursor']) };

  if (version === 4) {
    const { restoreId, beforeGeneration, cursor } = value;
    if (!isUuid(restoreId) || beforeGeneration !== null && !isBlackBoxCursorGeneration(beforeGeneration)
      || !isRecord(cursor)) throw new Error('Black Box restore generation marker is invalid');
    if (hasExactKeys(cursor, ['beforeCursor'])) {
      return { schemaVersion: 4, ...image, restoreId, beforeGeneration, cursor: { beforeCursor: validateCursor(cursor['beforeCursor']) } };
    }
    if (!hasExactKeys(cursor, ['beforeCursorRecord'])) throw new Error('Black Box restore cursor marker is invalid');
    const beforeCursorRecord = validateEncodedCursor(cursor['beforeCursorRecord'], ownerUserId);
    return { schemaVersion: 4, ...image, restoreId, beforeGeneration, cursor: { beforeCursorRecord } };
  }

  const { quarantineId } = value;
  if (!isUuid(quarantineId)) throw new Error('Black Box restore quarantine ID is invalid');
  const beforeCursorRecord = validateEncodedCursor(value['beforeCursorRecord'], ownerUserId);
  return { schemaVersion: 3, ...image, quarantineId, beforeCursorRecord };
}

function validateEncodedCursor(beforeCursorRecord: unknown, ownerUserId: string): string {
  if (typeof beforeCursorRecord !== 'string' || beforeCursorRecord.length > 65_536) {
    throw new Error('Black Box restore quarantine marker is invalid');
  }
  const cursorKey = blackBoxSyncCursorKey(ownerUserId);
  const record: unknown = JSON.parse(beforeCursorRecord);
  if (encodeDamagedCursorRecord(record, cursorKey) !== beforeCursorRecord) {
    throw new Error('Black Box restore quarantine marker has a noncanonical record');
  }
  return beforeCursorRecord;
}

async function mutateExactOwnerState(
  snapshot: LocalBackupUiBlackBoxRestoreSnapshot,
  dependencies: LocalBackupUiBlackBoxRestoreDependencies,
  mode: 'apply' | 'rollback',
): Promise<number> {
  return await dependencies.withDatabase((db, storeName, metadataStoreName) => new Promise<number>((resolve, reject) => {
    const tx = db.transaction([storeName, metadataStoreName], 'readwrite');
    const store = tx.objectStore(storeName);
    const metadata = tx.objectStore(metadataStoreName);
    const cursorKey = blackBoxSyncCursorKey(snapshot.ownerUserId);
    const request = store.getAll();
    const cursorRequest = metadata.get(cursorKey);
    const generationKey = blackBoxCursorGenerationKey(snapshot.ownerUserId);
    const generationRequest = metadata.get(generationKey);
    const beforeCursorRecord = snapshotCursorRecord(snapshot);
    const quarantineId = restoreQuarantineId(snapshot);
    const archive = quarantineId ? {
      key: blackBoxCursorQuarantineKey(snapshot.ownerUserId, quarantineId),
      ownerUserId: snapshot.ownerUserId,
      sourceDigest: snapshot.sourceDigest,
      value: beforeCursorRecord,
    } : undefined;
    const archiveRequest = archive ? metadata.get(archive.key) : undefined;
    let failure: unknown = null;
    let putCount = 0;
    const mutate = () => {
      if (request.readyState !== 'done' || cursorRequest.readyState !== 'done' || generationRequest.readyState !== 'done'
        || archiveRequest && archiveRequest.readyState !== 'done') return;
      try {
        const rows = normalizePersistedRows(request.result);
        const current = ownerRows(rows, snapshot.ownerUserId);
        const currentCursorRecord: unknown = cursorRequest.result;
        const generation = readBlackBoxCursorGeneration(generationRequest.result, generationKey);
        const applyGeneration = snapshot.schemaVersion === 4 ? 'apply:' + snapshot.restoreId : null;
        const rollbackGeneration = snapshot.schemaVersion === 4 ? 'rollback:' + snapshot.restoreId : null;
        const matchesBefore = sameRows(current, snapshot.before)
          && (snapshot.schemaVersion === 1 || sameValue(currentCursorRecord, beforeCursorRecord));
        const appliedArchive = !!archive && sameValue(archiveRequest?.result, archive);
        const matchesTarget = sameRows(current, snapshot.target)
          && (snapshot.schemaVersion === 1 || currentCursorRecord === undefined);
        if (mode === 'apply') {
          const alreadyApplied = snapshot.schemaVersion === 4 ? generation === applyGeneration : appliedArchive;
          if (alreadyApplied && matchesTarget && (!archive || appliedArchive)) return;
          if (!matchesBefore || archiveRequest?.result !== undefined
            || snapshot.schemaVersion === 4 && generation !== snapshot.beforeGeneration) {
            throw new Error('Black Box restore preimage changed before commit');
          }
        } else {
          const priorGeneration = snapshot.schemaVersion !== 4 || generation === snapshot.beforeGeneration
            || generation === rollbackGeneration;
          if (matchesBefore && archiveRequest?.result === undefined && priorGeneration) return;
          if (!matchesTarget || archive && !appliedArchive
            || snapshot.schemaVersion === 4 && generation !== applyGeneration) {
            throw new Error('Black Box restore successor prevents rollback');
          }
        }
        const replacement = mode === 'apply' ? snapshot.target : snapshot.before;
        if (sameRows(current, replacement) && !archive) return;
        const foreignIds = new Set(rows.filter(row => row.userId !== snapshot.ownerUserId).map(row => row.id));
        if (replacement.some(row => foreignIds.has(row.id))) {
          throw new Error('Black Box restore foreign-owner collision');
        }
        const currentById = new Map(current.map(row => [row.id, row]));
        const replacementIds = new Set(replacement.map(row => row.id));
        for (const row of current) {
          if (!replacementIds.has(row.id)) store.delete(row.id);
        }
        for (const row of replacement) {
          const before = currentById.get(row.id);
          if (before && sameValue(before, row)) continue;
          store.put(row);
          putCount += 1;
        }
        if (mode === 'rollback' && beforeCursorRecord !== undefined) {
          metadata.put(beforeCursorRecord);
          if (archive) metadata.delete(archive.key);
        } else if (currentCursorRecord !== undefined) {
          if (archive) metadata.add({ ...archive, value: currentCursorRecord });
          metadata.delete(cursorKey);
        }
        const nextGeneration = mode === 'apply' ? applyGeneration : rollbackGeneration;
        metadata.put({ key: generationKey, value: nextGeneration ?? 'sync:' + crypto.randomUUID() });
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    request.onsuccess = cursorRequest.onsuccess = generationRequest.onsuccess = mutate;
    if (archiveRequest) archiveRequest.onsuccess = mutate;
    tx.oncomplete = () => resolve(putCount);
    tx.onerror = () => reject(failure ?? tx.error ?? new Error('Black Box restore transaction failed'));
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('Black Box restore transaction aborted'));
  }));
}

function readDurableState(
  ownerUserId: string,
  dependencies: LocalBackupUiBlackBoxRestoreDependencies,
  includeCursor = true,
): Promise<{ rows: LocalBackupUiBlackBoxPersistedEntry[]; cursorRecord: unknown; generation: string | null }> {
  return dependencies.withDatabase((db, storeName, metadataStoreName) => new Promise((resolve, reject) => {
    const tx = db.transaction(includeCursor ? [storeName, metadataStoreName] : storeName, 'readonly');
    const rows = tx.objectStore(storeName).getAll();
    const cursorKey = blackBoxSyncCursorKey(ownerUserId);
    const metadata = includeCursor ? tx.objectStore(metadataStoreName) : undefined;
    const cursor = metadata?.get(cursorKey);
    const generationKey = blackBoxCursorGenerationKey(ownerUserId);
    const generation = metadata?.get(generationKey);
    tx.oncomplete = () => {
      try {
        resolve({ rows: normalizePersistedRows(rows.result), cursorRecord: cursor?.result,
          generation: readBlackBoxCursorGeneration(generation?.result, generationKey) });
      } catch (error) {
        reject(error);
      }
    };
    tx.onerror = () => reject(tx.error ?? rows.error ?? cursor?.error);
    tx.onabort = () => reject(tx.error ?? new Error('Black Box restore read aborted'));
  }));
}

function snapshotCursorRecord(snapshot: LocalBackupUiBlackBoxRestoreSnapshot): Record<string, unknown> | undefined {
  if (snapshot.schemaVersion === 1) return undefined;
  const cursor = snapshot.schemaVersion === 4 ? snapshot.cursor : snapshot;
  if ('beforeCursorRecord' in cursor) return JSON.parse(cursor.beforeCursorRecord) as Record<string, unknown>;
  return cursor.beforeCursor === null ? undefined : {
    key: blackBoxSyncCursorKey(snapshot.ownerUserId), value: cursor.beforeCursor,
  };
}

function restoreQuarantineId(snapshot: LocalBackupUiBlackBoxRestoreSnapshot): string | undefined {
  if (snapshot.schemaVersion === 3) return snapshot.quarantineId;
  if (snapshot.schemaVersion === 4 && 'beforeCursorRecord' in snapshot.cursor) return snapshot.restoreId;
  return undefined;
}

function changesRestoreCheckpoint(snapshot: LocalBackupUiBlackBoxRestoreSnapshot): boolean {
  return restoreQuarantineId(snapshot) !== undefined || !sameRows(snapshot.before, snapshot.target);
}

function encodeDamagedCursorRecord(value: unknown, key: string): string {
  if (!isRecord(value) || value['key'] !== key) throw new Error('Black Box restore cursor evidence is invalid');
  let invalid = false;
  try {
    readCursorRecord(value, key);
  } catch {
    invalid = true;
  }
  if (!invalid) throw new Error('Black Box restore refuses to quarantine a valid checkpoint');
  const signature = canonicalizePersistedValue(value);
  const seen = new Set<object>();
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'object' && item !== null) {
      if (seen.has(item) || Array.isArray(item) && Object.keys(item).length !== item.length) {
        throw new Error('Black Box restore cursor evidence cannot round-trip');
      }
      seen.add(item);
    }
    return item;
  });
  if (json.length > 65_536 || canonicalizePersistedValue(JSON.parse(json)) !== signature) {
    throw new Error('Black Box restore cursor evidence cannot round-trip');
  }
  return json;
}

function readCursorRecord(value: unknown, key: string): LocalBackupUiBlackBoxRestoreCursor {
  if (value === undefined) return null;
  if (!isRecord(value) || !hasExactKeys(value, ['key', 'value']) || value['key'] !== key || value['value'] === null) {
    throw new Error('Black Box restore cursor record is invalid');
  }
  return validateCursor(value['value']);
}

function validateCursor(value: unknown): LocalBackupUiBlackBoxRestoreCursor {
  if (value === null) return null;
  const parsed = parseStoredSyncCursor(value);
  if (!parsed || !isValidBlackBoxCursor(parsed)
    || typeof value !== 'string' && (!isRecord(value) || !hasExactKeys(value, ['updatedAt', 'id']))) {
    throw new Error('Black Box restore cursor value is invalid');
  }
  return typeof value === 'string' ? value : parsed;
}

function validateBackupEntries(backup: BackupData, ownerUserId: string): LocalBackupUiBlackBoxPersistedEntry[] {
  const candidateEntries: unknown = backup?.blackBoxEntries;
  if (!Array.isArray(candidateEntries)
    || backup.tableCounts?.blackBoxEntries !== candidateEntries.length) {
    throw new Error('Black Box restore table count is invalid');
  }
  const entries = candidateEntries.map(entry => mapBackupEntry(entry, ownerUserId));
  if (!uniqueIds(entries)) throw new Error('Black Box restore entry IDs must be unique');
  return sortRows(entries);
}

function mapBackupEntry(
  entry: unknown,
  ownerUserId: string,
): LocalBackupUiBlackBoxPersistedEntry {
  if (!isRecord(entry) || !isUuid(entry.id) || entry.userId !== ownerUserId
    || !(entry.projectId === null || isUuid(entry.projectId)) || typeof entry.content !== 'string'
    || !isDate(entry.date) || !isTimestamp(entry.createdAt) || !isTimestamp(entry.updatedAt)
    || typeof entry.isRead !== 'boolean' || typeof entry.isCompleted !== 'boolean'
    || typeof entry.isArchived !== 'boolean'
    || !(entry.deletedAt === null || isTimestamp(entry.deletedAt))
    || !(entry.completedAt === undefined || entry.completedAt === null || isTimestamp(entry.completedAt))
    || !(entry.snoozeUntil === undefined || entry.snoozeUntil === null || isDate(entry.snoozeUntil))
    || !isOptionalNonnegativeInteger(entry.snoozeCount)
    || !(entry.focusMeta === undefined || isJsonValue(entry.focusMeta))) {
    throw new Error('Black Box restore contains a malformed entry');
  }
  const mapped: LocalBackupUiBlackBoxPersistedEntry = {
    id: entry.id, projectId: entry.projectId, userId: ownerUserId, content: entry.content,
    date: entry.date, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
    isRead: entry.isRead, isCompleted: entry.isCompleted, isArchived: entry.isArchived,
    deletedAt: entry.deletedAt,
  };
  copyDefined(mapped, entry, [
    'completedAt', 'snoozeUntil', 'snoozeCount', 'focusMeta',
  ]);
  return mapped;
}

function normalizePersistedRows(value: unknown): LocalBackupUiBlackBoxPersistedEntry[] {
  if (!Array.isArray(value) || !value.every(isPersistedEntry)) {
    throw new Error('Black Box restore durable rows are invalid');
  }
  return sortRows(value.map(row => dropUndefined(row)));
}

function isPersistedEntry(value: unknown): value is LocalBackupUiBlackBoxPersistedEntry {
  return isRecord(value) && isUuid(value['id'])
    && (value['projectId'] === null || isUuid(value['projectId']))
    && typeof value['userId'] === 'string' && value['userId'].length > 0
    && typeof value['content'] === 'string' && isDate(value['date'])
    && isTimestamp(value['createdAt']) && isTimestamp(value['updatedAt'])
    && typeof value['isRead'] === 'boolean' && typeof value['isCompleted'] === 'boolean'
    && typeof value['isArchived'] === 'boolean'
    && (value['deletedAt'] === null || isTimestamp(value['deletedAt']))
    && (value['_localVersion'] === undefined
      || isUuid(value['_localVersion'])
      || Number.isInteger(value['_localVersion']) && (value['_localVersion'] as number) >= 0);
}

function ownerRows(
  rows: LocalBackupUiBlackBoxPersistedEntry[],
  ownerUserId: string,
): LocalBackupUiBlackBoxPersistedEntry[] {
  return sortRows(rows.filter(row => row.userId === ownerUserId));
}
function sortRows(
  rows: LocalBackupUiBlackBoxPersistedEntry[],
): LocalBackupUiBlackBoxPersistedEntry[] {
  return [...rows].map(dropUndefined).sort((left, right) => left.id.localeCompare(right.id));
}
function stripLocalVersions(rows: LocalBackupUiBlackBoxPersistedEntry[]): BlackBoxEntry[] {
  return rows.map(({ _localVersion: _ignored, ...entry }) => entry);
}
function rowsBelongToOwner(rows: LocalBackupUiBlackBoxPersistedEntry[], ownerUserId: string) {
  return rows.every(row => row.userId === ownerUserId);
}
function uniqueIds(rows: LocalBackupUiBlackBoxPersistedEntry[]) {
  return new Set(rows.map(row => row.id)).size === rows.length;
}
function sameRows(left: LocalBackupUiBlackBoxPersistedEntry[], right: LocalBackupUiBlackBoxPersistedEntry[]) {
  return sameValue(sortRows(left), sortRows(right));
}
function sameValue(left: unknown, right: unknown) {
  return canonicalizePersistedValue(left) === canonicalizePersistedValue(right);
}
function dropUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}
function copyDefined(target: object, source: object, keys: string[]): void {
  const targetRecord = target as Record<string, unknown>;
  const sourceRecord = source as Record<string, unknown>;
  for (const key of keys) if (sourceRecord[key] !== undefined) targetRecord[key] = sourceRecord[key];
}
function requireOwnerAndDigest(ownerUserId: string, sourceDigest: string): void {
  if (!ownerUserId || !/^sha256:[a-f0-9]{64}$/.test(sourceDigest)) {
    throw new Error('Black Box restore owner or source digest is invalid');
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function hasExactKeys(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}
function isDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && new Date(`${value}T00:00:00.000Z`).toISOString().startsWith(value);
}
function isOptionalNonnegativeInteger(value: unknown): value is number | undefined {
  return value === undefined || typeof value === 'number' && Number.isInteger(value) && value >= 0;
}
function isJsonValue(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'boolean'
    || typeof value === 'number' && Number.isFinite(value)
    || Array.isArray(value) && value.every(isJsonValue)
    || isRecord(value) && Object.values(value).every(isJsonValue);
}
