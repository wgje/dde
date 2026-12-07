import { describe, expect, it } from 'vitest';
import {
  captureTextTaskEditorContinuity,
  clearTextTaskEditorContinuity,
  consumeTextTaskEditorContinuity,
  peekTextTaskEditorContinuity,
} from './text-task-editor-continuity';

const identity = {
  userId: 'user-1',
  projectId: 'project-1',
  ownerGeneration: 4,
  taskId: 'task-1',
};

function capture(overrides: Partial<typeof identity> = {}): void {
  clearTextTaskEditorContinuity();
  captureTextTaskEditorContinuity({
    ...identity,
    ...overrides,
    field: 'content',
    selectionStart: 2,
    selectionEnd: 5,
    selectionDirection: 'backward',
    composing: true,
  }, 1000);
}

describe('text task editor continuity', () => {
  it('returns the captured session only for the exact owner/task identity', () => {
    capture();

    expect(peekTextTaskEditorContinuity(identity, 1200)?.field).toBe('content');
    expect(peekTextTaskEditorContinuity({ ...identity, userId: 'user-2' }, 1200)).toBeNull();
    expect(peekTextTaskEditorContinuity({ ...identity, projectId: 'project-2' }, 1200)).toBeNull();
    expect(peekTextTaskEditorContinuity({ ...identity, ownerGeneration: 5 }, 1200)).toBeNull();
    expect(peekTextTaskEditorContinuity({ ...identity, taskId: 'task-2' }, 1200)).toBeNull();
  });

  it('does not let another task card probe erase the selected task token', () => {
    capture();

    expect(peekTextTaskEditorContinuity({ ...identity, taskId: 'unrelated-card-task' }, 1100)).toBeNull();
    expect(peekTextTaskEditorContinuity(identity, 1100)?.field).toBe('content');
  });


  it('expires stale intent instead of stealing focus after a later regroup', () => {
    capture();

    expect(peekTextTaskEditorContinuity(identity, 6000)).toBeNull();
    expect(peekTextTaskEditorContinuity(identity, 6000)).toBeNull();
  });

  it('fails closed for null or empty user/project identities', () => {
    capture({ userId: null as never });
    expect(peekTextTaskEditorContinuity({ ...identity, userId: null }, 1100)).toBeNull();

    capture({ projectId: null as never });
    expect(peekTextTaskEditorContinuity({ ...identity, projectId: null }, 1100)).toBeNull();

    capture();
    expect(peekTextTaskEditorContinuity({ ...identity, userId: '' }, 1100)).toBeNull();
    expect(peekTextTaskEditorContinuity({ ...identity, projectId: '' }, 1100)).toBeNull();
  });
  it('consumes a session once so a second editor cannot replay it', () => {
    capture();
    const session = peekTextTaskEditorContinuity(identity, 1100);

    expect(session).not.toBeNull();
    expect(consumeTextTaskEditorContinuity(identity, session!, 1100)).toBe(true);
    expect(peekTextTaskEditorContinuity(identity, 1100)).toBeNull();
  });
});