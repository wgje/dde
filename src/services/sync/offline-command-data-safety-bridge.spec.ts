import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createOfflineSyncCommand } from './offline-sync-command-envelope';
import {
  buildOfflineCommandDataSafetyPackage,
  extractOfflineCommandStoreExportForRestore,
  preflightOfflineCommandStoreRestoreFromPackage,
  restoreOfflineCommandStoreFromPackage,
} from './offline-command-data-safety-bridge';
import { IndexedDbOfflineCommandStore } from './offline-command-store';
import type { OfflineCommandStoreExport, OfflineConflictEvidenceRecord } from './offline-command-store';
import { validateDataSafetyExportPackage } from '../data-safety-package';
import { collectConflictRestoreValidationErrors } from '../data-safety-conflict-restore.helpers';

const command = createOfflineSyncCommand({
  ownerUserId: 'owner-1',
  installationId: 'installation-1',
  deviceId: 'device-1',
  entityType: 'task',
  entityId: 'task-1',
  projectId: 'project-1',
  command: 'task.update',
  intent: { fields: ['content'] },
  normalizedResultPatch: { id: 'task-1', content: 'offline' },
  operationId: 'operation-1',
  nowMs: Date.parse('2026-11-14T00:00:00.000Z'),
});

const FIELD_VERSION = {
  logicalClock: { physicalMs: 1, logical: 0 },
  deviceId: 'device-1',
  operationId: 'operation-1',
};

type TestProjectionValue = {
  fields: Record<string, unknown>;
  fieldVersions: Record<string, unknown>;
  tombstone?: Record<string, unknown>;
  restoreVersion?: Record<string, unknown>;
};

function storeExport(conflictEvidence: OfflineConflictEvidenceRecord[] = []): OfflineCommandStoreExport<typeof command, TestProjectionValue> {
  return {
    schemaVersion: 1,
    ownerUserId: 'owner-1',
    projections: [{
      key: 'owner-1:projection:task:task-1',
      ownerUserId: 'owner-1',
      entityType: 'task',
      entityId: 'task-1',
      value: {
        fields: { id: 'task-1', projectId: 'project-1', content: 'offline' },
        fieldVersions: { id: FIELD_VERSION, content: FIELD_VERSION },
      },
      version: 2,
      updatedAt: '2026-11-14T00:00:00.000Z',
      schemaVersion: 1,
    }],
    commands: [{
      key: 'owner-1:command:operation-1',
      ownerUserId: 'owner-1',
      operationId: 'operation-1',
      entityType: 'task',
      entityId: 'task-1',
      command,
      status: 'pending',
      createdAt: '2026-11-14T00:00:00.000Z',
      updatedAt: '2026-11-14T00:00:00.000Z',
      schemaVersion: 1,
    }],
    audits: [],
    quarantine: [{
      key: 'owner-1:quarantine:q-1',
      ownerUserId: 'owner-1',
      reason: 'unknown-schema',
      raw: { source: 'legacy' },
      quarantinedAt: '2026-11-14T00:00:00.000Z',
      schemaVersion: 1,
    }],
    conflictEvidence,
  };
}

function localDataWithTask() {
  return {
    projects: [{ id: 'project-1' }],
    tasks: [{
      id: 'task-1',
      projectId: 'project-1',
      title: 'Preserve task title',
      content: 'before projection',
      status: 'todo',
      createdAt: '2026-11-13T00:00:00.000Z',
    }],
    connections: [],
    syncCursors: [],
  };
}

