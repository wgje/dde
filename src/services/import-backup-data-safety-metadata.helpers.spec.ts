import { describe, expect, it, vi } from 'vitest';
import type { BackupData, BackupDataSafetyReplayEntry } from '../../supabase/functions/_shared/backup-utils';
import {
  buildDataSafetyMetadataRestorePlan,
  restoreDataSafetyMetadataFromBackup,
} from './import-backup-data-safety-metadata.helpers';
import type { OfflineCommandStoreExport } from './sync/offline-command-store';

describe('buildDataSafetyMetadataRestorePlan', () => {
  function createReplayEntry(
    operationId: string,
    localCommittedAt: number,
    overrides: Partial<BackupDataSafetyReplayEntry> = {},
  ): BackupDataSafetyReplayEntry {
    const entry: BackupDataSafetyReplayEntry = {
      operationId,
      entityType: 'task',
      entityId: `task-${operationId}`,
      operation: 'upsert',
      sourceUserId: 'user-1',
      localCommittedAt,
      baseUpdatedAt: '2026-06-18T00:00:20.000Z',
      queue: { enteredRetryQueue: false, retryCount: 0 },
      rpc: { status: 'success' },
      lww: { decision: 'local-won', reason: 'newer-local-write' },
      lastSyncTime: {
        before: null,
        after: '2026-06-18T00:00:20.000Z',
        advanced: true,
      },
    };
    return { ...entry, ...overrides };
  }

  function createMetadataBackup(overrides: {
    replayLog?: ReturnType<typeof createReplayEntry>[];
    replayPlanOwnerUserId?: string;
  } = {}): BackupData {
    const replayLog = overrides.replayLog ?? [createReplayEntry('op-incoming', 20)];
    return {
      projects: [{ id: 'project-1', userId: 'user-1' }],
      tasks: [],
      connections: [],
      localState: {
        taskTombstones: { 'project-1': { 'task-deleted': 20 } },
        connectionTombstones: [{
          projectId: 'project-1',
          connectionId: 'connection-deleted',
          timestamp: 20,
        }],
        dataSafety: {
          schemaVersion: '1.0.0',
          exportedAt: '2026-06-18T00:00:20.000Z',
          ownerUserId: 'user-1',
          syncSnapshot: {
            syncState: {
              lastSyncTime: '2026-06-18T00:00:20.000Z',
              pendingCount: 0,
            },
            projectCursors: [{
              projectId: 'project-1',
              userId: 'user-1',
              cursor: {
                updatedAt: '2026-06-18T00:00:20.000Z',
                entityType: 'task',
                id: 'task-1',
              },
            }],
            queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
          },
          replayLog,
          replayPlan: {
            idempotencyKey: 'restore-plan-1',
            ownerUserId: overrides.replayPlanOwnerUserId ?? 'user-1',
            exportedAt: '2026-06-18T00:00:20.000Z',
            steps: [],
            summary: {
              replayable: 0,
              inspectOnly: 0,
              retryQueue: 0,
              actionQueue: 0,
              auditLog: replayLog.length,
            },
          },
          lastWriteExplain: {
            operationId: 'op-incoming',
            actor: { sourceUserId: 'user-1' },
            entity: { type: 'task', id: 'task-1' },
            operation: 'upsert',
            localTimestamp: 20,
            queueResult: { enteredRetryQueue: false, retryCount: 0 },
            rpcResult: { status: 'success' },
            lwwDecision: { decision: 'local-won', reason: 'newer-local-write' },
            lastSyncTime: {
              before: null,
              after: '2026-06-18T00:00:20.000Z',
              advanced: true,
            },
          },
        },
      },
    } as unknown as BackupData;
  }

  function createEmptyMetadataState() {
    return {
      projectCursors: [],
      lastSyncTime: null,
      replayLog: [],
      lastWriteExplain: null,
      taskTombstones: {},
      connectionTombstones: [],
    };
  }

  it('merges owner-scoped cursors, audit history, and tombstones without regressing newer local state', () => {
    const incomingReplayEntry = {
      operationId: 'op-incoming',
      entityType: 'task',
      entityId: 'task-1',
      operation: 'upsert',
      sourceUserId: 'user-1',
      localCommittedAt: 20,
      baseUpdatedAt: '2026-06-18T00:00:20.000Z',
      queue: { enteredRetryQueue: false, retryCount: 0 },
      rpc: { status: 'success' },
      lww: { decision: 'local-won', reason: 'newer-local-write' },
      lastSyncTime: {
        before: '2026-06-18T00:00:10.000Z',
        after: '2026-06-18T00:00:20.000Z',
        advanced: true,
      },
    };
    const backup = {
      projects: [{ id: 'project-1', userId: 'user-1' }],
      tasks: [],
      connections: [],
      localState: {
        taskTombstones: {
          'project-1': {
            'task-deleted': 20,
          },
        },
        connectionTombstones: [{
          projectId: 'project-1',
          connectionId: 'connection-deleted',
          timestamp: 20,
        }],
        dataSafety: {
          schemaVersion: '1.0.0',
          exportedAt: '2026-06-18T00:00:20.000Z',
          ownerUserId: 'user-1',
          syncSnapshot: {
            syncState: {
              lastSyncTime: '2026-06-18T00:00:20.000Z',
              pendingCount: 0,
            },
            projectCursors: [{
              projectId: 'project-1',
              userId: 'user-1',
              cursor: {
                updatedAt: '2026-06-18T00:00:20.000Z',
                entityType: 'task',
                id: 'task-1',
              },
            }],
            queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
          },
          replayLog: [incomingReplayEntry],
          replayPlan: {
            idempotencyKey: 'restore-plan-1',
            ownerUserId: 'user-1',
            exportedAt: '2026-06-18T00:00:20.000Z',
            steps: [],
            summary: {
              replayable: 0,
              inspectOnly: 0,
              retryQueue: 0,
              actionQueue: 0,
              auditLog: 1,
            },
          },
          lastWriteExplain: {
            operationId: 'op-incoming',
            actor: { sourceUserId: 'user-1' },
            entity: { type: 'task', id: 'task-1' },
            operation: 'upsert',
            localTimestamp: 20,
            updatedAtBaseline: '2026-06-18T00:00:20.000Z',
            beforeVersion: 'v1',
            afterVersion: 'v2',
            queueResult: { enteredRetryQueue: false, retryCount: 0 },
            rpcResult: { status: 'success' },
            lwwDecision: { decision: 'local-won', reason: 'newer-local-write' },
            lastSyncTime: {
              before: '2026-06-18T00:00:10.000Z',
              after: '2026-06-18T00:00:20.000Z',
              advanced: true,
            },
          },
        },
      },
    } as unknown as BackupData;
    const currentReplayEntry = {
      ...incomingReplayEntry,
      operationId: 'op-current',
      entityId: 'task-current',
      localCommittedAt: 15,
    };

    const plan = buildDataSafetyMetadataRestorePlan(backup, 'user-1', {
      projectCursors: [{
        projectId: 'project-1',
        userId: 'user-1',
        cursor: {
          updatedAt: '2026-06-18T00:00:10.000Z',
          entityType: 'project',
          id: 'project-1',
        },
      }],
      lastSyncTime: '2026-06-18T00:00:10.000Z',
      replayLog: [currentReplayEntry],
      lastWriteExplain: null,
      taskTombstones: {
        'project-1': {
          'task-deleted': 10,
          'task-current': 15,
        },
      },
      connectionTombstones: [{
        projectId: 'project-1',
        connectionId: 'connection-deleted',
        timestamp: 10,
      }],
    });

    expect(plan.counts).toEqual({
      projectCursors: 1,
      lastSyncTime: 1,
      replayLog: 1,
      lastWriteExplain: 1,
      taskTombstones: 1,
      connectionTombstones: 1,
    });
    expect(plan.target.projectCursors[0]?.cursor).toEqual(expect.objectContaining({
      updatedAt: '2026-06-18T00:00:20.000Z',
      entityType: 'task',
      id: 'task-1',
    }));
    expect(plan.target.replayLog.map(entry => entry.operationId)).toEqual([
      'op-current',
      'op-incoming',
    ]);
    expect(plan.target.lastWriteExplain?.operationId).toBe('op-incoming');
    expect(plan.target.taskTombstones).toEqual({
      'project-1': {
        'task-deleted': 20,
        'task-current': 15,
      },
    });
    expect(plan.target.connectionTombstones).toEqual([{
      projectId: 'project-1',
      connectionId: 'connection-deleted',
      timestamp: 20,
    }]);
  });

  it('is idempotent when the same metadata is restored from a freshly parsed package', () => {
    const first = buildDataSafetyMetadataRestorePlan(
      createMetadataBackup(),
      'user-1',
      createEmptyMetadataState(),
    );
    const reparsedBackup = JSON.parse(JSON.stringify(createMetadataBackup())) as BackupData;

    const second = buildDataSafetyMetadataRestorePlan(reparsedBackup, 'user-1', first.target);

    expect(second.counts).toEqual({
      projectCursors: 0,
      lastSyncTime: 0,
      replayLog: 0,
      lastWriteExplain: 0,
      taskTombstones: 0,
      connectionTombstones: 0,
    });
  });

  it('keeps distinct attempts that share an operation id in restore order', () => {
    const firstAttempt = createReplayEntry('op-shared', 100, {
      rpc: { status: 'remote-newer', reason: 'stale_task_payload' },
      lww: { decision: 'remote-kept', reason: 'remote-newer' },
    });
    const secondAttempt = createReplayEntry('op-shared', 200, {
      rpc: { status: 'remote-newer', reason: 'stale_task_payload' },
      lww: { decision: 'remote-kept', reason: 'remote-newer' },
    });
    const otherOperation = createReplayEntry('op-other', 150);

    const plan = buildDataSafetyMetadataRestorePlan(
      createMetadataBackup({ replayLog: [secondAttempt, otherOperation, firstAttempt] }),
      'user-1',
      createEmptyMetadataState(),
    );

    expect(plan.target.replayLog).toEqual([firstAttempt, otherOperation, secondAttempt]);
    expect(plan.counts.replayLog).toBe(3);
  });

  it('dedupes only exact attempts and merges a new attempt sharing a current operation id', () => {
    const currentAttempt = createReplayEntry('op-shared', 100);
    const reorderedDuplicate = Object.fromEntries(
      Object.entries(currentAttempt).reverse(),
    ) as BackupDataSafetyReplayEntry;
    const newAttempt = createReplayEntry('op-shared', 200, {
      rpc: { status: 'remote-newer', reason: 'stale_task_payload' },
      lww: { decision: 'remote-kept', reason: 'remote-newer' },
    });

    const plan = buildDataSafetyMetadataRestorePlan(
      createMetadataBackup({ replayLog: [reorderedDuplicate, newAttempt] }),
      'user-1',
      { ...createEmptyMetadataState(), replayLog: [currentAttempt] },
    );

    expect(plan.target.replayLog).toEqual([currentAttempt, newAttempt]);
    expect(plan.counts.replayLog).toBe(1);
  });

  it('does not collapse same-timestamp attempts and orders them deterministically', () => {
    const first = createReplayEntry('op-tie', 300);
    const second = createReplayEntry('op-tie', 300, {
      rpc: { status: 'remote-newer', reason: 'stale_task_payload' },
      lww: { decision: 'remote-kept', reason: 'remote-newer' },
    });

    const firstPlan = buildDataSafetyMetadataRestorePlan(
      createMetadataBackup({ replayLog: [first, second] }),
      'user-1',
      createEmptyMetadataState(),
    );
    const reversedPlan = buildDataSafetyMetadataRestorePlan(
      createMetadataBackup({ replayLog: [second, first] }),
      'user-1',
      createEmptyMetadataState(),
    );

    expect(firstPlan.target.replayLog).toHaveLength(2);
    expect(firstPlan.target.replayLog).toEqual(reversedPlan.target.replayLog);
    expect(firstPlan.target.replayLog).toEqual(expect.arrayContaining([first, second]));
    expect(firstPlan.counts.replayLog).toBe(2);
  });

  it('retains the latest 100 active attempts and leaves overflow evidence untouched in the raw export', () => {
    const rawReplayLog = Array.from({ length: 101 }, (_, index) =>
      createReplayEntry('op-shared', index, index % 2 === 0
        ? { rpc: { status: 'success' } }
        : {
            rpc: { status: 'remote-newer', reason: 'stale_task_payload' },
            lww: { decision: 'remote-kept', reason: 'remote-newer' },
          }));
    const rawBefore = structuredClone(rawReplayLog);
    const backup = createMetadataBackup({ replayLog: rawReplayLog });

    const plan = buildDataSafetyMetadataRestorePlan(
      backup,
      'user-1',
      createEmptyMetadataState(),
    );

    expect(backup.localState?.dataSafety?.replayLog).toEqual(rawBefore);
    expect(plan.target.replayLog).toHaveLength(100);
    expect(plan.target.replayLog.every(entry => entry.operationId === 'op-shared')).toBe(true);
    expect(plan.target.replayLog.map(entry => entry.localCommittedAt))
      .toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
    expect(plan.target.replayLog.map(entry => entry.rpc.status))
      .toEqual(rawReplayLog.slice(1).map(entry => entry.rpc.status));
    expect(plan.counts.replayLog).toBe(100);
  });

  it('rejects cyclic, accessor, non-finite and over-depth attempt evidence fail-closed', () => {
    const cyclic = createReplayEntry('op-cycle', 400);
    cyclic.rpc.self = cyclic;

    const accessor = createReplayEntry('op-accessor', 410);
    let getterCalls = 0;
    Object.defineProperty(accessor.rpc, 'raw', {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        return 'must-not-be-read';
      },
    });

    const topLevelAccessor = createReplayEntry('op-top-accessor', 415);
    let topLevelGetterCalls = 0;
    Object.defineProperty(topLevelAccessor, 'rpc', {
      enumerable: true,
      configurable: true,
      get() {
        topLevelGetterCalls += 1;
        return { status: 'success' };
      },
    });

    const nonFinite = createReplayEntry('op-nonfinite', 420, {
      rpc: { status: 'success', affectedCount: Number.NaN },
    });
    const nonPlain = createReplayEntry('op-nonplain', 425, {
      rpc: { status: 'success', raw: new Map([['key', 'value']]) },
    });
    const overDepth = createReplayEntry('op-depth', 430);
    let cursor: Record<string, unknown> = overDepth.rpc;
    for (let depth = 0; depth < 260; depth += 1) {
      const next: Record<string, unknown> = {};
      cursor['next'] = next;
      cursor = next;
    }

    const cases: Array<[string, BackupDataSafetyReplayEntry]> = [
      ['cycle', cyclic],
      ['accessor', accessor],
      ['top-level accessor', topLevelAccessor],
      ['non-finite', nonFinite],
      ['non-plain', nonPlain],
      ['depth', overDepth],
    ];
    for (const [label, entry] of cases) {
      expect(() => buildDataSafetyMetadataRestorePlan(
        createMetadataBackup({ replayLog: [entry] }),
        'user-1',
        createEmptyMetadataState(),
      ), label).toThrow('unsupported or unbounded attempt evidence');
    }
    expect(getterCalls).toBe(0);
    expect(topLevelGetterCalls).toBe(0);
  });

  it('rejects writer-incompatible replay attempts before merging incoming or current history', () => {
    const missingReason = createReplayEntry('op-missing-reason', 455);
    missingReason.lww = {
      decision: 'unknown',
    } as unknown as BackupDataSafetyReplayEntry['lww'];

    const invalidEntries: Array<[string, BackupDataSafetyReplayEntry]> = [
      ['non-object lww', {
        ...createReplayEntry('op-lww-number', 450),
        lww: 42 as unknown as BackupDataSafetyReplayEntry['lww'],
      }],
      ['array lww', {
        ...createReplayEntry('op-lww-array', 450),
        lww: [] as unknown as BackupDataSafetyReplayEntry['lww'],
      }],
      ['non-string lww decision', {
        ...createReplayEntry('op-lww-decision', 450),
        lww: {
          decision: 42,
          reason: 'legacy-non-string',
        } as unknown as BackupDataSafetyReplayEntry['lww'],
      }],
      ['empty rpc', {
        ...createReplayEntry('op-empty-rpc', 450),
        rpc: {} as BackupDataSafetyReplayEntry['rpc'],
      }],
      ['incomplete queue', {
        ...createReplayEntry('op-incomplete-queue', 450),
        queue: {
          enteredRetryQueue: false,
        } as BackupDataSafetyReplayEntry['queue'],
      }],
      ['empty operation id', {
        ...createReplayEntry('op-empty-operation-id', 450),
        operationId: '',
      }],
      ['missing lww reason', missingReason],
    ];

    for (const [label, entry] of invalidEntries) {
      expect(() => buildDataSafetyMetadataRestorePlan(
        createMetadataBackup({ replayLog: [entry] }),
        'user-1',
        createEmptyMetadataState(),
      ), `${label} (incoming)`).toThrow('does not match the persisted audit schema');
      expect(() => buildDataSafetyMetadataRestorePlan(
        createMetadataBackup(),
        'user-1',
        { ...createEmptyMetadataState(), replayLog: [entry] },
      ), `${label} (current)`).toThrow('current data-safety audit replayLog');
    }
  });

  it('keeps only the latest 100 replay entries after merging current and incoming audit history', () => {
    const currentReplayLog = Array.from({ length: 100 }, (_, index) =>
      createReplayEntry(`op-${index.toString().padStart(3, '0')}`, index));
    const backup = createMetadataBackup({
      replayLog: [createReplayEntry('op-100', 100)],
    });

    const plan = buildDataSafetyMetadataRestorePlan(backup, 'user-1', {
      ...createEmptyMetadataState(),
      replayLog: currentReplayLog,
    });

    expect(plan.target.replayLog).toHaveLength(100);
    expect(plan.target.replayLog[0]?.operationId).toBe('op-001');
    expect(plan.target.replayLog.at(-1)?.operationId).toBe('op-100');
    expect(plan.counts.replayLog).toBe(1);
  });


  it('rejects malformed nested offline command-store records before producing a restore target', () => {
    const backup = createMetadataBackup();
    backup.localState!.dataSafety!.offlineCommandStore = malformedOfflineCommandStoreExport();

    expect(() => buildDataSafetyMetadataRestorePlan(
      backup,
      'user-1',
      createEmptyMetadataState(),
    )).toThrow(/offlineCommandStore/i);
  });
  it('rejects a replay plan owned by another account before producing a restore target', () => {
    const backup = createMetadataBackup({ replayPlanOwnerUserId: 'user-2' });

    expect(() => buildDataSafetyMetadataRestorePlan(
      backup,
      'user-1',
      createEmptyMetadataState(),
    )).toThrow('replayPlan.ownerUserId does not match restore owner');
  });
});


