import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  appendOfflineSyncCommandToProjectionFoldV2,
  canonicalizeOfflineSyncCommandV2,
  compareOfflineSyncCommandOrderV2,
  createOfflineSyncCommandOrderKeyV2,
  createOfflineSyncCommandV2Digest,
  createOfflineSyncJournalEntryV2,
  createOfflineSyncProjectionFoldV2BaseAnchor,
  createOfflineSyncProjectionFoldV2Checkpoint,
  OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION,
  parseOfflineSyncProjectionFoldV2Checkpoint,
  serializeOfflineSyncProjectionFoldV2Checkpoint,
  type OfflineSyncCommandEnvelopeV2,
  type OfflineSyncCommandReceiptV2,
} from './offline-sync-command-projection-fold-v2';

interface CommandOverrides extends Partial<Omit<OfflineSyncCommandEnvelopeV2, 'normalizedResultPatch' | 'receipt'>> {
  readonly patch?: OfflineSyncCommandEnvelopeV2['normalizedResultPatch'];
  readonly receipt?: OfflineSyncCommandReceiptV2;
}

function command(
  operationId: string,
  kind: string,
  physicalMs: number,
  overrides: CommandOverrides = {},
): OfflineSyncCommandEnvelopeV2 {
  const { patch = {}, receipt, ...identity } = overrides;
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
    ...(receipt === undefined ? {} : { receipt }),
  };
}

function baseFields() {
  return {
    content: 'original',
    metadata: {
      labels: ['alpha', 'beta'],
      nested: { count: 1, enabled: true },
    },
  };
}