describe('offline-command-data-safety-bridge', () => {
  it('merges field-LWW projections into the authoritative task and restores the lossless command store', async () => {
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: storeExport(),
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      localData: localDataWithTask(),
      syncSnapshot: {
        syncState: { lastSyncTime: null, pendingCount: 0 },
        projectCursors: [],
        queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
      },
    });

    expect(pkg.localData.tasks).toEqual([{
      id: 'task-1',
      projectId: 'project-1',
      title: 'Preserve task title',
      content: 'offline',
      status: 'todo',
      createdAt: '2026-11-13T00:00:00.000Z',
      updatedAt: '2026-11-14T00:00:00.000Z',
    }]);
    expect(pkg.localState.retryQueue).toEqual([]);
    expect(pkg.localState.legacyRetryReview).toEqual([]);
    expect(pkg.localState.conflicts).toEqual([]);
    expect(pkg.replayLog.find(entry => entry.operationId === 'operation-1')).toBeUndefined();
    expect(pkg.replayPlan.summary.retryQueue).toBe(0);
    expect(extractOfflineCommandStoreExportForRestore(pkg)).toEqual(storeExport());
    expect(validateDataSafetyExportPackage(pkg)).toMatchObject({ valid: true, errors: [] });

    const target = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'bridge-task-content-round-trip' });
    await expect(restoreOfflineCommandStoreFromPackage(pkg, target)).resolves.toBe(true);
    const restored = await target.exportOwner('owner-1');
    expect(restored.projections[0]?.value).toEqual(storeExport().projections[0]!.value);
    expect(restored.commands).toEqual(storeExport().commands);
  });

  it('merges tombstone projections without replacing authoritative identity or unrelated task fields', () => {
    const source = storeExport();
    source.projections[0] = {
      ...source.projections[0]!,
      value: {
        fields: { content: 'deleted content' },
        fieldVersions: { content: FIELD_VERSION },
        tombstone: { ...FIELD_VERSION, operationId: 'operation-delete' },
      },
      tombstone: true,
      updatedAt: '2026-11-14T00:00:05.000Z',
    };
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: source,
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      localData: localDataWithTask(),
      syncSnapshot: {
        syncState: { lastSyncTime: null, pendingCount: 0 }, projectCursors: [],
        queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
      },
    });

    expect(pkg.localData.tasks).toEqual([{
      id: 'task-1',
      projectId: 'project-1',
      title: 'Preserve task title',
      content: 'deleted content',
      status: 'todo',
      createdAt: '2026-11-13T00:00:00.000Z',
      updatedAt: '2026-11-14T00:00:05.000Z',
      deleted: true,
    }]);
    expect(pkg.localData.tasks[0]).not.toHaveProperty('fields');
    expect(pkg.localData.tasks[0]).not.toHaveProperty('fieldVersions');
    expect(pkg.localData.tasks[0]).not.toHaveProperty('tombstone');
    expect(extractOfflineCommandStoreExportForRestore(pkg)).toEqual(source);
  });

  it('keeps partial projections out of localData when no authoritative local row exists', () => {
    const source = storeExport();
    source.projections[0] = {
      ...source.projections[0]!,
      value: {
        fields: { id: 'task-1', content: 'partial only' },
        fieldVersions: { content: FIELD_VERSION },
      },
    };
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: source,
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      localData: { projects: [{ id: 'project-1' }], tasks: [], connections: [], syncCursors: [] },
      syncSnapshot: {
        syncState: { lastSyncTime: null, pendingCount: 0 }, projectCursors: [],
        queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
      },
    });

    expect(pkg.localData.tasks).toEqual([]);
    expect(extractOfflineCommandStoreExportForRestore(pkg)?.projections).toEqual(source.projections);
  });

  it.each(['task.update', 'task.delete'] as const)('keeps %s commands out of legacy RetryQueue and replay log', commandKind => {
    const routedCommand = createOfflineSyncCommand({
      ownerUserId: 'owner-1', installationId: 'installation-1', deviceId: 'device-1',
      entityType: 'task', entityId: 'task-1', projectId: 'project-1', command: commandKind,
      intent: commandKind === 'task.update' ? { fields: ['content'] } : {},
      normalizedResultPatch: commandKind === 'task.update'
        ? { id: 'task-1', content: 'offline' }
        : { id: 'task-1' },
      operationId: `operation-${commandKind.replace('.', '-')}`,
      nowMs: Date.parse('2026-11-14T00:00:00.000Z'),
    });
    const source = storeExport();
    source.commands[0] = {
      ...source.commands[0]!,
      key: `owner-1:command:${routedCommand.operationId}`,
      operationId: routedCommand.operationId,
      command: routedCommand,
      status: 'pending',
    };
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: source,
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      localData: localDataWithTask(),
      syncSnapshot: {
        syncState: { lastSyncTime: null, pendingCount: 0 }, projectCursors: [],
        queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
      },
    });

    expect(pkg.localState.retryQueue).toEqual([]);
    expect(pkg.localState.legacyRetryReview).toEqual([]);
    expect(pkg.replayLog.find(entry => entry.operationId === routedCommand.operationId)).toBeUndefined();
    expect(extractOfflineCommandStoreExportForRestore(pkg)).toEqual(source);
    expect(validateDataSafetyExportPackage(pkg)).toMatchObject({ valid: true, errors: [] });
  });

  it('keeps rejected commands in command/quarantine evidence without rewriting legacy queues', () => {
    const source = storeExport();
    source.commands[0] = {
      ...source.commands[0]!,
      status: 'rejected',
      command: { ...command, status: 'rejected' },
      updatedAt: '2026-11-14T00:00:03.000Z',
    };
    const legacyRetry = {
      id: 'old-queue-id', operationId: command.operationId, type: 'task', operation: 'upsert',
      data: {
        id: command.entityId, title: 'Queued legacy task', content: 'queued before rejection',
        stage: 0, parentId: null, order: 0, rank: 10000, status: 'active', x: 0, y: 0,
        createdDate: '2026-11-13T00:00:00.000Z', updatedAt: '2026-11-13T00:00:00.000Z',
      },
      createdAt: 1, retryCount: 4, sourceUserId: command.ownerUserId, projectId: command.projectId,
    };
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: source,
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: command.ownerUserId,
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      localData: localDataWithTask(),
      localState: { retryQueue: [legacyRetry] },
      syncSnapshot: {
        syncState: { lastSyncTime: null, pendingCount: 1 }, projectCursors: [],
        queueCounts: { retryQueue: 1, actionQueue: 0, deadLetters: 0 },
      },
    });

    expect(pkg.localState.retryQueue).toEqual([legacyRetry]);
    expect(pkg.localState.legacyRetryReview).toEqual([]);
    expect(pkg.replayLog.find(entry => entry.operationId === command.operationId)).toBeUndefined();
    const embedded = extractOfflineCommandStoreExportForRestore(pkg);
    expect(embedded?.commands).toEqual(source.commands);
    expect(embedded?.quarantine).toEqual(source.quarantine);
    expect(validateDataSafetyExportPackage(pkg)).toMatchObject({ valid: true, errors: [] });
  });
  it('extracts the complete owner-scoped command store for restore', () => {
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: storeExport(),
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      syncSnapshot: { syncState: { lastSyncTime: null, pendingCount: 0 }, projectCursors: [], queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 } },
    });

    expect(extractOfflineCommandStoreExportForRestore(pkg)).toEqual(storeExport());
  });

  it('exports full conflict evidence into conflicts, replay audit, and the restorable store payload', () => {
    const losingCommand = createOfflineSyncCommand({
      ownerUserId: 'owner-1', installationId: 'installation-1', deviceId: 'device-a',
      entityType: 'task', entityId: 'task-1', command: 'task.update', intent: { field: 'content' },
      normalizedResultPatch: { id: 'task-1', content: 'losing' }, operationId: 'operation-loser', nowMs: 10,
    });
    const winningCommand = createOfflineSyncCommand({
      ownerUserId: 'owner-1', installationId: 'installation-1', deviceId: 'device-b',
      entityType: 'task', entityId: 'task-1', command: 'task.update', intent: { field: 'content' },
      normalizedResultPatch: { id: 'task-1', content: 'winning' }, operationId: 'operation-winner', nowMs: 20,
    });
    const evidence = {
      entityId: 'task-1', field: 'content', reason: 'older-field-write' as const,
      losingOperationId: losingCommand.operationId, winningOperationId: winningCommand.operationId,
      losingValue: 'losing', winningValue: 'winning', losingCommand, winningCommand,
      losingVersion: { logicalClock: losingCommand.logicalClock, deviceId: losingCommand.deviceId, operationId: losingCommand.operationId, command: losingCommand },
      winningVersion: { logicalClock: winningCommand.logicalClock, deviceId: winningCommand.deviceId, operationId: winningCommand.operationId, command: winningCommand },
    };
    const conflictRecord: OfflineConflictEvidenceRecord<typeof evidence> = {
      key: 'owner-1:conflict:conflict-1', ownerUserId: 'owner-1', conflictId: 'conflict-1',
      entityType: 'task', entityId: 'task-1', losingOperationId: losingCommand.operationId,
      winningOperationId: winningCommand.operationId, evidence, capturedAt: '2026-11-14T00:00:00.000Z', schemaVersion: 1,
    };
    const exportedStore = storeExport([conflictRecord]);
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: exportedStore,
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      localData: { projects: [{ id: 'project-1' }], tasks: [], connections: [], syncCursors: [] },
      syncSnapshot: { syncState: { lastSyncTime: null, pendingCount: 0 }, projectCursors: [], queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 } },
    });

    expect(pkg.localState.conflicts).toEqual([]);
    const replay = pkg.replayLog.find(entry => entry.operationId === 'conflict-1');
    expect(replay?.conflict?.localSnapshot).toMatchObject({ operationId: 'operation-loser', command: losingCommand, value: 'losing' });
    expect(replay?.conflict?.remoteSnapshot).toMatchObject({ operationId: 'operation-winner', command: winningCommand, value: 'winning' });
    expect(replay?.rpc.raw).toEqual(evidence);
    expect(extractOfflineCommandStoreExportForRestore(pkg)?.conflictEvidence).toEqual([conflictRecord]);
    expect(validateDataSafetyExportPackage(pkg)).toMatchObject({ valid: true, errors: [] });
    expect(collectConflictRestoreValidationErrors(pkg)).toEqual([]);
  });


  it('restores the embedded command store and preserves both conflict commands', async () => {
    const losingCommand = createOfflineSyncCommand({
      ownerUserId: 'owner-1', installationId: 'installation-1', deviceId: 'device-a',
      entityType: 'task', entityId: 'task-1', command: 'task.update', intent: { field: 'content' },
      normalizedResultPatch: { id: 'task-1', content: 'losing' }, operationId: 'operation-loser', nowMs: 10,
    });
    const winningCommand = createOfflineSyncCommand({
      ownerUserId: 'owner-1', installationId: 'installation-1', deviceId: 'device-b',
      entityType: 'task', entityId: 'task-1', command: 'task.update', intent: { field: 'content' },
      normalizedResultPatch: { id: 'task-1', content: 'winning' }, operationId: 'operation-winner', nowMs: 20,
    });
    const evidence = {
      reason: 'older-field-write' as const,
      losingOperationId: losingCommand.operationId,
      winningOperationId: winningCommand.operationId,
      losingCommand,
      winningCommand,
      losingValue: 'losing',
      winningValue: 'winning',
    };
    const conflictEvidence: OfflineConflictEvidenceRecord<typeof evidence> = {
      key: 'owner-1:conflict:restore-1', ownerUserId: 'owner-1', conflictId: 'restore-1',
      entityType: 'task', entityId: 'task-1', losingOperationId: losingCommand.operationId,
      winningOperationId: winningCommand.operationId, evidence,
      capturedAt: '2026-11-14T00:00:00.000Z', schemaVersion: 1,
    };
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: storeExport([conflictEvidence]),
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      syncSnapshot: { syncState: { lastSyncTime: null, pendingCount: 0 }, projectCursors: [], queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 } },
    });
    const target = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'bridge-restore-round-trip' });

    await expect(restoreOfflineCommandStoreFromPackage(pkg, target)).resolves.toBe(true);
    const restored = await target.exportOwner('owner-1');
    expect(restored.conflictEvidence).toEqual([conflictEvidence]);
    expect(restored.conflictEvidence?.[0]?.evidence).toMatchObject({
      losingCommand,
      winningCommand,
      losingValue: 'losing',
      winningValue: 'winning',
    });
  });
  it('preflights current-store conflicts without business writes after the target exists', async () => {
    const target = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'bridge-preflight-conflict',
    });
    const foreign = storeExport();
    foreign.ownerUserId = 'owner-2';
    foreign.projections = [];
    foreign.commands = [];
    foreign.quarantine = [{
      key: 'shared-quarantine-key',
      ownerUserId: 'owner-2',
      reason: 'foreign',
      raw: { foreign: true },
      quarantinedAt: '2026-11-14T00:00:00.000Z',
      schemaVersion: 1,
    }];
    await target.restoreOwner(foreign);
    const exported = storeExport();
    exported.quarantine = [{
      key: 'shared-quarantine-key',
      ownerUserId: null,
      reason: 'incoming',
      raw: { incoming: true },
      quarantinedAt: '2026-11-14T00:00:00.000Z',
      schemaVersion: 1,
    }];
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: exported,
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      syncSnapshot: {
        syncState: { lastSyncTime: null, pendingCount: 0 },
        projectCursors: [],
        queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
      },
    });
    const writes = [
      vi.spyOn(IDBObjectStore.prototype, 'put'),
      vi.spyOn(IDBObjectStore.prototype, 'delete'),
      vi.spyOn(IDBObjectStore.prototype, 'add'),
      vi.spyOn(IDBObjectStore.prototype, 'clear'),
    ];

    try {
      await expect(preflightOfflineCommandStoreRestoreFromPackage(pkg, target))
        .rejects.toThrow(/restore key conflict/i);
      expect(writes.every(spy => spy.mock.calls.length === 0)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });
  it('retains ownerless quarantine diagnostics without weakening owner fences', () => {
    const exported = storeExport();
    exported.quarantine = [{
      key: 'global:quarantine:q-1', ownerUserId: null, reason: 'future-command',
      raw: { command: 'future.v2' }, quarantinedAt: '2026-11-14T00:00:00.000Z', schemaVersion: 1,
    }];
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: exported,
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      localData: { projects: [{ id: 'project-1' }], tasks: [], connections: [], syncCursors: [] },
      syncSnapshot: { syncState: { lastSyncTime: null, pendingCount: 0 }, projectCursors: [], queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 } },
    });
    expect(validateDataSafetyExportPackage(pkg)).toMatchObject({ valid: true, errors: [] });
    expect(extractOfflineCommandStoreExportForRestore(pkg)?.quarantine).toEqual([
      expect.objectContaining({ ownerUserId: null, reason: 'future-command' }),
    ]);
  });
  it.each([
    ['missing quarantine evidence', (embedded: OfflineCommandStoreExport) => {
      delete (embedded.quarantine[0] as { raw?: unknown }).raw;
    }],
    ['mismatched audit key', (embedded: OfflineCommandStoreExport) => {
      embedded.audits.push({
        key: 'owner-1:audit:different-operation',
        ownerUserId: 'owner-1',
        operationId: 'operation-1',
        entityType: 'task',
        entityId: 'task-1',
        operation: 'task.update',
        localTimestamp: '2026-11-14T00:00:00.000Z',
        schemaVersion: 1,
      });
    }],
    ['foreign nested record owner', (embedded: OfflineCommandStoreExport) => {
      embedded.audits.push({
        key: 'owner-2:audit:operation-1',
        ownerUserId: 'owner-2',
        operationId: 'operation-1',
        entityType: 'task',
        entityId: 'task-1',
        operation: 'task.update',
        localTimestamp: '2026-11-14T00:00:00.000Z',
        schemaVersion: 1,
      });
    }],
  ])('rejects malformed nested command-store records on extraction: %s', (_label, mutate) => {
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: storeExport(),
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      syncSnapshot: {
        syncState: { lastSyncTime: null, pendingCount: 0 },
        projectCursors: [],
        queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
      },
    });
    const meta = pkg.localData.meta as Record<string, unknown>;
    mutate(meta.offlineCommandStore as OfflineCommandStoreExport);

    expect(extractOfflineCommandStoreExportForRestore(pkg)).toBeNull();
  });
  it('rejects a cross-owner store export before building a package', () => {
    expect(() => buildOfflineCommandDataSafetyPackage({
      storeExport: { ...storeExport(), ownerUserId: 'owner-2' },
      exportedAt: '2026-11-14T00:00:00.000Z',
      ownerUserId: 'owner-1',
      app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      localData: { projects: [{ id: 'project-1' }], tasks: [], connections: [], syncCursors: [] },
      syncSnapshot: { syncState: { lastSyncTime: null, pendingCount: 0 }, projectCursors: [], queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 } },
    })).toThrow('owner mismatch');
  });
});