import { Injector } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../models';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import {
  ConflictStorageService,
  createProjectConflictRecordFingerprint,
  type ConflictRecord,
  type OperationConflictRecord,
} from './conflict-storage.service';
import { MAX_CONFLICT_RECORD_BYTES } from './conflict-storage-capacity.helpers';
import { stableStringify } from './conflict-storage-evidence.helpers';
import { sha256HexUtf8 } from '../utils/sha256';
import {
  createProjectConflictHandoffPayloadDigest,
  createProjectConflictHandoffReservationId,
  isCanonicalProjectConflictHandoffAction,
} from './project-operation-conflict-retry-settlement.controller';
import type { ProjectPayload, QueuedAction } from './action-queue.types';

const owner = 'digest-compaction-owner';
const projectId = 'digest-compaction-project';
const timestamp = '2026-12-03T00:00:00.000Z';

function project(name: string, description = ''): Project {
  return {
    id: projectId,
    name,
    description,
    createdDate: timestamp,
    updatedAt: timestamp,
    version: 1,
    tasks: [],
    connections: [],
  };
}

function conflict(name = 'Original decision', description = ''): ConflictRecord {
  return {
    projectId,
    ownerUserId: owner,
    localProject: project(name, description),
    remoteProject: project('Remote decision'),
    remoteSnapshotFresh: true,
    localVersion: 1,
    remoteVersion: 2,
    conflictedAt: timestamp,
    reason: 'version_mismatch',
    operationConflicts: [],
  };
}

function operation(operationId: string): OperationConflictRecord {
  return {
    actionId: `action-${operationId}`,
    operationId,
    actionType: 'task:update',
    entityType: 'task',
    entityId: 'task-a',
    projectId,
    localEntity: { id: 'task-a', content: 'local' } as never,
    remoteEntity: { id: 'task-a', content: 'remote' } as never,
    message: 'Remote newer',
    reason: 'remote-newer',
    conflictedAt: timestamp,
  };
}

function legacyRecordFingerprint(record: ConflictRecord): string {
  return stableStringify({
    projectId: record.projectId,
    ownerUserId: record.ownerUserId ?? null,
    localProject: record.localProject,
    remoteProject: record.remoteProject ?? null,
    remoteSnapshotFresh: record.remoteSnapshotFresh === true,
    conflictedAt: record.conflictedAt,
    localVersion: record.localVersion,
    remoteVersion: record.remoteVersion ?? null,
    reason: record.reason,
    decisionGeneration: record.decisionGeneration ?? null,
    conflictedFields: [...(record.conflictedFields ?? [])].sort(),
    pendingTaskDeleteIds: [...(record.pendingTaskDeleteIds ?? [])].sort(),
    pendingTaskDeleteBaseUpdatedAtMap: Object.fromEntries(
      Object.entries(record.pendingTaskDeleteBaseUpdatedAtMap ?? {})
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([taskId, value]) => [taskId, value ?? null]),
    ),
    operationConflicts: [...(record.operationConflicts ?? [])]
      .sort((left, right) => (left.operationId ?? '').localeCompare(right.operationId ?? '')),
  });
}

