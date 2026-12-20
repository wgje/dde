import { describe, expect, it } from 'vitest';
import type { OfflineCommandRecord, OfflineCommandStoreCommandStatus } from '../../../../services/sync/offline-command-store';
import { createOfflineSyncCommand, type OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import { OfflineSyncReplayDependencyFrontier } from './offline-sync-replay-dependency-frontier';

const OWNER = 'frontier-owner';

function command(
  operationId: string,
  dependencyOperationIds: string[] = [],
  nowMs = 1_000,
): OfflineSyncCommandEnvelope {
  return createOfflineSyncCommand({
    ownerUserId: OWNER,
    installationId: 'install',
    deviceId: 'device',
    entityType: 'task',
    entityId: `entity-${operationId}`,
    command: 'task.update',
    intent: {},
    normalizedResultPatch: { id: `entity-${operationId}`, content: operationId },
    operationId,
    dependencyOperationIds,
    nowMs,
  });
}

function record(
  operationId: string,
  dependencyOperationIds: string[] = [],
  status: OfflineCommandStoreCommandStatus = 'pending',
  nowMs = 1_000,
): OfflineCommandRecord<OfflineSyncCommandEnvelope> {
  const envelope = { ...command(operationId, dependencyOperationIds, nowMs), status };
  return {
    key: `${OWNER}:command:${operationId}`,
    ownerUserId: OWNER,
    operationId,
    entityType: envelope.entityType,
    entityId: envelope.entityId,
    command: envelope,
    status,
    createdAt: envelope.createdAtIso,
    updatedAt: envelope.createdAtIso,
    schemaVersion: 1,
  };
}

function drain(frontier: OfflineSyncReplayDependencyFrontier): string[] {
  const ready: string[] = [];
  while (true) {
    const next = frontier.takeReady();
    if (!next) return ready;
    ready.push(next.operationId);
    frontier.acknowledge(next.operationId);
  }
}

const malformedRows: Array<[string, () => OfflineCommandRecord<unknown>]> = [
  ['missing operationId', () => {
    const row = { ...record('malformed') } as Record<string, unknown>;
    delete row['operationId'];
    return row as unknown as OfflineCommandRecord<unknown>;
  }],
  ['null operationId', () => {
    const row = { ...record('malformed') } as Record<string, unknown>;
    row['operationId'] = null;
    return row as unknown as OfflineCommandRecord<unknown>;
  }],
  ['missing entityType', () => {
    const row = { ...record('malformed') } as Record<string, unknown>;
    delete row['entityType'];
    return row as unknown as OfflineCommandRecord<unknown>;
  }],
  ['null entityId', () => {
    const row = { ...record('malformed') } as Record<string, unknown>;
    row['entityId'] = null;
    return row as unknown as OfflineCommandRecord<unknown>;
  }],
  ['non-string key', () => {
    const row = { ...record('malformed') } as Record<string, unknown>;
    row['key'] = 42;
    return row as unknown as OfflineCommandRecord<unknown>;
  }],
];

describe('offline-sync-replay-dependency-frontier malformed-row isolation', () => {
  it.each(malformedRows)('isolates a row with %s without blocking valid dependency chains', (_name, makeMalformed) => {
    const malformed = makeMalformed();
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: OWNER,
      records: [malformed, record('parent'), record('child', ['parent'])],
    });

    expect(frontier.invalidRecords).toEqual([malformed]);
    expect(frontier.stats).toMatchObject({ invalidRecords: 1, dependencyEdges: 1 });
    expect(drain(frontier)).toEqual(['parent', 'child']);
  });

  it('isolates non-object rows and retains valid ready work', () => {
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: OWNER,
      records: [null, 'not-a-record', record('valid')] as unknown as OfflineCommandRecord<unknown>[],
    });

    expect(frontier.invalidRecords).toHaveLength(2);
    expect(drain(frontier)).toEqual(['valid']);
  });
});