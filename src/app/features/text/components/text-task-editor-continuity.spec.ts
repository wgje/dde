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

describe('text task editor continuity', () => {
  it('returns the captured session only for the exact owner/task identity', () => {
    clearTextTaskEditorContinuity();
    captureTextTaskEditorContinuity({
      ...identity,
      field: 'content',
      selectionStart: 2,
      selectionEnd: 5,
      selectionDirection: 'backward',
      composing: true,
    }, 1000);

    expect(peekTextTaskEditorContinuity(identity, 1200)?.field).toBe('content');
    expect(peekTextTaskEditorContinuity({ ...identity, userId: 'user-2' }, 1200)).toBeNull();
    expect(peekTextTaskEditorContinuity({ ...identity, projectId: 'project-2' }, 1200)).toBeNull();
    expect(peekTextTaskEditorContinuity({ ...identity, ownerGeneration: 5 }, 1200)).toBeNull();
    expect(peekTextTaskEditorContinuity({ ...identity, taskId: 'task-2' }, 1200)).toBeNull();
  });

  it('expires stale intent instead of stealing focus after a later regroup', () => {
    clearTextTaskEditorContinuity();
    captureTextTaskEditorContinuity({
      ...identity,
      field: 'title',
      selectionStart: 0,
      selectionEnd: 0,
      selectionDirection: 'none',
      composing: false,
    }, 1000);

    expect(peekTextTaskEditorContinuity(identity, 6000)).toBeNull();
  });

  it('consumes a session once so a second editor cannot replay it', () => {
    clearTextTaskEditorContinuity();
    captureTextTaskEditorContinuity({
      ...identity,
      field: 'content',
      selectionStart: 1,
      selectionEnd: 3,
      selectionDirection: 'forward',
      composing: false,
    }, 1000);
    const session = peekTextTaskEditorContinuity(identity, 1100);

    expect(session).not.toBeNull();
    expect(consumeTextTaskEditorContinuity(identity, session!, 1100)).toBe(true);
    expect(peekTextTaskEditorContinuity(identity, 1100)).toBeNull();
  });
});
