import { describe, expect, it } from 'vitest';
import type { Connection, Project, Task } from '../models';
import { captureRemoteTombstonePreimage } from './remote-tombstone-preimage.helpers';

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id, title: id, content: id, stage: null, parentId: null, order: 0, rank: 0,
    status: 'active', x: 0, y: 0, displayId: id, createdDate: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
  };
}

function connection(id: string, source: string, target: string): Connection {
  return { id, source, target, title: id, description: id, updatedAt: '2026-01-01T00:00:00.000Z' };
}

function project(): Project {
  const target = task('target', { title: 'Target' });
  const child = task('child', { parentId: 'target', title: 'Child' });
  const unrelated = task('unrelated', { title: 'Unrelated' });
  return {
    id: 'project-1', name: 'Project', description: '', createdDate: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z', version: 1,
    tasks: [unrelated, child, target],
    connections: [connection('conn-1', 'target', 'unrelated')],
  };
}

describe('captureRemoteTombstonePreimage', () => {
  it('is deterministic and includes target, incident connection, and direct child', () => {
    const first = captureRemoteTombstonePreimage(project(), ['target']);
    const reordered = project();
    reordered.tasks.reverse();
    const second = captureRemoteTombstonePreimage(reordered, ['target']);

    expect(first.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(first.digest).toBe(second.digest);
    expect(first.taskIds).toEqual(['target']);
    expect(first.connectionIds).toEqual(['conn-1']);
    expect(first.childTaskIds).toEqual(['child']);
    expect(first.tasks[0].title).toBe('Target');
    expect(first.childTasks[0].parentId).toBe('target');
  });

  it('invalidates when a target task, incident connection, or direct child changes', () => {
    const base = captureRemoteTombstonePreimage(project(), ['target']).digest;
    const taskChanged = project();
    taskChanged.tasks.find(item => item.id === 'target')!.title = 'Changed target';
    const connectionChanged = project();
    connectionChanged.connections[0].title = 'Changed connection';
    const childChanged = project();
    childChanged.tasks.find(item => item.id === 'child')!.parentId = 'unrelated';

    expect(captureRemoteTombstonePreimage(taskChanged, ['target']).digest).not.toBe(base);
    expect(captureRemoteTombstonePreimage(connectionChanged, ['target']).digest).not.toBe(base);
    expect(captureRemoteTombstonePreimage(childChanged, ['target']).digest).not.toBe(base);
  });

  it('ignores unrelated project changes', () => {
    const base = captureRemoteTombstonePreimage(project(), ['target']).digest;
    const unrelatedChanged = project();
    unrelatedChanged.tasks.find(item => item.id === 'unrelated')!.title = 'Changed unrelated';
    expect(captureRemoteTombstonePreimage(unrelatedChanged, ['target']).digest).toBe(base);
  });

  it('keeps an absent target explicit for idempotent acceptance', () => {
    const preimage = captureRemoteTombstonePreimage(project(), ['missing']);
    expect(preimage.taskIds).toEqual(['missing']);
    expect(preimage.missingTaskIds).toEqual(['missing']);
    expect(preimage.tasks).toEqual([]);
    expect(preimage.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
});
