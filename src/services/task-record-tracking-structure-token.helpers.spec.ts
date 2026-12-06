import { describe, expect, it } from 'vitest';
import type { Task } from '../models';
import {
  TASK_STRUCTURE_TOKEN_PATTERN,
  applyTaskStructureTokens,
  createTaskStructureToken,
  hasTaskStructuralMutation,
  isTaskStructureToken,
} from './task-record-tracking-structure-token.helpers';
import { createTask } from '../services/task-record-tracking.service.spec-helpers';

describe('task structure token provenance', () => {
  it('issues UUIDv4 tokens that pass the local witness pattern', () => {
    const token = createTaskStructureToken();
    expect(token).toMatch(TASK_STRUCTURE_TOKEN_PATTERN);
    expect(isTaskStructureToken(token)).toBe(true);
    expect(isTaskStructureToken('10001')).toBe(false);
    expect(isTaskStructureToken('')).toBe(false);
  });

  it('keeps the authoritative token for content-only edits and rejects caller rewrites', () => {
    const before = createTask({ structureToken: createTaskStructureToken(), content: 'before' });
    const after = applyTaskStructureTokens([before], [{ ...before, content: 'after', structureToken: createTaskStructureToken() }]);
    expect(after[0].structureToken).toBe(before.structureToken);
    expect(after[0].content).toBe('after');
  });

  it.each([
    ['parentId', { parentId: 'other' }],
    ['stage', { stage: 4 }],
    ['order', { order: 9 }],
    ['rank', { rank: 20000 }],
    ['x', { x: 5 }],
    ['y', { y: 6 }],
    ['displayId', { displayId: '9.9' }],
    ['shortId', { shortId: 'X' }],
    ['deletedAt', { deletedAt: '2026-12-06T00:00:00.000Z' }],
    ['parkingMeta', { parkingMeta: { state: 'parked', parkedAt: '2026-12-06T00:00:00.000Z', lastVisitedAt: null, contextSnapshot: null, reminder: null, pinned: false } }],
  ] as const)('rotates the token when %s changes structurally', (_field, patch) => {
    const before = createTask({ structureToken: createTaskStructureToken() });
    const afterInput: Task = { ...before, ...patch, structureToken: crypto.randomUUID() };
    expect(hasTaskStructuralMutation(before, afterInput)).toBe(true);
    const after = applyTaskStructureTokens([before], [afterInput])[0];
    expect(after.structureToken).not.toBe(before.structureToken);
    expect(isTaskStructureToken(after.structureToken)).toBe(true);
  });

  it('rotates a token even when a later mutator restores every structural field to the old A value', () => {
    const tokenA = createTaskStructureToken();
    const before = createTask({ structureToken: tokenA, parentId: null, stage: 1 });
    const sideB = applyTaskStructureTokens([before], [{ ...before, parentId: 'other', stage: 2 }])[0];
    const backToA = applyTaskStructureTokens([sideB], [{ ...sideB, parentId: null, stage: 1 }])[0];
    expect(backToA.parentId).toBe(before.parentId);
    expect(backToA.stage).toBe(before.stage);
    expect(backToA.structureToken).not.toBe(tokenA);
    expect(backToA.structureToken).not.toBe(sideB.structureToken);
  });

  it('treats parkingMeta object key order as semantic-equal but a content change as structural', () => {
    const before = createTask({
      structureToken: createTaskStructureToken(),
      parkingMeta: { state: 'parked', parkedAt: '2026-12-06T00:00:00.000Z', lastVisitedAt: null, contextSnapshot: null, reminder: null, pinned: true },
    });
    const reordered = { ...before, parkingMeta: { pinned: true, parkedAt: '2026-12-06T00:00:00.000Z', lastVisitedAt: null, contextSnapshot: null, reminder: null, state: 'parked' as const } };
    expect(hasTaskStructuralMutation(before, reordered)).toBe(false);
    expect(applyTaskStructureTokens([before], [reordered])[0].structureToken).toBe(before.structureToken);

    const changed = applyTaskStructureTokens([before], [{
      ...before, parkingMeta: { state: 'parked', parkedAt: '2026-12-06T00:00:01.000Z', lastVisitedAt: null, contextSnapshot: null, reminder: null, pinned: true },
    }])[0];
    expect(changed.structureToken).not.toBe(before.structureToken);
  });

  it('cannot rewind an existing token through mutator-supplied bytes', () => {
    const before = createTask({ structureToken: createTaskStructureToken() });
    const rewind = { ...before, parentId: 'other', structureToken: crypto.randomUUID() };
    const after = applyTaskStructureTokens([before], [rewind])[0];
    expect(after.structureToken).not.toBe(rewind.structureToken);
    expect(hasTaskStructuralMutation(before, { ...before, parentId: 'other' })).toBe(true);
  });

  it('issues a token for new tasks and does not reuse a supplied one', () => {
    const supplied = createTaskStructureToken();
    const created = createTask({ structureToken: supplied });
    const after = applyTaskStructureTokens([], [created])[0];
    expect(isTaskStructureToken(after.structureToken)).toBe(true);
    expect(after.structureToken).not.toBe(supplied);
  });
});
