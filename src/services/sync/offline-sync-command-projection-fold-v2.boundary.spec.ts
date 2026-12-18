import { describe, expect, it } from 'vitest';
import {
  appendOfflineSyncCommandToProjectionFoldV2,
  canonicalizeOfflineSyncJsonV2,
  compareUtf8BytesV2,
  createOfflineSyncJournalEntryV2,
  createOfflineSyncProjectionFoldV2Checkpoint,
  OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION,
  parseOfflineSyncProjectionFoldV2Checkpoint,
  serializeOfflineSyncProjectionFoldV2Checkpoint,
  type OfflineSyncCommandEnvelopeV2,
} from './offline-sync-command-projection-fold-v2';

type CommandOverrides = Partial<Omit<OfflineSyncCommandEnvelopeV2, 'normalizedResultPatch'>> & {
  readonly patch?: OfflineSyncCommandEnvelopeV2['normalizedResultPatch'];
};

function command(
  operationId: string,
  kind: string,
  physicalMs: number,
  overrides: CommandOverrides = {},
): OfflineSyncCommandEnvelopeV2 {
  const { patch = {}, ...identity } = overrides;
  return {
    schemaVersion: OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION,
    operationId,
    idempotencyKey: operationId,
    ownerUserId: 'owner-1',
    installationId: 'installation-1',
    deviceId: 'device-a',
    logicalClock: { physicalMs, logical: 0 },
    entityType: 'task',
    entityId: 'task-1',
    command: kind,
    intent: { fields: Object.keys(patch).sort() },
    normalizedResultPatch: patch,
    dependencyOperationIds: [],
    createdAtIso: new Date(physicalMs).toISOString(),
    ...identity,
  };
}

function checkpoint() {
  return createOfflineSyncProjectionFoldV2Checkpoint({
    ownerUserId: 'owner-1',
    entityType: 'task',
    entityId: 'task-1',
  });
}

function foldDelivery(commands: readonly OfflineSyncCommandEnvelopeV2[]) {
  let current = checkpoint();
  let result = appendOfflineSyncCommandToProjectionFoldV2(current, commands[0]!);
  for (const next of commands.slice(1)) {
    result = appendOfflineSyncCommandToProjectionFoldV2(result.checkpoint, next);
  }
  return result;
}

function permutations<T>(values: readonly T[]): T[][] {
  if (values.length <= 1) return [[...values]];
  const result: T[][] = [];
  values.forEach((value, index) => {
    const remaining = [...values.slice(0, index), ...values.slice(index + 1)];
    for (const tail of permutations(remaining)) result.push([value, ...tail]);
  });
  return result;
}

function blockedCheckpoint() {
  return appendOfflineSyncCommandToProjectionFoldV2(
    checkpoint(),
    command('op-unsupported-base', 'task.attachments.update', 200, {
      patch: { content: 'unsupported' },
    }),
  ).checkpoint;
}