describe('conflict digest compaction (real IndexedDB)', () => {
  let service: ConflictStorageService;
  let injector: Injector;

  function buildService(sentry?: { captureMessage: ReturnType<typeof vi.fn> }): ConflictStorageService {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    injector = Injector.create({
      providers: [
        ConflictStorageService,
        { provide: AuthService, useValue: { currentUserId: () => owner } },
        { provide: LoggerService, useValue: { category: () => logger } },
        ...(sentry ? [{ provide: SentryLazyLoaderService, useValue: sentry }] : []),
      ],
    });
    return injector.get(ConflictStorageService);
  }

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    service = buildService();
  });

  afterEach(async () => {
    await service.closeStorageConnections();
    (injector as Injector & { destroy(): void }).destroy();
    vi.unstubAllGlobals();
  });

  async function overwriteDurableConflict(record: ConflictRecord): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('nanoflow-conflicts');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(['conflicts'], 'readwrite');
      transaction.objectStore('conflicts').put({
        ...record,
        scopedId: `${owner}::${projectId}`,
      });
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    db.close();
  }

  it('matches the standard SHA-256 vector for canonical digests', () => {
    expect(sha256HexUtf8('abc'))
      .toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('does not require a legacy archive for compact receipts without raw evidence', async () => {
    const record = conflict('Compact receipt');
    const fingerprint = createProjectConflictRecordFingerprint(record);
    record.retiredLocalHandoffs = [{
      ownerUserId: owner,
      projectId,
      actionId: 'compact-action',
      operationId: 'compact-operation',
      payloadDigest: fingerprint,
      conflictFingerprint: fingerprint,
      reservationId: 'compact-reservation',
    }];
    expect(await service.saveConflict(record)).toBe(true);
    const exported = await service.getAllConflicts({
      includeResolved: true,
      includeLegacyDigestEvidence: true,
    });
    expect(exported[0]?.legacyDigestEvidence).toBeUndefined();
  });

  it('keeps new handoff digests bounded across nested retired receipts', () => {
    const record = conflict('Nested payload', 'x'.repeat(20_000));
    for (let index = 0; index < 7; index += 1) {
      const payload: ProjectPayload = {
        project: record.localProject,
        sourceUserId: owner,
        conflictHandoff: { conflictRecord: record },
      };
      const payloadDigest = createProjectConflictHandoffPayloadDigest(payload);
      const conflictFingerprint = createProjectConflictRecordFingerprint(record);
      expect(payloadDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(conflictFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
      record.retiredLocalHandoffs = [
        ...(record.retiredLocalHandoffs ?? []),
        {
          ownerUserId: owner,
          projectId,
          actionId: `action-${index}`,
          operationId: `operation-${index}`,
          payloadDigest,
          conflictFingerprint,
          reservationId: `reservation-${index}`,
        },
      ];
    }
    expect(JSON.stringify(record).length).toBeLessThan(60_000);
  });

  it('archives legacy raw receipt digests before compacting an over-budget durable record', async () => {
    expect(await service.saveConflict(conflict('Initial'))).toBe(true);
    const legacyRawValues: string[] = [];
    const receipts = Array.from({ length: 7 }, (_, index) => {
      const payloadDigest = JSON.stringify({
        conflictHandoff: {
          legacyBlob: 'p'.repeat(500_000 + index * 250_000),
        },
      });
      const conflictFingerprint = JSON.stringify({
        conflictedAt: timestamp,
        legacyBlob: 'f'.repeat(50_000 + index * 10_000),
      });
      legacyRawValues.push(payloadDigest, conflictFingerprint);
      return {
        ownerUserId: owner,
        projectId,
        actionId: `legacy-action-${index}`,
        operationId: `legacy-operation-${index}`,
        payloadDigest,
        conflictFingerprint,
        reservationId: `legacy-reservation-${index}`,
      };
    });
    const legacyRecord = { ...conflict('Legacy raw'), retiredLocalHandoffs: receipts };
    expect(JSON.stringify(legacyRecord).length).toBeGreaterThan(MAX_CONFLICT_RECORD_BYTES);
    await overwriteDurableConflict(legacyRecord);

    expect(await service.saveConflict({
      ...conflict('New conflict'),
      operationConflicts: [operation('new-operation')],
    })).toBe(true);

    const stored = await service.getConflict(projectId, { includeResolved: true });
    expect(stored).not.toBeNull();
    expect(stored?.retiredLocalHandoffs).toHaveLength(7);
    expect(stored?.retiredLocalHandoffs?.every(receipt =>
      /^sha256:[a-f0-9]{64}$/.test(receipt.payloadDigest)
      && /^sha256:[a-f0-9]{64}$/.test(receipt.conflictFingerprint))).toBe(true);
    expect(JSON.stringify(stored).length).toBeLessThan(MAX_CONFLICT_RECORD_BYTES);
    expect(stored?.operationConflicts?.some(item => item.operationId === 'new-operation')).toBe(true);

    const withoutArchive = await service.getAllConflicts({ includeResolved: true });
    expect(withoutArchive[0]?.legacyDigestEvidence).toBeUndefined();

    const withArchive = await service.getAllConflicts({
      includeResolved: true,
      includeLegacyDigestEvidence: true,
    });
    const evidence = withArchive[0]?.legacyDigestEvidence ?? [];
    expect(evidence).toHaveLength(14);
    expect(new Set(evidence.map(entry => entry.raw))).toEqual(new Set(legacyRawValues));
    expect(evidence.every(entry => /^sha256:[a-f0-9]{64}$/.test(entry.digest))).toBe(true);
  });

  it('keeps archived legacy digest evidence exportable after reopening storage', async () => {
    expect(await service.saveConflict(conflict('Exportable legacy'))).toBe(true);
    const raw = JSON.stringify({ conflictHandoff: { legacyBlob: 'e'.repeat(20_000) } });
    const rawFingerprint = JSON.stringify({ conflictedAt: timestamp, legacyBlob: 'f'.repeat(4_000) });
    await overwriteDurableConflict({
      ...conflict('Exportable legacy'),
      retiredLocalHandoffs: [{
        ownerUserId: owner,
        projectId,
        actionId: 'export-action',
        operationId: 'export-operation',
        payloadDigest: raw,
        conflictFingerprint: rawFingerprint,
        reservationId: 'export-reservation',
      }],
    });
    expect(await service.saveConflict({
      ...conflict('Reopened conflict'),
      operationConflicts: [operation('reopen-operation')],
    })).toBe(true);

    await service.closeStorageConnections();
    service = buildService();
    const reopened = await service.getAllConflicts({
      includeResolved: true,
      includeLegacyDigestEvidence: true,
    });
    expect(reopened[0]?.legacyDigestEvidence?.map(entry => entry.raw).sort())
      .toEqual([raw, rawFingerprint].sort());
  });

  it('reports bounded capacity failures without leaking owner or project identifiers', async () => {
    await service.closeStorageConnections();
    (injector as Injector & { destroy(): void }).destroy();
    const sentry = { captureMessage: vi.fn() };
    service = buildService(sentry);
    const oversized = conflict('Oversized new evidence');
    oversized.operationConflicts = [{
      ...operation('oversized-operation'),
      localEntity: { id: 'task-a', content: 'x'.repeat(MAX_CONFLICT_RECORD_BYTES) } as never,
    }];

    expect(await service.saveConflict(oversized)).toBe(false);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    const [message, rawOptions] = sentry.captureMessage.mock.calls[0] as [string, {
      tags: Record<string, string>;
      extra: Record<string, unknown>;
    }];
    expect(message).toBe('conflict_storage_failure');
    expect(rawOptions.tags).toEqual({ operation: 'conflictStorage', failureClass: 'capacity' });
    expect(rawOptions.extra).toEqual({
      byteLength: expect.any(Number),
      legacyCompacted: false,
    });
    expect(JSON.stringify(rawOptions)).not.toContain(projectId);
    expect(JSON.stringify(rawOptions)).not.toContain(owner);
  });

  it('still recognizes an active handoff whose reservation id used legacy raw digests', () => {
    const legacyConflict = conflict('Legacy active handoff');
    const payload: ProjectPayload = {
      project: legacyConflict.localProject,
      sourceUserId: owner,
      conflictHandoff: { conflictRecord: legacyConflict },
    };
    const legacyPayloadDigest = stableStringify(payload);
    const legacyConflictFingerprint = legacyRecordFingerprint(legacyConflict);
    const operationId = '11111111-1111-4111-8111-111111111111';
    const actionId = '22222222-2222-4222-8222-222222222222';
    const reservationId = createProjectConflictHandoffReservationId(
      operationId,
      legacyPayloadDigest,
      legacyConflictFingerprint,
    );
    const action: QueuedAction = {
      id: actionId,
      operationId,
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload,
      timestamp: 1,
      retryCount: 0,
      syncState: 'held',
      localHandoff: {
        kind: 'resolved-project-conflict',
        state: 'reserved',
        ownerUserId: owner,
        projectId,
        actionId,
        operationId,
        payloadDigest: legacyPayloadDigest,
        conflictFingerprint: legacyConflictFingerprint,
        reservationId,
      },
    };
    expect(isCanonicalProjectConflictHandoffAction(action, owner)).toBe(true);
  });
});
