import { describe, expect, it } from 'vitest';
import type { Project, Task } from '../models';
import { buildConflictFieldEvidence } from './conflict-field-evidence.helpers';

function task(overrides: Partial<Task> & { id: string }): Task {
  return {
    title: overrides.title ?? overrides.id,
    content: overrides.content ?? '',
    stage: overrides.stage ?? 1,
    parentId: overrides.parentId ?? null,
    order: overrides.order ?? 1,
    rank: overrides.rank ?? 1000,
    status: overrides.status ?? 'active',
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    createdDate: overrides.createdDate ?? '2026-01-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-01-01T00:00:00.000Z',
    displayId: overrides.displayId ?? overrides.id,
    ...overrides,
  };
}

function project(tasks: Task[]): Project {
  return {
    id: 'project-1',
    name: 'Project',
    description: '',
    createdDate: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    tasks,
    connections: [],
  };
}

describe('conflict field evidence', () => {
  it('captures deterministic field-level old/new values and timestamps', () => {
    const local = project([task({ id: 'task-1', title: 'Local', updatedAt: '2026-01-02T00:00:00.000Z' })]);
    const remote = project([task({ id: 'task-1', title: 'Remote', updatedAt: '2026-01-03T00:00:00.000Z' })]);

    const evidence = buildConflictFieldEvidence(local, remote);

    expect(evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entityType: 'task',
        entityId: 'task-1',
        field: 'title',
        localValue: '"Local"',
        remoteValue: '"Remote"',
        localUpdatedAt: '2026-01-02T00:00:00.000Z',
        remoteUpdatedAt: '2026-01-03T00:00:00.000Z',
        baseUpdatedAt: null,
        baseEvidence: 'unavailable',
        source: 'project-sync',
      }),
    ]));
  });

  it('marks absent entities without inventing a merge value', () => {
    const local = project([task({ id: 'local-only' })]);
    const remote = project([task({ id: 'remote-only' })]);

    const evidence = buildConflictFieldEvidence(local, remote);

    expect(evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityId: 'local-only', field: '__presence__', localValue: '"present"', remoteValue: '"absent"' }),
      expect.objectContaining({ entityId: 'remote-only', field: '__presence__', localValue: '"absent"', remoteValue: '"present"' }),
    ]));
  });

  it('does not emit evidence for a semantically equal reordered sidecar', () => {
    const sidecar: NonNullable<Task['attentionMeta']> = { items: [], updatedAt: '2026-01-02T00:00:00.000Z' };
    const local = project([task({ id: 'task-1', attentionMeta: { updatedAt: sidecar.updatedAt, items: [] } })]);
    const remote = project([task({ id: 'task-1', attentionMeta: sidecar })]);

    expect(buildConflictFieldEvidence(local, remote)).toEqual([]);
  });

  it('does not report legacy null, undefined, empty-list, and false defaults as conflicts', () => {
    const local = project([task({
      id: 'task-1',
      attachments: undefined,
      tags: null as unknown as string[],
      hasIncompleteTask: undefined,
      dueDate: undefined,
      displayId: '?',
    })]);
    const remote = project([task({
      id: 'task-1',
      attachments: [],
      tags: [],
      hasIncompleteTask: false,
      dueDate: null,
      displayId: '',
    })]);

    expect(buildConflictFieldEvidence(local, remote)).toEqual([]);
  });

  it('keeps complete raw values in evidence for real conflicts', () => {
    const local = project([task({ id: 'task-1', content: 'local', tags: ['work'] })]);
    const remote = project([task({ id: 'task-1', content: 'remote', tags: ['home'] })]);

    const evidence = buildConflictFieldEvidence(local, remote);

    expect(evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'content', localValue: '"local"', remoteValue: '"remote"' }),
      expect.objectContaining({ field: 'tags', localValue: '["work"]', remoteValue: '["home"]' }),
    ]));
  });

  it('bounds large values while retaining an explicit truncation flag', () => {
    const text = 'x'.repeat(2000);
    const local = project([task({ id: 'task-1', content: text })]);
    const remote = project([task({ id: 'task-1', content: `${text}y` })]);

    const content = buildConflictFieldEvidence(local, remote).find(row => row.field === 'content');

    expect(content?.valueTruncated).toBe(true);
    expect(content?.localValue.length).toBeLessThanOrEqual(513);
    expect(content?.remoteValue.length).toBeLessThanOrEqual(513);
  });
});