function malformedOfflineCommandStoreExport(): OfflineCommandStoreExport {
  return {
    schemaVersion: 1,
    ownerUserId: 'user-1',
    projections: [],
    commands: [],
    audits: [{
      key: 'user-1:audit:different-operation',
      ownerUserId: 'user-1',
      operationId: 'op-incoming',
      entityType: 'task',
      entityId: 'task-1',
      operation: 'task.update',
      localTimestamp: '2026-06-18T00:00:20.000Z',
      schemaVersion: 1,
    }],
    quarantine: [],
    conflictEvidence: [],
  };
}

describe('restoreDataSafetyMetadataFromBackup', () => {
  it('rejects malformed nested command-store records before reading or replacing current metadata', async () => {
    const backup = {
      projects: [{ id: 'project-1', userId: 'user-1' }],
      tasks: [],
      connections: [],
      localState: {
        dataSafety: {
          schemaVersion: '1.0.0',
          exportedAt: '2026-06-18T00:00:20.000Z',
          ownerUserId: 'user-1',
          syncSnapshot: {
            syncState: { lastSyncTime: null, pendingCount: 0 },
            projectCursors: [],
            queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
          },
          replayLog: [],
          replayPlan: {
            idempotencyKey: 'restore-plan-1',
            ownerUserId: 'user-1',
            exportedAt: '2026-06-18T00:00:20.000Z',
            steps: [],
            summary: {
              replayable: 0,
              inspectOnly: 0,
              retryQueue: 0,
              actionQueue: 0,
              auditLog: 0,
            },
          },
          lastWriteExplain: null,
          offlineCommandStore: malformedOfflineCommandStoreExport(),
        },
      },
    } as unknown as BackupData;    const adapter = {
      readCurrent: vi.fn(),
      replaceAtomically: vi.fn(),
    };

    await expect(restoreDataSafetyMetadataFromBackup(backup, 'user-1', adapter))
      .rejects.toThrow(/offlineCommandStore/i);
    expect(adapter.readCurrent).not.toHaveBeenCalled();
    expect(adapter.replaceAtomically).not.toHaveBeenCalled();
  });
  it('reads current metadata and delegates one atomic replacement with the validated merge target', async () => {
    const backup = {
      projects: [{ id: 'project-1', userId: 'user-1' }],
      tasks: [],
      connections: [],
      localState: {
        dataSafety: {
          schemaVersion: '1.0.0',
          exportedAt: '2026-06-18T00:00:20.000Z',
          ownerUserId: 'user-1',
          syncSnapshot: {
            syncState: { lastSyncTime: null, pendingCount: 0 },
            projectCursors: [],
            queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
          },
          replayLog: [],
          replayPlan: {
            idempotencyKey: 'restore-plan-1',
            ownerUserId: 'user-1',
            exportedAt: '2026-06-18T00:00:20.000Z',
            steps: [],
            summary: {
              replayable: 0,
              inspectOnly: 0,
              retryQueue: 0,
              actionQueue: 0,
              auditLog: 0,
            },
          },
          lastWriteExplain: null,
        },
      },
    } as unknown as BackupData;
    const current = {
      projectCursors: [],
      lastSyncTime: null,
      replayLog: [],
      lastWriteExplain: null,
      taskTombstones: {},
      connectionTombstones: [],
    };
    const adapter = {
      readCurrent: vi.fn().mockResolvedValue(current),
      replaceAtomically: vi.fn().mockResolvedValue(undefined),
    };

    const counts = await restoreDataSafetyMetadataFromBackup(backup, 'user-1', adapter);

    expect(adapter.readCurrent).toHaveBeenCalledWith('user-1', new Set(['project-1']));
    expect(adapter.replaceAtomically).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        projectCursors: [],
        replayLog: [],
        taskTombstones: {},
      }),
      current,
    );
    expect(counts).toEqual({
      projectCursors: 0,
      lastSyncTime: 0,
      replayLog: 0,
      lastWriteExplain: 0,
      taskTombstones: 0,
      connectionTombstones: 0,
    });
  });
});
