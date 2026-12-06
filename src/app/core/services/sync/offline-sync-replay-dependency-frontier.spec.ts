import { describe, expect, it } from 'vitest';
import type { OfflineCommandRecord, OfflineCommandStoreCommandStatus } from '../../../../services/sync/offline-command-store';
import { createOfflineSyncCommand, type OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import { OfflineSyncReplayDependencyFrontier } from './offline-sync-replay-dependency-frontier';

const OWNER = 'frontier-owner';

function command(operationId: string, dependencyOperationIds: string[] = [], nowMs = 1_000): OfflineSyncCommandEnvelope {
  return createOfflineSyncCommand({
    ownerUserId: OWNER, installationId: 'install', deviceId: 'device', entityType: 'task',
    entityId: `entity-${operationId}`, command: 'task.update', intent: {},
    normalizedResultPatch: { id: `entity-${operationId}`, content: operationId },
    operationId, dependencyOperationIds, nowMs,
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
    key: `${OWNER}:command:${operationId}`, ownerUserId: OWNER, operationId,
    entityType: envelope.entityType, entityId: envelope.entityId, command: envelope,
    status, createdAt: envelope.createdAtIso, updatedAt: envelope.createdAtIso, schemaVersion: 1,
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

describe('offline-sync-replay-dependency-frontier', () => {
  it('releases a child only after its parent ACK, regardless of timestamp order', () => {
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: OWNER,
      records: [record('child', ['parent'], 'pending', 100), record('parent', [], 'pending', 200)],
    });
    expect(frontier.takeReady()?.operationId).toBe('parent');
    expect(frontier.takeReady()).toBeNull();
    frontier.acknowledge('parent');
    expect(frontier.takeReady()?.operationId).toBe('child');
  });

  it('treats only prior ACK authority as satisfied and retains missing, rejected and unknown dependencies', () => {
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: OWNER,
      records: [
        record('prior', [], 'acked'),
        record('left', ['prior']),
        record('missing', ['absent']),
        record('rejected-child', ['rejected']),
        record('unknown-child', ['unknown']),
        record('rejected', [], 'rejected'),
        record('unknown', [], 'unknown'),
      ],
    });
    expect(frontier.takeReady()?.operationId).toBe('left');
    expect(frontier.takeReady()?.operationId).toBe('unknown');
    expect(frontier.takeReady()).toBeNull();
    expect(frontier.stats).toMatchObject({ invalidRecords: 0, dependencyEdges: 4 });
    frontier.acknowledge('unknown');
    expect(frontier.takeReady()?.operationId).toBe('unknown-child');
    expect(frontier.takeReady()).toBeNull();
  });

  it('keeps self-cycles and multi-node cycles pending instead of replaying them', () => {
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: OWNER,
      records: [record('self', ['self']), record('a', ['b']), record('b', ['a']), record('free')],
    });
    expect(drain(frontier)).toEqual(['free']);
  });

  it('deduplicates repeated dependency edges and processes each edge once', () => {
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: OWNER,
      records: [record('parent'), record('child', ['parent', 'parent', 'parent'])],
    });
    expect(frontier.stats.dependencyEdges).toBe(1);
    expect(drain(frontier)).toEqual(['parent', 'child']);
    expect(frontier.stats).toMatchObject({ dependencyEdges: 1, readyPushes: 2, readyPops: 2 });
  });

  it('uses deterministic HLC order among simultaneously eligible branches', () => {
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: OWNER,
      records: [record('later', [], 'pending', 300), record('same-a', [], 'pending', 100), record('same-b', [], 'pending', 100)],
    });
    expect(drain(frontier)).toEqual(['same-a', 'same-b', 'later']);
  });

  it('fails closed on foreign owner, operation mismatch and malformed envelopes', () => {
    const foreign = record('foreign');
    foreign.command = { ...command('foreign'), ownerUserId: 'other-owner' };
    const operationMismatch = record('record-id');
    operationMismatch.command = command('envelope-id');
    const malformed = record('malformed');
    malformed.command = { ...command('malformed'), dependencyOperationIds: [''] };
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: OWNER,
      records: [foreign, operationMismatch, malformed, record('valid')],
    });
    expect(drain(frontier)).toEqual(['valid']);
    expect(frontier.invalidRecords.map(item => item.operationId)).toEqual(['foreign', 'record-id', 'malformed']);
  });

  it('scales linearly on a representative DAG without per-node whole-array rescans', () => {
    const width = 400;
    const records: OfflineCommandRecord<OfflineSyncCommandEnvelope>[] = [
      ...Array.from({ length: width }, (_, index) => record(`root-${index}`, [], 'pending', 1_000 + index)),
      ...Array.from({ length: width }, (_, index) => record(`leaf-${index}`, [`root-${index}`, `root-${index}`], 'pending', 2_000 + index)),
    ];
    const frontier = new OfflineSyncReplayDependencyFrontier({ ownerUserId: OWNER, records });
    const order = drain(frontier);
    expect(order).toHaveLength(width * 2);
    expect(new Set(order).size).toBe(width * 2);
    expect(frontier.stats).toEqual({
      dependencyEdges: width,
      readyPushes: width * 2,
      readyPops: width * 2,
      invalidRecords: 0,
    });
  });
});
