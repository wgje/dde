import { describe, expect, it } from 'vitest';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import type { LegacyActionReviewEvidence, LegacyQueueSource } from './action-queue-storage.helpers';
import {
  mergeLegacyActionReviewEvidence,
  mergeLegacyDeadLetterEvidence,
} from './action-queue-legacy-review-evidence.helpers';
import { CanonicalValueError } from './action-queue-identity.helpers';

function action(id: string, operationId: string, content: string): QueuedAction {
  return {
    id,
    operationId,
    type: 'update',
    entityType: 'task',
    entityId: 'task-1',
    payload: { task: { id: 'task-1', content } },
    timestamp: 1,
    retryCount: 0,
  } as unknown as QueuedAction;
}

function evidence(
  candidate: QueuedAction,
  source: LegacyQueueSource = 'legacy-global-queue',
  capturedAt = '2026-12-07T00:00:00.000Z',
): LegacyActionReviewEvidence {
  return { action: candidate, source, capturedAt, ownerUserId: '__legacy_unknown__' };
}

function deadLetter(
  candidate: QueuedAction,
  reason: string,
  failedAt = '2026-12-07T00:00:00.000Z',
): DeadLetterItem {
  return { action: candidate, reason, failedAt };
}

describe('legacy ActionQueue review evidence merge', () => {
  it('dedupes an exact restart without rewriting capturedAt', () => {
    const original = evidence(action('a', 'op-a', 'same'));
    const merged = mergeLegacyActionReviewEvidence(
      [original],
      [evidence(action('a', 'op-a', 'same'), 'legacy-global-queue', '2026-12-07T01:00:00.000Z')],
    );

    expect(merged.changed).toBe(false);
    expect(merged.records).toHaveLength(1);
    expect(merged.records[0].capturedAt).toBe('2026-12-07T00:00:00.000Z');
    expect(merged.records[0].retainedVersions).toBeUndefined();
  });

  it('rejects non-JSON evidence before the JSON snapshot can flatten its type', () => {
    const candidate = action('map-evidence', 'op-map', 'payload');
    const mapPayload = candidate.payload as unknown as { task: Record<string, unknown> };
    mapPayload.task.extra = new Map([['a', 1]]);
    expect(() => mergeLegacyActionReviewEvidence([], [evidence(candidate)]))
      .toThrow(CanonicalValueError);

    const plain = action('plain-evidence', 'op-plain', 'payload');
    const plainPayload = plain.payload as unknown as { task: Record<string, unknown> };
    plainPayload.task.extra = {};
    expect(mergeLegacyActionReviewEvidence([], [evidence(plain)]).changed).toBe(true);
  });

  it('keeps persisted JSON evidence idempotent after JSON round-trip normalization', () => {
    const candidate = action('json-idempotent', 'op-json', 'payload');
    const payload = candidate.payload as unknown as { task: Record<string, unknown> };
    payload.task.value = -0;
    payload.task.optional = undefined;
    const incoming = evidence(candidate);

    const first = mergeLegacyActionReviewEvidence([], [incoming]);
    const persisted = JSON.parse(JSON.stringify(first.records));
    const second = mergeLegacyActionReviewEvidence(persisted, [incoming]);

    expect(second.changed).toBe(false);
    expect(second.records[0].retainedVersions).toBeUndefined();
  });

  it('retains same-ID different payload evidence flat without replacing the original envelope', () => {
    const first = evidence(action('a', 'op-old', 'old-payload'));
    const second = evidence(action('a', 'op-new', 'new-payload'));

    const merged = mergeLegacyActionReviewEvidence([first], [second]);

    expect(merged.changed).toBe(true);
    expect(merged.records).toHaveLength(1);
    expect((merged.records[0].action.payload as { task: { content: string } }).task.content).toBe('old-payload');
    expect(merged.records[0].retainedVersions).toHaveLength(1);
    expect((merged.records[0].retainedVersions?.[0].action.payload as { task: { content: string } }).task.content)
      .toBe('new-payload');
    expect(merged.records[0].retainedVersions?.[0]).not.toHaveProperty('retainedVersions');
  });

  it('retains same-ID same-action evidence from a different source', () => {
    const candidate = action('a', 'op-a', 'payload');
    const merged = mergeLegacyActionReviewEvidence(
      [evidence(candidate, 'legacy-global-queue')],
      [evidence(candidate, 'legacy-idb-backup')],
    );

    expect(merged.records).toHaveLength(1);
    expect(merged.records[0].retainedVersions).toHaveLength(1);
    expect(merged.records[0].retainedVersions?.[0].source).toBe('legacy-idb-backup');
  });

  it('fails closed on malformed existing review storage', () => {
    expect(() => mergeLegacyActionReviewEvidence(
      [{ action: { id: 'a' }, source: 'legacy-global-queue' }],
      [evidence(action('a', 'op-a', 'payload'))],
    )).toThrow('malformed evidence');
  });

  it('rejects nested retained versions with a different action ID or owner', () => {
    const base = evidence(action('a', 'op-a', 'payload'));
    const differentId = evidence(action('b', 'op-b', 'other'));
    const differentOwner = { ...evidence(action('a', 'op-a', 'payload')), ownerUserId: 'foreign-owner' };

    expect(() => mergeLegacyActionReviewEvidence(
      [{ ...base, retainedVersions: [differentId] }],
      [],
    )).toThrow('malformed evidence');
    expect(() => mergeLegacyActionReviewEvidence(
      [{ ...base, retainedVersions: [differentOwner] }],
      [],
    )).toThrow('malformed evidence');
  });

  it('rejects incoming evidence from a foreign owner', () => {
    expect(() => mergeLegacyActionReviewEvidence(
      [],
      [{ ...evidence(action('a', 'op-a', 'payload')), ownerUserId: 'foreign-owner' }],
    )).toThrow('incoming legacy action review evidence is malformed');
  });

  it('deep-clones review payloads so caller and result cannot mutate each other', () => {
    const incoming = evidence(action('a', 'op-a', 'original'));
    const merged = mergeLegacyActionReviewEvidence([], [incoming]);

    (incoming.action.payload as { task: { content: string } }).task.content = 'caller-mutated';
    expect((merged.records[0].action.payload as { task: { content: string } }).task.content).toBe('original');

    (merged.records[0].action.payload as { task: { content: string } }).task.content = 'result-mutated';
    expect((incoming.action.payload as { task: { content: string } }).task.content).toBe('caller-mutated');
  });

  it('does not mutate caller-owned evidence objects', () => {
    const original = evidence(action('a', 'op-old', 'old-payload'));
    const incoming = evidence(action('a', 'op-new', 'new-payload'));
    const records = [original];

    mergeLegacyActionReviewEvidence(records, [incoming]);

    expect(records).toHaveLength(1);
    expect(records[0]).toBe(original);
    expect(original).not.toHaveProperty('retainedVersions');
  });
});

