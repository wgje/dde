import { describe, expect, it } from 'vitest';
import {
  LEGACY_UNKNOWN_OWNER_USER_ID,
  createProjectConflictRecordFingerprint,
  getConflictFallbackKey,
  isConflictRecordVisible,
  mergeConflictRecords,
  selectPreferredConflictRecord,
  toStoredConflictRecord,
  type ConflictRecord,
} from './conflict-storage.helpers';
import { mergeConflictStorageSources } from './conflict-storage-source-merge.helpers';
import { isRestorableConflictRecord } from './import-backup-conversion.helpers';

function createConflictRecord(overrides: Partial<ConflictRecord> = {}): ConflictRecord {
  return {
    projectId: 'proj-a',
    ownerUserId: 'user-a',
    localProject: { id: 'proj-a', name: 'Project A', tasks: [], connections: [] } as never,
    conflictedAt: '2026-03-30T00:00:00.000Z',
    localVersion: 1,
    reason: 'version_mismatch',
    ...overrides,
  };
}

describe('conflict storage helpers', () => {
  it('isolates ownerless legacy records into the unknown-owner scoped bucket', () => {
    const record = toStoredConflictRecord(createConflictRecord({ ownerUserId: undefined }));

    expect(record.ownerUserId).toBe(LEGACY_UNKNOWN_OWNER_USER_ID);
    expect(record.scopedId).toBe(`${LEGACY_UNKNOWN_OWNER_USER_ID}::proj-a`);
  });

  it('merges field-level evidence without rewriting the frozen handoff fingerprint', () => {
    const evidence = [{
      entityType: 'task' as const, entityId: 'task-1', field: 'title',
      localValue: '"Local"', remoteValue: '"Remote"',
      localUpdatedAt: '2026-03-30T00:00:00.000Z', remoteUpdatedAt: '2026-03-31T00:00:00.000Z',
      baseUpdatedAt: null, baseEvidence: 'unavailable' as const,
      valueTruncated: false, source: 'project-sync' as const,
    }];
    const existing = createConflictRecord({ fieldConflicts: evidence });
    const incoming = createConflictRecord({
      fieldConflicts: [...evidence, {
        ...evidence[0], entityId: 'task-2', localValue: '"Plan"', remoteValue: '"Plan B"',
      }],
    });

    const fingerprint = createProjectConflictRecordFingerprint(existing);
    const merged = mergeConflictRecords(existing, incoming);

    expect(merged.fieldConflicts).toHaveLength(2);
    expect(createProjectConflictRecordFingerprint(merged)).toBe(fingerprint);
  });

  it('does not let an empty follow-up capture erase known conflicted fields', () => {
    const existing = createConflictRecord({ conflictedFields: ['title'] });
    const incoming = createConflictRecord({ conflictedFields: [] });

    expect(mergeConflictRecords(existing, incoming).conflictedFields).toEqual(['title']);
  });

  it('keeps explicit owners in scoped record ids', () => {
    const record = toStoredConflictRecord(createConflictRecord({
      ownerUserId: 'user-b',
      projectId: 'proj-shared',
    }));

    expect(record.ownerUserId).toBe('user-b');
    expect(record.scopedId).toBe('user-b::proj-shared');
  });

  it('builds scoped fallback keys without leaking legacy unknown-owner records into user buckets', () => {
    expect(getConflictFallbackKey('proj-a', 'user-a')).toBe('nanoflow.conflict.user-a.proj-a');
    expect(getConflictFallbackKey('proj-a', LEGACY_UNKNOWN_OWNER_USER_ID)).toBe('nanoflow.conflict.proj-a');
  });

  it('treats only explicit matching-owner records as visible', () => {
    expect(isConflictRecordVisible(createConflictRecord({ ownerUserId: 'user-a' }), 'user-a')).toBe(true);
    expect(isConflictRecordVisible(createConflictRecord({ ownerUserId: 'user-b' }), 'user-a')).toBe(false);
    expect(isConflictRecordVisible(createConflictRecord({ ownerUserId: undefined }), 'user-a')).toBe(false);
    expect(isConflictRecordVisible(null, 'user-a')).toBe(false);
  });

  it('prefers the fallback record when it is newer than the indexed record', () => {
    const indexed = createConflictRecord({
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 5,
    });
    const fallback = createConflictRecord({
      conflictedAt: '2026-03-31T00:00:00.000Z',
      localVersion: 1,
    });

    expect(selectPreferredConflictRecord(indexed, fallback)).toBe(fallback);
  });

  it('uses localVersion as a tie-breaker when conflict timestamps match', () => {
    const indexed = createConflictRecord({
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 2,
    });
    const fallback = createConflictRecord({
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 3,
    });

    expect(selectPreferredConflictRecord(indexed, fallback)).toBe(fallback);
  });

  it('does not carry a fresh remote snapshot into a newer local-only conflict record', () => {
    const existing = createConflictRecord({
      remoteProject: {
        id: 'proj-a',
        name: 'Old remote',
        tasks: [],
        connections: [],
      } as never,
      remoteSnapshotFresh: true,
      remoteVersion: 3,
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 2,
    });
    const incoming = createConflictRecord({
      localProject: {
        id: 'proj-a',
        name: 'New local only',
        tasks: [],
        connections: [],
      } as never,
      conflictedAt: '2026-03-31T00:00:00.000Z',
      localVersion: 4,
    });

    const merged = mergeConflictRecords(existing, incoming);

    expect(merged.remoteSnapshotFresh).toBe(false);
    expect(merged.remoteProject).toBeUndefined();
    expect(merged.remoteVersion).toBeUndefined();
  });

  it('keeps an existing fresh remote snapshot when appending operation-level evidence', () => {
    const existing = createConflictRecord({
      remoteProject: {
        id: 'proj-a',
        name: 'Fresh remote',
        tasks: [],
        connections: [],
      } as never,
      remoteSnapshotFresh: true,
      remoteVersion: 3,
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 2,
    });
    const incoming = createConflictRecord({
      conflictedAt: '2026-03-30T00:05:00.000Z',
      localVersion: 2,
      operationConflicts: [{
        actionId: 'action-task-a',
        actionType: 'task:update',
        entityType: 'task',
        entityId: 'task-a',
        projectId: 'proj-a',
        operationId: 'op-task-a',
        localEntity: { id: 'task-a', title: 'Local task' } as never,
        message: 'Task conflict',
        conflictedAt: '2026-03-30T00:05:00.000Z',
        reason: 'remote-newer',
      }],
    });

    const merged = mergeConflictRecords(existing, incoming);

    expect(merged.remoteSnapshotFresh).toBe(true);
    expect(merged.remoteProject).toEqual(expect.objectContaining({
      id: 'proj-a',
      name: 'Fresh remote',
    }));
    expect(merged.remoteVersion).toBe(3);
    expect(merged.operationConflicts?.map(conflict => conflict.operationId)).toEqual(['op-task-a']);
  });

  it('preserves every distinct attempt sharing one action id without inventing a snapshot', () => {
    const existing = createConflictRecord({
      operationConflicts: [{
        actionId: 'action-shared',
        actionType: 'task:update', entityType: 'task', entityId: 'task-a', projectId: 'proj-a',
        operationId: 'attempt-1', localEntity: { id: 'task-a', content: 'First payload' } as never,
        message: 'Version conflict', code: 'PROJECT_REMOTE_NEWER',
        conflictedAt: '2026-03-30T00:05:00.000Z', reason: 'remote-newer',
      }],
    });
    const incoming = createConflictRecord({
      conflictedAt: '2026-03-30T00:06:00.000Z',
      operationConflicts: [{
        actionId: 'action-shared',
        actionType: 'task:update', entityType: 'task', entityId: 'task-a', projectId: 'proj-a',
        operationId: 'attempt-2', localEntity: { id: 'task-a', content: 'Second payload' } as never,
        message: 'Version conflict', code: 'PROJECT_REMOTE_NEWER',
        conflictedAt: '2026-03-30T00:06:00.000Z', reason: 'remote-newer',
      }],
    });

    const merged = mergeConflictRecords(existing, incoming);

    expect(merged.operationConflicts?.map(conflict => conflict.operationId))
      .toEqual(['attempt-1', 'attempt-2']);
    expect(merged.remoteSnapshotFresh).toBe(false);
    expect(merged.remoteProject).toBeUndefined();
  });

  it('preserves an incoming stale remote snapshot as conflict evidence without marking it fresh', () => {
    const existing = createConflictRecord({
      localProject: {
        id: 'proj-a',
        name: 'Previous local',
        tasks: [],
        connections: [],
      } as never,
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 2,
    });
    const incoming = createConflictRecord({
      localProject: {
        id: 'proj-a',
        name: 'Resolved local',
        tasks: [],
        connections: [],
      } as never,
      remoteProject: {
        id: 'proj-a',
        name: 'Fallback remote evidence',
        tasks: [],
        connections: [],
      } as never,
      remoteSnapshotFresh: false,
      remoteVersion: 9,
      conflictedAt: '2026-03-31T00:00:00.000Z',
      localVersion: 4,
    });

    const merged = mergeConflictRecords(existing, incoming);

    expect(merged.remoteSnapshotFresh).toBe(false);
    expect(merged.remoteProject).toEqual(expect.objectContaining({
      id: 'proj-a',
      name: 'Fallback remote evidence',
    }));
    expect(merged.remoteVersion).toBe(9);
  });

  it('freezes a pending handoff identity and defers newly arriving conflict evidence', () => {
    const operationOne = {
      actionId: 'action-task-a', actionType: 'task:update' as const,
      entityType: 'task' as const, entityId: 'task-a', projectId: 'proj-a',
      operationId: 'operation-1', localEntity: { id: 'task-a', content: 'Local' } as never,
      message: 'Task conflict', code: 'TASK_REMOTE_NEWER',
      conflictedAt: '2026-03-30T00:00:00.000Z', reason: 'remote-newer' as const,
    };
    const frozenLocalProject = {
      id: 'proj-a', name: 'Decision local', tasks: [], connections: [],
    } as never;
    const frozenRemoteProject = {
      id: 'proj-a', name: 'Decision remote', tasks: [], connections: [],
    } as never;
    const baseRecord = createConflictRecord({
      localProject: frozenLocalProject,
      remoteProject: frozenRemoteProject,
      remoteSnapshotFresh: true,
      remoteVersion: 4,
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 2,
      pendingTaskDeleteIds: ['task-deleted'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'task-deleted': '2026-03-29T00:00:00.000Z' },
      operationConflicts: [operationOne],
    });
    const fingerprint = createProjectConflictRecordFingerprint(baseRecord);
    const existing = createConflictRecord({
      ...baseRecord,
      localHandoff: {
        kind: 'resolved-project-conflict', state: 'required', ownerUserId: 'user-a',
        projectId: 'proj-a', actionId: 'action-decision', operationId: 'operation-decision',
        payloadDigest: 'payload-decision', conflictFingerprint: fingerprint,
      },
    });

    const merged = mergeConflictRecords(existing, createConflictRecord({
      localProject: { id: 'proj-a', name: 'Late local edit', tasks: [], connections: [] } as never,
      remoteProject: { id: 'proj-a', name: 'Late remote', tasks: [], connections: [] } as never,
      remoteSnapshotFresh: true,
      remoteVersion: 9,
      conflictedAt: '2026-03-30T00:10:00.000Z',
      localVersion: 5,
      operationConflicts: [
        operationOne,
        { ...operationOne, actionId: 'action-task-b', operationId: 'operation-2', conflictedAt: '2026-03-30T00:10:00.000Z' },
      ],
    }));

    expect(merged.conflictedAt).toBe('2026-03-30T00:00:00.000Z');
    expect(merged.localVersion).toBe(2);
    expect(merged.remoteVersion).toBe(4);
    expect(merged.localProject).toBe(frozenLocalProject);
    expect(merged.remoteProject).toBe(frozenRemoteProject);
    expect(merged.remoteSnapshotFresh).toBe(true);
    expect(merged.pendingTaskDeleteIds).toEqual(['task-deleted']);
    expect(merged.operationConflicts?.map(conflict => conflict.operationId)).toEqual(['operation-1']);
    expect(merged.deferredOperationConflicts?.map(conflict => conflict.operationId))
      .toEqual(['operation-2']);
    expect(createProjectConflictRecordFingerprint(merged)).toBe(fingerprint);
  });

  it('does not let a late stale snapshot downgrade a completed handoff', () => {
    const completedRecord = createConflictRecord({
      remoteProject: { id: 'proj-a', name: 'Decision remote', tasks: [], connections: [] } as never,
      remoteSnapshotFresh: true,
      remoteVersion: 6,
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 3,
    });
    const fingerprint = createProjectConflictRecordFingerprint(completedRecord);
    const existing = createConflictRecord({
      ...completedRecord,
      localHandoff: {
        kind: 'resolved-project-conflict', state: 'complete', ownerUserId: 'user-a',
        projectId: 'proj-a', actionId: 'action-decision', operationId: 'operation-decision',
        payloadDigest: 'payload-decision', conflictFingerprint: fingerprint,
        reservationId: 'reservation-decision', reservedAt: '2026-03-30T00:01:00.000Z',
        effectsAppliedAt: '2026-03-30T00:02:00.000Z', completedAt: '2026-03-30T00:03:00.000Z',
      },
    });

    const merged = mergeConflictRecords(existing, createConflictRecord({
      remoteProject: { id: 'proj-a', name: 'Stale remote', tasks: [], connections: [] } as never,
      remoteSnapshotFresh: false,
      remoteVersion: 1,
      conflictedAt: '2026-03-29T00:00:00.000Z',
      localVersion: 1,
      operationConflicts: [{
        actionType: 'task:update', entityType: 'task', entityId: 'task-a', projectId: 'proj-a',
        operationId: 'operation-late', localEntity: { id: 'task-a', content: 'Late' } as never,
        message: 'Late conflict', conflictedAt: '2026-03-30T00:20:00.000Z', reason: 'remote-newer',
      }],
    }));

    expect(merged.remoteVersion).toBe(6);
    expect(merged.localVersion).toBe(3);
    expect(merged.conflictedAt).toBe('2026-03-30T00:00:00.000Z');
    expect(merged.localHandoff?.state).toBe('complete');
    expect(createProjectConflictRecordFingerprint(merged)).toBe(fingerprint);
    expect(merged.deferredOperationConflicts?.map(conflict => conflict.operationId)).toEqual(['operation-late']);
  });

  it('preserves an acknowledged retirement over a stale pre-handoff fallback in either merge order', () => {
    const original = createConflictRecord({
      localProject: { id: 'proj-a', name: 'Acknowledged local', tasks: [], connections: [] } as never,
      localVersion: 3,
    });
    const staleOperation = {
      actionId: 'stale-action', actionType: 'task:update' as const,
      entityType: 'task' as const, entityId: 'task-a', projectId: 'proj-a',
      operationId: 'stale-operation', localEntity: { id: 'task-a', content: 'Stale evidence' } as never,
      message: 'Stale conflict evidence', conflictedAt: '2026-03-30T00:00:00.000Z', reason: 'remote-newer' as const,
    };
    const stalePreimage = createConflictRecord({
      ...original,
      deferredOperationConflicts: [staleOperation],
      acknowledged: false,
    });
    const fingerprint = createProjectConflictRecordFingerprint(original);
    const retired = createConflictRecord({
      ...original,
      acknowledged: true,
      retiredLocalHandoffs: [{
        ownerUserId: 'user-a', projectId: 'proj-a', actionId: 'decision-action',
        operationId: 'decision-operation', payloadDigest: 'decision-payload',
        conflictFingerprint: fingerprint, reservationId: 'decision-reservation',
      }],
    });

    for (const merged of [
      mergeConflictRecords(retired, stalePreimage),
      mergeConflictRecords(stalePreimage, retired),
    ]) {
      expect(merged.acknowledged).toBe(true);
      expect(merged.localHandoff).toBeUndefined();
      expect(merged.retiredLocalHandoffs).toHaveLength(1);
      expect(merged.localProject.name).toBe('Acknowledged local');
      expect(merged.historicalOperationConflicts).toEqual([staleOperation]);
    }
  });

  it('keeps an acknowledged durable record over a stale pre-handoff fallback without a receipt', () => {
    const acknowledged = createConflictRecord({ acknowledged: true });
    const staleFallback = createConflictRecord({ acknowledged: false });

    const merged = mergeConflictStorageSources(acknowledged, staleFallback);

    expect(merged?.acknowledged).toBe(true);
    expect(merged?.localHandoff).toBeUndefined();
    expect(merged?.retiredLocalHandoffs).toBeUndefined();
  });

  it.each(['required', 'reserved', 'effects-applied'] as const)(
    'forces acknowledged=false while a %s handoff is incomplete, even with one storage source',
    state => {
      const pending = createConflictRecord({
        acknowledged: true,
        localHandoff: {
          kind: 'resolved-project-conflict',
          state,
          ownerUserId: 'user-a',
          projectId: 'proj-a',
          actionId: 'decision-action',
          operationId: 'decision-operation',
          payloadDigest: 'decision-payload',
          conflictFingerprint: 'decision-fingerprint',
        },
      });

      expect(mergeConflictRecords(null, pending).acknowledged).toBe(false);
      expect(selectPreferredConflictRecord(pending, null)?.acknowledged).toBe(false);
      expect(mergeConflictStorageSources(pending, null)?.acknowledged).toBe(false);
    },
  );

  it('clears pending delete baselines when an explicit empty intent replaces old deletes', () => {
    const existing = createConflictRecord({
      pendingTaskDeleteIds: ['task-a'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'task-a': '2026-03-29T00:00:00.000Z' },
    });

    const merged = mergeConflictRecords(existing, createConflictRecord({ pendingTaskDeleteIds: [] }));

    expect(merged.pendingTaskDeleteIds).toEqual([]);
    expect(merged.pendingTaskDeleteBaseUpdatedAtMap).toBeUndefined();
  });

  it('does not permanently inherit pending deletes when a later conflict omits that intent', () => {
    const existing = createConflictRecord({
      pendingTaskDeleteIds: ['task-a'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'task-a': '2026-03-29T00:00:00.000Z' },
    });
    const incoming = createConflictRecord({
      localProject: { id: 'proj-a', name: 'Replacement conflict', tasks: [], connections: [] } as never,
      conflictedAt: '2026-03-31T00:00:00.000Z',
      localVersion: 2,
    });

    const merged = mergeConflictRecords(existing, incoming);

    expect(merged.pendingTaskDeleteIds).toBeUndefined();
    expect(merged.pendingTaskDeleteBaseUpdatedAtMap).toBeUndefined();
  });

  it('preserves pending deletes for an explicit operation-evidence patch merge', () => {
    const existing = createConflictRecord({
      pendingTaskDeleteIds: ['task-a'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'task-a': '2026-03-29T00:00:00.000Z' },
    });
    const patch = createConflictRecord({
      conflictedAt: '2026-03-31T00:00:00.000Z',
      localVersion: 2,
      operationConflicts: [{
        actionType: 'task:update', entityType: 'task', entityId: 'task-b', projectId: 'proj-a',
        operationId: 'patch-operation', localEntity: { id: 'task-b', content: 'Patch' } as never,
        message: 'Remote newer', conflictedAt: '2026-03-31T00:00:00.000Z', reason: 'remote-newer',
      }],
    });

    const merged = mergeConflictRecords(existing, patch, { pendingTaskDeleteIntent: 'preserve' });

    expect(merged.pendingTaskDeleteIds).toEqual(['task-a']);
    expect(merged.pendingTaskDeleteBaseUpdatedAtMap).toEqual({
      'task-a': '2026-03-29T00:00:00.000Z',
    });
  });

  it('still reopens a genuinely newer conflict after retirement', () => {
    const original = createConflictRecord({
      localProject: { id: 'proj-a', name: 'Retired local', tasks: [], connections: [] } as never,
    });
    const retired = createConflictRecord({
      ...original,
      acknowledged: true,
      retiredLocalHandoffs: [{
        ownerUserId: 'user-a', projectId: 'proj-a', actionId: 'decision-action',
        operationId: 'decision-operation', payloadDigest: 'decision-payload',
        conflictFingerprint: createProjectConflictRecordFingerprint(original),
        reservationId: 'decision-reservation',
      }],
    });
    const newer = createConflictRecord({
      localProject: { id: 'proj-a', name: 'Newer local', tasks: [], connections: [] } as never,
      conflictedAt: '2026-03-31T00:00:00.000Z',
      localVersion: 2,
    });

    const merged = mergeConflictRecords(retired, newer);

    expect(merged.acknowledged).toBe(false);
    expect(merged.localProject.name).toBe('Newer local');
    expect(merged.retiredLocalHandoffs).toHaveLength(1);
  });

  it('keeps deferred evidence out of the persisted conflict fingerprint', () => {
    const record = createConflictRecord({
      operationConflicts: [{
        actionType: 'task:update', entityType: 'task', entityId: 'task-a', projectId: 'proj-a',
        operationId: 'operation-1', localEntity: { id: 'task-a', content: 'Local' } as never,
        message: 'Task conflict', conflictedAt: '2026-03-30T00:00:00.000Z', reason: 'remote-newer',
      }],
    });

    expect(createProjectConflictRecordFingerprint({
      ...record,
      deferredOperationConflicts: [{
        actionType: 'task:update', entityType: 'task', entityId: 'task-b', projectId: 'proj-a',
        operationId: 'operation-deferred', localEntity: { id: 'task-b', content: 'Deferred' } as never,
        message: 'Deferred conflict', conflictedAt: '2026-03-30T00:30:00.000Z', reason: 'remote-newer',
      }],
    })).toBe(createProjectConflictRecordFingerprint(record));
  });

  it('still lets a newer record win when no handoff is pending', () => {
    const existing = createConflictRecord({
      conflictedAt: '2026-03-30T00:00:00.000Z', localVersion: 1,
    });
    const incoming = createConflictRecord({
      conflictedAt: '2026-03-31T00:00:00.000Z', localVersion: 2,
    });

    const merged = mergeConflictRecords(existing, incoming);

    expect(merged.conflictedAt).toBe('2026-03-31T00:00:00.000Z');
    expect(merged.localVersion).toBe(2);
    expect(merged.deferredOperationConflicts).toBeUndefined();
  });

  it('keeps a legacy fingerprint byte-identical even with multiple operation attempts', () => {
    // 模拟已在生产持久化的旧记录：指纹由当时的排序规则生成。
    const legacyRecord = createConflictRecord({
      operationConflicts: [
        {
          actionType: 'task:update', entityType: 'task', entityId: 'task-b', projectId: 'proj-a',
          operationId: 'zzz-attempt', localEntity: { id: 'task-b', content: 'B' } as never,
          message: 'Conflict B', conflictedAt: '2026-03-30T00:02:00.000Z', reason: 'remote-newer',
        },
        {
          actionType: 'task:update', entityType: 'task', entityId: 'task-a', projectId: 'proj-a',
          operationId: 'aaa-attempt', localEntity: { id: 'task-a', content: 'A' } as never,
          message: 'Conflict A', conflictedAt: '2026-03-30T00:01:00.000Z', reason: 'remote-newer',
        },
      ],
    });
    const legacyFingerprint = createProjectConflictRecordFingerprint(legacyRecord);

    const merged = mergeConflictRecords(
      { ...legacyRecord, localHandoff: {
        kind: 'resolved-project-conflict', state: 'reserved', ownerUserId: 'user-a',
        projectId: 'proj-a', actionId: 'action-decision', operationId: 'operation-decision',
        payloadDigest: 'payload-decision', conflictFingerprint: legacyFingerprint,
        reservationId: 'reservation', reservedAt: '2026-03-30T00:03:00.000Z',
      } },
      createConflictRecord({ conflictedAt: '2026-03-30T00:09:00.000Z', localVersion: 5 }),
    );

    expect(createProjectConflictRecordFingerprint(merged)).toBe(legacyFingerprint);
  });

  it('accepts deferred evidence in the backup restore schema', () => {
    const record: ConflictRecord = {
      ...createConflictRecord(),
      deferredOperationConflicts: [{
        actionType: 'task:update', entityType: 'task', entityId: 'task-a', projectId: 'proj-a',
        operationId: 'operation-deferred', localEntity: { id: 'task-a', content: 'Deferred' } as never,
        message: 'Deferred conflict', conflictedAt: '2026-03-30T00:30:00.000Z', reason: 'remote-newer',
      }],
    };

    expect(isRestorableConflictRecord(JSON.parse(JSON.stringify(record)) as unknown, 'user-a')).toBe(true);
  });
});