describe('offline-sync-command-projection-fold-v2 boundaries', () => {
  it.each([
    ['owner', { ownerUserId: 'owner-2', patch: { content: 'foreign owner payload' } }],
    ['entity', { entityId: 'task-2', patch: { content: 'foreign entity payload' } }],
  ] as const)('rejects a foreign %s binding directly without returning a contaminated checkpoint', (_label, overrides) => {
    const candidate = command('op-binding-mismatch', 'task.update', 200, overrides);

    expect(() => appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), candidate))
      .toThrow(/owner|entity|identity|binding/i);
  });

  it.each([
    ['owner', { ownerUserId: 'owner-2', patch: { content: 'foreign quarantined payload' } }],
    ['entity', { entityId: 'task-2', patch: { content: 'foreign entity quarantined payload' } }],
  ] as const)('rejects a hand-crafted foreign %s quarantined entry when parsing', (_label, overrides) => {
    const raw = JSON.parse(serializeOfflineSyncProjectionFoldV2Checkpoint(blockedCheckpoint())) as {
      blocked: { quarantined: unknown[] };
    };
    raw.blocked.quarantined = [createOfflineSyncJournalEntryV2(
      command('op-foreign-quarantine', 'task.update', 300, overrides),
    )];

    expect(() => parseOfflineSyncProjectionFoldV2Checkpoint(JSON.stringify(raw)))
      .toThrow(/owner|entity|identity|binding|quarantine/i);
  });

  it.each([
    ['owner', { ownerUserId: 'owner-2', patch: { content: 'foreign rejected payload' } }],
    ['entity', { entityId: 'task-2', patch: { content: 'foreign entity rejected payload' } }],
  ] as const)('rejects a hand-crafted foreign %s rejected input record when parsing', (_label, overrides) => {
    const raw = JSON.parse(serializeOfflineSyncProjectionFoldV2Checkpoint(blockedCheckpoint())) as {
      blocked: { rejectedInputs: unknown[] };
    };
    raw.blocked.rejectedInputs = [{
      reason: 'owner-entity-binding-mismatch',
      raw: command('op-foreign-rejected', 'task.update', 300, overrides),
    }];

    expect(() => parseOfflineSyncProjectionFoldV2Checkpoint(JSON.stringify(raw)))
      .toThrow(/owner|entity|identity|binding|rejected/i);
  });

  it('rejects a converged checkpoint carrying a blocked field', () => {
    const converged = appendOfflineSyncCommandToProjectionFoldV2(
      checkpoint(),
      command('op-converged', 'task.update', 200, { patch: { content: 'settled' } }),
    ).checkpoint;
    const raw = JSON.parse(serializeOfflineSyncProjectionFoldV2Checkpoint(converged)) as Record<string, unknown>;
    raw['blocked'] = {
      reason: 'unsupported-command',
      detail: 'forged block metadata on converged checkpoint',
      quarantined: [],
      rejectedInputs: [],
    };

    expect(() => parseOfflineSyncProjectionFoldV2Checkpoint(JSON.stringify(raw)))
      .toThrow(/blocked|converged|shape|invalid/i);
  });

  it('rejects a blocked checkpoint carrying non-empty evidence', () => {
    const raw = JSON.parse(serializeOfflineSyncProjectionFoldV2Checkpoint(blockedCheckpoint())) as Record<string, unknown>;
    raw['evidence'] = [{ kind: 'forged-evidence' }];

    expect(() => parseOfflineSyncProjectionFoldV2Checkpoint(JSON.stringify(raw)))
      .toThrow(/evidence|blocked|shape|invalid/i);
  });

  it('canonically orders and exactly deduplicates invalid raw records', () => {
    const invalidA = {
      ...command('op-invalid-a', 'task.update', 200),
      unsafeExtension: { value: 'A' },
    } as unknown as OfflineSyncCommandEnvelopeV2;
    const invalidACanonicalTwin = {
      unsafeExtension: { value: 'A' },
      ...command('op-invalid-a', 'task.update', 200),
    } as unknown as OfflineSyncCommandEnvelopeV2;
    const invalidB = {
      ...command('op-invalid-b', 'task.update', 300),
      unsafeExtension: { value: 'B' },
    } as unknown as OfflineSyncCommandEnvelopeV2;

    const forward = foldDelivery([invalidA, invalidB]);
    const reverse = foldDelivery([invalidB, invalidA]);
    const forwardRejected = forward.checkpoint.blocked?.rejectedInputs ?? [];
    const reverseRejected = reverse.checkpoint.blocked?.rejectedInputs ?? [];

    expect(forwardRejected).toEqual(reverseRejected);
    const canonicalRaws = forwardRejected.map(entry => canonicalizeOfflineSyncJsonV2(entry.raw));
    expect(canonicalRaws).toEqual([...canonicalRaws].sort(compareUtf8BytesV2));
    expect(serializeOfflineSyncProjectionFoldV2Checkpoint(forward.checkpoint))
      .toBe(serializeOfflineSyncProjectionFoldV2Checkpoint(reverse.checkpoint));

    const repeated = appendOfflineSyncCommandToProjectionFoldV2(
      forward.checkpoint,
      invalidACanonicalTwin,
    );
    expect(repeated.deduplicated).toBe(true);
    expect(repeated.delta).toBeNull();
    expect(repeated.checkpoint.blocked?.rejectedInputs).toEqual(forwardRejected);
    expect(serializeOfflineSyncProjectionFoldV2Checkpoint(repeated.checkpoint))
      .toBe(serializeOfflineSyncProjectionFoldV2Checkpoint(forward.checkpoint));
  });

  it('serializes identically for every blocked delivery permutation of two unsupported commands and one normal update', () => {
    const commands = [
      command('op-unsupported-a', 'task.attachments.update', 200, {
        patch: { content: 'unsupported-a' },
      }),
      command('op-unsupported-b', 'task.future_extension', 100, {
        patch: { content: 'unsupported-b' },
      }),
      command('op-normal', 'task.update', 150, {
        patch: { content: 'normal' },
      }),
    ];
    const expectedOperationIds = commands.map(candidate => candidate.operationId).sort();

    const results = permutations(commands).map(order => foldDelivery(order));
    const serialized = results.map(result => serializeOfflineSyncProjectionFoldV2Checkpoint(result.checkpoint));

    expect(new Set(serialized).size).toBe(1);
    for (const result of results) {
      expect(result.status).toBe('blocked');
      expect(result.checkpoint.state).toBeNull();
      expect(result.checkpoint.evidence).toEqual([]);
      expect(result.checkpoint.journal).toEqual([]);
      expect(result.checkpoint.frontier.operationIds).toEqual([]);
      expect(result.checkpoint.frontier.highWaterMark).toBeUndefined();
      expect(result.checkpoint.frontier.revision).toBe(0);
      expect((result.checkpoint.blocked?.quarantined ?? [])
        .map(entry => entry.command.operationId)
        .sort()).toEqual(expectedOperationIds);
    }
    expect(parseOfflineSyncProjectionFoldV2Checkpoint(serialized[0]!)).toEqual(results[0]!.checkpoint);
  });
});