describe('legacy dead-letter evidence merge', () => {
  it('retains same-ID different reasons without collapsing by queue ID', () => {
    const candidate = action('a', 'op-a', 'payload');
    const merged = mergeLegacyDeadLetterEvidence(
      [deadLetter(candidate, 'reason-a')],
      [deadLetter(candidate, 'reason-b')],
      50,
    );

    expect(merged.changed).toBe(true);
    expect(merged.overflow).toBe(false);
    expect(merged.queue.map(item => item.reason)).toEqual(['reason-a', 'reason-b']);
  });

  it('dedupes exact action+reason evidence and preserves the original failedAt', () => {
    const candidate = action('a', 'op-a', 'payload');
    const merged = mergeLegacyDeadLetterEvidence(
      [deadLetter(candidate, 'reason-a', '2026-12-07T00:00:00.000Z')],
      [deadLetter(candidate, 'reason-a', '2026-12-07T01:00:00.000Z')],
      50,
    );

    expect(merged.changed).toBe(false);
    expect(merged.queue).toHaveLength(1);
    expect(merged.queue[0].failedAt).toBe('2026-12-07T00:00:00.000Z');
  });

  it('deep-clones dead-letter payloads', () => {
    const incoming = deadLetter(action('a', 'op-a', 'original'), 'reason-a');
    const merged = mergeLegacyDeadLetterEvidence([], [incoming], 50);

    (incoming.action.payload as { task: { content: string } }).task.content = 'caller-mutated';
    expect((merged.queue[0].action.payload as { task: { content: string } }).task.content).toBe('original');
  });

  it('reports overflow instead of slicing away evidence', () => {
    const existing = Array.from({ length: 50 }, (_, index) =>
      deadLetter(action(`existing-${index}`, `op-existing-${index}`, 'existing'), 'reason'));
    const merged = mergeLegacyDeadLetterEvidence(
      existing,
      [deadLetter(action('incoming', 'op-incoming', 'incoming'), 'reason')],
      50,
    );

    expect(merged.changed).toBe(true);
    expect(merged.overflow).toBe(true);
    expect(merged.queue).toHaveLength(51);
    expect(merged.queue[0].action.id).toBe('existing-0');
    expect(merged.queue[50].action.id).toBe('incoming');
  });
});