function checkpoint() {
  const fields = baseFields();
  const anchor = createOfflineSyncProjectionFoldV2BaseAnchor({
    ownerUserId: 'owner-1',
    entityType: 'task',
    entityId: 'task-1',
    baseFields: fields,
    revision: 0,
    coveredEntries: [],
  });
  return createOfflineSyncProjectionFoldV2Checkpoint({
    ownerUserId: 'owner-1',
    entityType: 'task',
    entityId: 'task-1',
    baseFields: fields,
    baseAnchor: anchor,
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

function canonicalState(result: ReturnType<typeof foldDelivery>) {
  return {
    status: result.status,
    state: result.checkpoint.state,
    evidence: result.checkpoint.evidence,
    frontier: result.checkpoint.frontier,
    foldedStateDigest: result.checkpoint.foldedStateDigest,
  };
}

describe('offline-sync-command-projection-fold-v2', () => {
  it('orders commands by HLC and raw UTF-8 bytes without localeCompare', () => {
    const upper = createOfflineSyncJournalEntryV2(command('op-upper', 'task.update', 100, { deviceId: 'B' }));
    const lower = createOfflineSyncJournalEntryV2(command('op-lower', 'task.update', 100, { deviceId: 'a' }));
    const privateUse = createOfflineSyncJournalEntryV2(command('op-private', 'task.update', 100, { deviceId: '\uE000' }));
    const supplementary = createOfflineSyncJournalEntryV2(command('op-emoji', 'task.update', 100, { deviceId: '\u{1F600}' }));

    expect(compareOfflineSyncCommandOrderV2(upper.orderKey, lower.orderKey)).toBeLessThan(0);
    expect(compareOfflineSyncCommandOrderV2(privateUse.orderKey, supplementary.orderKey)).toBeLessThan(0);
    expect(createOfflineSyncCommandOrderKeyV2(command('op', 'task.update', 100, {
      logicalClock: { physicalMs: 100, logical: 2 },
      deviceId: 'device-b',
    }))).toEqual({ physicalMs: 100, logical: 2, deviceId: 'device-b', operationId: 'op' });
  });

  it('hashes canonical command JSON while excluding mutable receipt fields', () => {
    const pending = command('op-digest', 'task.update', 100, {
      patch: { content: 'same', metadata: { z: 1, a: { y: 2, x: 3 } } },
      receipt: { status: 'pending' },
    });
    const acknowledged = command('op-digest', 'task.update', 100, {
      patch: { metadata: { a: { x: 3, y: 2 }, z: 1 }, content: 'same' },
      receipt: {
        status: 'acked',
        acknowledgedAtIso: '2026-12-18T00:00:10.000Z',
        remoteResult: { decision: 'applied', serverSequence: 9 },
      },
    });
    const changed = command('op-digest', 'task.update', 100, {
      patch: { content: 'different', metadata: { z: 1, a: { y: 2, x: 3 } } },
    });

    expect(createOfflineSyncCommandV2Digest(pending)).toBe(createOfflineSyncCommandV2Digest(acknowledged));
    expect(createOfflineSyncCommandV2Digest(pending)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(createOfflineSyncCommandV2Digest(pending)).not.toBe(createOfflineSyncCommandV2Digest(changed));
    expect(JSON.parse(canonicalizeOfflineSyncCommandV2(acknowledged))).not.toHaveProperty('receipt');
  });

  it('deduplicates an identical operation and digest without adding journal history', () => {
    const edit = command('op-edit', 'task.update', 200, { patch: { content: 'edited' } });
    const first = appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), edit);
    const duplicate = appendOfflineSyncCommandToProjectionFoldV2(
      first.checkpoint,
      { ...edit, receipt: { status: 'acked', acknowledgedAtIso: '2026-12-18T00:00:01.000Z' } },
    );

    expect(duplicate.status).toBe('converged');
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.delta).toEqual({ kind: 'noop' });
    expect(duplicate.checkpoint.journal).toHaveLength(1);
    expect(duplicate.checkpoint.state).toEqual(first.checkpoint.state);
    expect(duplicate.checkpoint.frontier).toEqual(first.checkpoint.frontier);
  });

  it('quarantines and blocks the same operation with a different digest in either arrival order', () => {
    const one = command('op-identity', 'task.update', 200, { patch: { content: 'one' } });
    const two = command('op-identity', 'task.update', 200, { patch: { content: 'two' } });
    const expectedDigests = [createOfflineSyncCommandV2Digest(one), createOfflineSyncCommandV2Digest(two)].sort();
    const forward = appendOfflineSyncCommandToProjectionFoldV2(
      appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), one).checkpoint,
      two,
    );
    const reverse = appendOfflineSyncCommandToProjectionFoldV2(
      appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), two).checkpoint,
      one,
    );

    expect(forward.status).toBe('blocked');
    expect(forward.reason).toBe('operation-identity-conflict');
    expect(forward.checkpoint.state).toBeNull();
    expect(forward.checkpoint.journal).toEqual([]);
    expect(forward.checkpoint.blocked?.quarantined.map(entry => entry.digest)).toEqual(expectedDigests);
    expect(canonicalState(forward)).toEqual(canonicalState(reverse));
  });

  it('blocks commands with mismatched owner or entity binding', () => {
    expect(() => appendOfflineSyncCommandToProjectionFoldV2(
      checkpoint(),
      command('op-owner', 'task.update', 200, { ownerUserId: 'owner-2' }),
    )).toThrow(/binding/);
    expect(() => appendOfflineSyncCommandToProjectionFoldV2(
      checkpoint(),
      command('op-entity', 'task.update', 200, { entityId: 'task-2' }),
    )).toThrow(/binding/);
  });

  it('rebuilds a late command that falls before the retained journal frontier', () => {
    const deleted = command('op-delete', 'task.delete', 600);
    const edited = command('op-edit', 'task.update', 700, { patch: { content: 'must-not-leak' } });
    const restored = command('op-restore', 'task.restore', 800);
    const first = appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), deleted);
    const second = appendOfflineSyncCommandToProjectionFoldV2(first.checkpoint, restored);
    const late = appendOfflineSyncCommandToProjectionFoldV2(second.checkpoint, edited);

    expect(late.status).toBe('converged');
    expect(late.rebuilt).toBe(true);
    expect(late.checkpoint.state?.lifecycle).toBe('active');
    expect(late.checkpoint.state?.fields).toEqual(baseFields());
    expect(late.checkpoint.evidence).toContainEqual(expect.objectContaining({
      kind: 'edit-blocked-by-tombstone',
      operationId: 'op-edit',
      tombstoneOperationId: 'op-delete',
    }));
    expect(late.checkpoint.frontier.revision).toBe(3);
    expect(late.checkpoint.frontier.highWaterMark?.operationId).toBe('op-restore');
    expect(late.checkpoint.frontier.operationIds).toEqual(['op-delete', 'op-edit', 'op-restore']);
  });

  it('fails closed with checkpoint-base-gap for an uncovered command before a compacted base anchor', () => {
    const settled = command('op-settled', 'task.update', 500, { patch: { content: 'base' } });
    const coveredEntries = [createOfflineSyncJournalEntryV2(settled)];
    const baseSnapshot = { content: 'base' };
    const anchor = createOfflineSyncProjectionFoldV2BaseAnchor({
      ownerUserId: 'owner-1',
      entityType: 'task',
      entityId: 'task-1',
      baseFields: baseSnapshot,
      revision: 1,
      coveredEntries,
    });
    const anchored = createOfflineSyncProjectionFoldV2Checkpoint({
      ownerUserId: 'owner-1',
      entityType: 'task',
      entityId: 'task-1',
      baseFields: baseSnapshot,
      baseAnchor: anchor,
    });
    const exactRepeat = appendOfflineSyncCommandToProjectionFoldV2(anchored, settled);
    const lateUnknown = appendOfflineSyncCommandToProjectionFoldV2(
      anchored,
      command('op-late', 'task.update', 400, { patch: { content: 'late' } }),
    );
    const later = appendOfflineSyncCommandToProjectionFoldV2(
      anchored,
      command('op-later', 'task.update', 600, { patch: { content: 'later' } }),
    );

    expect(exactRepeat.deduplicated).toBe(true);
    expect(exactRepeat.checkpoint.frontier.revision).toBe(1);
    expect(lateUnknown).toMatchObject({ status: 'blocked', reason: 'checkpoint-base-gap' });
    expect(lateUnknown.checkpoint.state).toBeNull();
    expect(lateUnknown.checkpoint.journal).toEqual([]);
    expect(later.status).toBe('converged');
    expect(later.checkpoint.state?.fields).toEqual({ content: 'later' });
    expect(later.checkpoint.frontier.revision).toBe(2);
  });

  it('freezes deep fields on delete and restores the exact snapshot on empty restore', () => {
    const original = baseFields();
    const anchor = createOfflineSyncProjectionFoldV2BaseAnchor({
      ownerUserId: 'owner-1',
      entityType: 'task',
      entityId: 'task-1',
      baseFields: original,
      revision: 0,
      coveredEntries: [],
    });
    const current = createOfflineSyncProjectionFoldV2Checkpoint({
      ownerUserId: 'owner-1',
      entityType: 'task',
      entityId: 'task-1',
      baseFields: original,
      baseAnchor: anchor,
    });
    const deleted = appendOfflineSyncCommandToProjectionFoldV2(
      current,
      command('op-delete', 'task.delete', 200),
    );
    const editedWhileDeleted = appendOfflineSyncCommandToProjectionFoldV2(
      deleted.checkpoint,
      command('op-edit', 'task.update', 300, { patch: { content: 'ignored' } }),
    );
    const restored = appendOfflineSyncCommandToProjectionFoldV2(
      editedWhileDeleted.checkpoint,
      command('op-restore', 'task.restore', 400),
    );

    original.metadata.labels.push('mutated-input');
    expect(deleted.delta).toEqual({ kind: 'soft-delete' });
    expect(deleted.checkpoint.state?.fields).toEqual({});
    expect(deleted.checkpoint.state?.frozenFields).toEqual({
      content: 'original',
      metadata: { labels: ['alpha', 'beta'], nested: { count: 1, enabled: true } },
    });
    expect(editedWhileDeleted.checkpoint.state).toEqual(deleted.checkpoint.state);
    expect(restored.delta).toEqual({ kind: 'materialize-active', fields: baseFields() });
    expect(restored.checkpoint.state?.fields).toEqual(baseFields());
    expect(restored.checkpoint.state?.frozenFields).toBeUndefined();
  });

  it('keeps delete-blocked edits as evidence only and reports no materialization delta', () => {
    const deleted = appendOfflineSyncCommandToProjectionFoldV2(
      checkpoint(),
      command('op-delete', 'task.delete', 200),
    );
    const edit = command('op-edit', 'task.update', 300, { patch: { content: 'blocked' } });
    const blockedEdit = appendOfflineSyncCommandToProjectionFoldV2(deleted.checkpoint, edit);

    expect(blockedEdit.delta).toEqual({ kind: 'noop' });
    expect(blockedEdit.checkpoint.state?.lifecycle).toBe('deleted');
    expect(blockedEdit.checkpoint.state?.fields).toEqual({});
    expect(blockedEdit.checkpoint.evidence).toContainEqual(expect.objectContaining({
      kind: 'edit-blocked-by-tombstone',
      operationId: 'op-edit',
      digest: createOfflineSyncCommandV2Digest(edit),
      tombstoneOperationId: 'op-delete',
      tombstoneDigest: createOfflineSyncCommandV2Digest(command('op-delete', 'task.delete', 200)),
      tombstoneOrderKey: { physicalMs: 200, logical: 0, deviceId: 'device-a', operationId: 'op-delete' },
      fieldNames: ['content'],
    }));
  });

  it('overlays an explicit restore patch on the frozen fields', () => {
    const deleted = appendOfflineSyncCommandToProjectionFoldV2(
      checkpoint(),
      command('op-delete', 'task.delete', 200),
    );
    const restored = appendOfflineSyncCommandToProjectionFoldV2(
      deleted.checkpoint,
      command('op-restore', 'task.restore', 300, {
        patch: { content: 'restored', metadata: { labels: ['restored'], nested: { count: 2, enabled: false } }, added: 5 },
      }),
    );

    expect(restored.checkpoint.state?.lifecycle).toBe('active');
    expect(restored.checkpoint.state?.fields).toEqual({
      content: 'restored',
      metadata: { labels: ['restored'], nested: { count: 2, enabled: false } },
      added: 5,
    });
    expect(restored.checkpoint.state?.fieldVersions.content).toMatchObject({
      operationId: 'op-restore',
      digest: createOfflineSyncCommandV2Digest(command('op-restore', 'task.restore', 300, {
        patch: { content: 'restored', metadata: { labels: ['restored'], nested: { count: 2, enabled: false } }, added: 5 },
      })),
    });
    expect(restored.checkpoint.evidence).toContainEqual(expect.objectContaining({
      kind: 'restore-applied',
      tombstoneOperationId: 'op-delete',
      tombstoneDigest: createOfflineSyncCommandV2Digest(command('op-delete', 'task.delete', 200)),
      frozenFieldsDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    }));
  });

  it('makes permanent delete terminal for later restore and edit commands', () => {
    const commands = [
      command('op-edit-before', 'task.update', 100, { patch: { content: 'before' } }),
      command('op-purge', 'task.permanently_delete', 200),
      command('op-restore-after', 'task.restore', 300, { patch: { content: 'resurrect' } }),
      command('op-edit-after', 'task.update', 400, { patch: { content: 'still-dead' } }),
    ];
    const forward = foldDelivery(commands);
    const reversed = foldDelivery([...commands].reverse());

    expect(forward.status).toBe('converged');
    expect(forward.checkpoint.state?.lifecycle).toBe('purged');
    expect(forward.checkpoint.state?.fields).toEqual({});
    expect(forward.checkpoint.state?.permanentDelete).toMatchObject({
      operationId: 'op-purge',
      digest: createOfflineSyncCommandV2Digest(commands[1]!),
    });
    expect(forward.checkpoint.evidence.filter(item => item.kind === 'permanent-delete-terminal')).toHaveLength(2);
    expect(forward.checkpoint.evidence).toContainEqual(expect.objectContaining({
      kind: 'permanent-delete-terminal',
      permanentDeleteOperationId: 'op-purge',
      permanentDeleteDigest: createOfflineSyncCommandV2Digest(commands[1]!),
    }));
    expect(canonicalState(forward)).toEqual(canonicalState(reversed));
  });

  it('converges for every delivery permutation of delete, concurrent edit and empty restore', () => {
    const commands = [
      command('op-edit', 'task.update', 300, { patch: { content: 'offline edit' } }),
      command('op-delete', 'task.delete', 200),
      command('op-restore', 'task.restore', 400),
    ];
    const results = permutations(commands).map(order => foldDelivery(order));
    const expected = canonicalState(results[0]!);

    results.forEach(result => {
      expect(result.status).toBe('converged');
      expect(canonicalState(result)).toEqual(expected);
    });
    expect(results[0]!.checkpoint.state?.lifecycle).toBe('active');
    expect(results[0]!.checkpoint.state?.fields).toEqual(baseFields());
    expect(results[0]!.checkpoint.evidence.map(item => item.kind)).toEqual([
      'delete-applied',
      'edit-blocked-by-tombstone',
      'restore-applied',
    ]);
  });

  it('converges when a canonical pre-delete edit is frozen by delete and restored', () => {
    const commands = [
      command('op-edit', 'task.update', 100, { patch: { content: 'before delete' } }),
      command('op-delete', 'task.delete', 200),
      command('op-restore', 'task.restore', 300),
    ];
    const results = permutations(commands).map(order => foldDelivery(order));
    const expected = canonicalState(results[0]!);

    results.forEach(result => expect(canonicalState(result)).toEqual(expected));
    expect(results[0]!.checkpoint.state?.fields.content).toBe('before delete');
    expect(results[0]!.checkpoint.state?.fieldVersions.content).toMatchObject({
      operationId: 'op-edit',
      digest: createOfflineSyncCommandV2Digest(commands[0]!),
    });
    expect(results[0]!.checkpoint.evidence).toContainEqual(expect.objectContaining({
      kind: 'delete-applied',
      operationId: 'op-delete',
      frozenFieldsDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    }));
  });

  it('remains idempotent when every command is repeated in a late delivery order', () => {
    const commands = [
      command('op-edit', 'task.update', 300, { patch: { content: 'offline edit' } }),
      command('op-delete', 'task.delete', 200),
      command('op-restore', 'task.restore', 400),
    ];
    const once = foldDelivery(commands);
    const repeated = foldDelivery([...commands, commands[2]!, commands[0]!, commands[1]!, commands[2]!]);

    expect(repeated.deduplicated).toBe(true);
    expect(repeated.checkpoint.frontier.revision).toBe(3);
    expect(canonicalState(repeated)).toEqual(canonicalState(once));
  });

  it('round-trips exported checkpoints and continues to the same fold digest', () => {
    const first = foldDelivery([
      command('op-delete', 'task.delete', 200),
      command('op-restore', 'task.restore', 400),
    ]);
    const serialized = serializeOfflineSyncProjectionFoldV2Checkpoint(first.checkpoint);
    const restored = parseOfflineSyncProjectionFoldV2Checkpoint(serialized);
    const next = command('op-edit', 'task.update', 500, { patch: { content: 'after export' } });
    const fromOriginal = appendOfflineSyncCommandToProjectionFoldV2(first.checkpoint, next);
    const fromRestored = appendOfflineSyncCommandToProjectionFoldV2(restored, next);

    expect(restored).toEqual(first.checkpoint);
    expect(serialized).toBe(serializeOfflineSyncProjectionFoldV2Checkpoint(restored));
    expect(canonicalState(fromRestored)).toEqual(canonicalState(fromOriginal));
  });

  it('requires a proof-bound anchor for every non-empty base and rejects tampering', () => {
    expect(() => createOfflineSyncProjectionFoldV2Checkpoint({
      ownerUserId: 'owner-1',
      entityType: 'task',
      entityId: 'task-1',
      baseFields: { content: 'legacy unproved base' },
    })).toThrow(/anchor proof/);

    const baseSnapshot = { content: 'anchored base' };
    const anchor = createOfflineSyncProjectionFoldV2BaseAnchor({
      ownerUserId: 'owner-1',
      entityType: 'task',
      entityId: 'task-1',
      baseFields: baseSnapshot,
      revision: 0,
      coveredEntries: [],
    });

    expect(() => createOfflineSyncProjectionFoldV2Checkpoint({
      ownerUserId: 'owner-1',
      entityType: 'task',
      entityId: 'task-1',
      baseFields: { content: 'tampered base' },
      baseAnchor: anchor,
    })).toThrow(/proof does not bind/);
    expect(() => createOfflineSyncProjectionFoldV2Checkpoint({
      ownerUserId: 'owner-2',
      entityType: 'task',
      entityId: 'task-1',
      baseFields: baseSnapshot,
      baseAnchor: anchor,
    })).toThrow(/base anchor/);
  });

  it('fails closed on unsupported routes and exports the intact quarantined command', () => {
    const unsupported = [
      command('op-attachments', 'task.attachments.update', 100, { patch: { content: 'unsupported' } }),
      command('op-unknown', 'task.future_extension', 100, { patch: { content: 'unsupported' } }),
      command('op-project', 'project.update', 100, { entityType: 'project', patch: { content: 'unsupported' } }),
    ];

    for (const candidate of unsupported) {
      if (candidate.entityType !== 'task') {
        expect(() => appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), candidate)).toThrow(/binding/);
        continue;
      }
      const blocked = appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), candidate);
      const restored = parseOfflineSyncProjectionFoldV2Checkpoint(
        serializeOfflineSyncProjectionFoldV2Checkpoint(blocked.checkpoint),
      );

      expect(blocked).toMatchObject({ status: 'blocked', reason: 'unsupported-command', delta: null });
      expect(blocked.checkpoint.state).toBeNull();
      expect(blocked.checkpoint.journal).toEqual([]);
      expect(blocked.checkpoint.blocked?.quarantined).toHaveLength(1);
      expect(blocked.checkpoint.blocked?.quarantined[0]?.command).toMatchObject({
        operationId: candidate.operationId,
        entityType: candidate.entityType,
        entityId: candidate.entityId,
        command: candidate.command,
      });
      expect(restored).toEqual(blocked.checkpoint);
    }
  });

  it('deep-clones journal commands so caller mutation cannot drift digest evidence', () => {
    const incoming = command('op-clone', 'task.update', 100, {
      patch: { metadata: { labels: ['immutable'], nested: { count: 1 } } },
    });
    const result = appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), incoming);
    const before = serializeOfflineSyncProjectionFoldV2Checkpoint(result.checkpoint);
    const mutablePatch = incoming.normalizedResultPatch as unknown as {
      metadata: { labels: string[]; nested: { count: number } };
    };
    mutablePatch.metadata.labels.push('mutated-after-append');
    mutablePatch.metadata.nested.count = 99;

    expect(serializeOfflineSyncProjectionFoldV2Checkpoint(result.checkpoint)).toBe(before);
    expect(result.checkpoint.journal[0]?.command.normalizedResultPatch).toEqual({
      metadata: { labels: ['immutable'], nested: { count: 1 } },
    });
  });
  it('retains original operation and entity IDs without namespace mapping', () => {
    const rawOperationId = 'Op-/Raw:Case-Sensitive-001';
    const rawEntityId = 'Task-/Case-Sensitive-001';
    const current = createOfflineSyncProjectionFoldV2Checkpoint({
      ownerUserId: 'owner-1',
      entityType: 'task',
      entityId: rawEntityId,
    });
    const result = appendOfflineSyncCommandToProjectionFoldV2(
      current,
      command(rawOperationId, 'task.update', 100, {
        entityId: rawEntityId,
        patch: { content: 'exact IDs' },
      }),
    );

    expect(result.checkpoint.journal[0]?.command.operationId).toBe(rawOperationId);
    expect(result.checkpoint.journal[0]?.command.entityId).toBe(rawEntityId);
    expect(result.checkpoint.state?.fieldVersions.content?.operationId).toBe(rawOperationId);
    expect(result.checkpoint.frontier.operationIds).toEqual([rawOperationId]);
  });

  it('rejects unknown fields and malformed clocks instead of silently hashing only known keys', () => {
    const unknownField = {
      ...command('op-unknown-field', 'task.update', 100),
      unverifiedExtension: 'must-not-be-ignored',
    } as unknown as OfflineSyncCommandEnvelopeV2;
    const unknownReceiptField = command('op-unknown-receipt', 'task.update', 100, {
      receipt: { status: 'acked', unexpected: 'must-not-be-ignored' } as OfflineSyncCommandReceiptV2,
    });
    const invalidClock = {
      ...command('op-bad-clock', 'task.update', 100),
      logicalClock: { physicalMs: Number.NaN, logical: 0 },
    } as unknown as OfflineSyncCommandEnvelopeV2;

    expect(() => createOfflineSyncCommandV2Digest(unknownField)).toThrow(/unknown command field/);
    expect(() => createOfflineSyncCommandV2Digest(unknownReceiptField)).toThrow(/receipt is invalid/);
    expect(() => createOfflineSyncCommandV2Digest(invalidClock)).toThrow(/logicalClock/);
    expect(() => createOfflineSyncCommandOrderKeyV2(invalidClock)).toThrow(/order key/);
    expect(appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), unknownField))
      .toMatchObject({ status: 'blocked', reason: 'invalid-command', delta: null });
  });
  it('blocks malformed commands and keeps the blocked checkpoint exportable', () => {
    const invalid = {
      ...command('op-invalid', 'task.update', 100),
      operationId: '',
    } as OfflineSyncCommandEnvelopeV2;
    const blocked = appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), invalid);
    const restored = parseOfflineSyncProjectionFoldV2Checkpoint(
      serializeOfflineSyncProjectionFoldV2Checkpoint(blocked.checkpoint),
    );

    expect(blocked).toMatchObject({ status: 'blocked', reason: 'invalid-command', delta: null });
    expect(blocked.checkpoint.state).toBeNull();
    expect(blocked.checkpoint.journal).toEqual([]);
    expect(restored).toEqual(blocked.checkpoint);
  });
  it('round-trips blocked identity-conflict checkpoints with both quarantined digests', () => {
    const one = command('op-conflict', 'task.update', 200, { patch: { content: 'one' } });
    const two = command('op-conflict', 'task.update', 300, { patch: { content: 'two' } });
    const blocked = appendOfflineSyncCommandToProjectionFoldV2(
      appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), one).checkpoint,
      two,
    );
    const restored = parseOfflineSyncProjectionFoldV2Checkpoint(
      serializeOfflineSyncProjectionFoldV2Checkpoint(blocked.checkpoint),
    );

    expect(restored).toEqual(blocked.checkpoint);
    expect(restored.blocked?.quarantined).toHaveLength(2);
  });

  it('preserves prototype-named fields through edit, delete, restore and export', () => {
    const patch = JSON.parse('{"__proto__":{"value":"kept"},"constructor":"own","content":"first"}');
    let current = appendOfflineSyncCommandToProjectionFoldV2(
      checkpoint(), command('op-prototype', 'task.update', 100, { patch }),
    ).checkpoint;
    current = appendOfflineSyncCommandToProjectionFoldV2(current, command('op-delete-prototype', 'task.delete', 200)).checkpoint;
    current = appendOfflineSyncCommandToProjectionFoldV2(current, command('op-restore-prototype', 'task.restore', 300, {
      patch: JSON.parse('{"__proto__":{"value":"restored"},"constructor":"restored"}'),
    })).checkpoint;
    const restored = parseOfflineSyncProjectionFoldV2Checkpoint(serializeOfflineSyncProjectionFoldV2Checkpoint(current));
    expect(Object.prototype.hasOwnProperty.call(restored.state?.fields, '__proto__')).toBe(true);
    expect(restored.state?.fields['__proto__']).toEqual({ value: 'restored' });
    expect(restored.state?.fields['constructor']).toBe('restored');
    expect(restored.state?.fieldVersions['constructor']?.operationId).toBe('op-restore-prototype');
  });

  it('rejects a mutated checkpoint before computing an outbound delta', () => {
    const original = appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), command('op-original', 'task.update', 100));
    const tampered = JSON.parse(serializeOfflineSyncProjectionFoldV2Checkpoint(original.checkpoint));
    tampered.journal[0].command.normalizedResultPatch = { content: 'changed after hashing' };
    expect(() => appendOfflineSyncCommandToProjectionFoldV2(tampered, command('op-next', 'task.update', 200)))
      .toThrow(/journal/i);
  });

  it('retains later commands after blocking', () => {
    const first = command('op-conflicted', 'task.update', 100, { patch: { content: 'one' } });
    let current = appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), first).checkpoint;
    current = appendOfflineSyncCommandToProjectionFoldV2(current, { ...first, normalizedResultPatch: { content: 'two' } }).checkpoint;
    const later = command('op-later', 'task.update', 300, { patch: { content: 'later fact' } });
    current = appendOfflineSyncCommandToProjectionFoldV2(current, later).checkpoint;
    current = appendOfflineSyncCommandToProjectionFoldV2(current, first).checkpoint;
    const serialized = serializeOfflineSyncProjectionFoldV2Checkpoint(current);
    const restored = parseOfflineSyncProjectionFoldV2Checkpoint(serialized);
    expect(restored.blocked?.quarantined).toHaveLength(3);
    expect(serialized).toContain('later fact');
    expect(restored.state).toBeNull();
  });

  it('retains invalid JSON-compatible inputs alongside the original conflict evidence', () => {
    const first = command('op-invalid-after-conflict', 'task.update', 100, { patch: { content: 'one' } });
    const second = { ...first, normalizedResultPatch: { content: 'two' } };
    let current = appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), first).checkpoint;
    current = appendOfflineSyncCommandToProjectionFoldV2(current, second).checkpoint;
    const invalid = { ...first, unknownExtension: { content: 'must remain exportable' } };
    const result = appendOfflineSyncCommandToProjectionFoldV2(current, invalid);
    const restored = parseOfflineSyncProjectionFoldV2Checkpoint(
      serializeOfflineSyncProjectionFoldV2Checkpoint(result.checkpoint),
    );
    expect(result.delta).toBeNull();
    expect(restored.blocked?.quarantined.map(entry => entry.command)).toEqual(
      expect.arrayContaining([first, second]),
    );
    expect(restored.blocked?.rejectedInputs).toEqual([{ reason: expect.stringContaining('unknown command field'), raw: invalid }]);
    expect(() => appendOfflineSyncCommandToProjectionFoldV2(result.checkpoint, {
      ...invalid,
      ownerUserId: 'owner-2',
    })).toThrow(/binding/);
  });

  it('rejects cycles and excessive JSON depth without recursing into the input', () => {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    expect(() => appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), {
      ...command('op-cycle', 'task.update', 100),
      normalizedResultPatch: cycle as OfflineSyncCommandEnvelopeV2['normalizedResultPatch'],
    })).toThrow(/cyclic/);
    let nested: OfflineSyncCommandEnvelopeV2['normalizedResultPatch'] = {};
    for (let index = 0; index < 110; index += 1) nested = { next: nested };
    expect(() => appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), command('op-deep', 'task.update', 100, {
      patch: nested,
    }))).toThrow(/depth limit/);
  });

  it('rejects unknown checkpoint and journal fields instead of silently normalizing them away', () => {
    const current = appendOfflineSyncCommandToProjectionFoldV2(checkpoint(), command('op-shape', 'task.update', 100)).checkpoint;
    const extended = JSON.parse(serializeOfflineSyncProjectionFoldV2Checkpoint(current));
    extended.unverifiedExtension = 'retained by caller';
    expect(() => parseOfflineSyncProjectionFoldV2Checkpoint(JSON.stringify(extended))).toThrow(/shape/);
    delete extended.unverifiedExtension;
    extended.journal[0].unverifiedExtension = 'retained by caller';
    expect(() => parseOfflineSyncProjectionFoldV2Checkpoint(JSON.stringify(extended))).toThrow(/journal/);
  });
  it('is synchronous and has no RPC or dispatcher dependencies', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/services/sync/offline-sync-command-projection-fold-v2.ts'),
      'utf8',
    );
    const result = appendOfflineSyncCommandToProjectionFoldV2(
      checkpoint(),
      command('op-pure', 'task.update', 100, { patch: { content: 'pure' } }),
    );

    expect(result).not.toBeInstanceOf(Promise);
    expect(source).not.toMatch(/localeCompare/);
    expect(source).not.toMatch(/\b(fetch|createClient|dispatcher|dispatch|supabase)\b/i);
    expect(source).not.toMatch(/\brpc\s*\(/i);
    expect([...source.matchAll(/from ['"]([^'"]+)['"]/g)].map(match => match[1])).toEqual([
      '../../utils/sha256-sync',
      './offline-sync-command-envelope',
    ]);
  });
});
