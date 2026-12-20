import { describe, expect, it } from 'vitest';
import type { Task, Connection } from '../../../../models';
import type { ConnectionRow, TaskRow } from '../../../../models/supabase-types';
import {
  buildProjectDeltaDrift,
  createEmptyProjectDeltaDrift,
  resolveProjectDeltaWindow,
} from './project-sync-drift.helpers';

describe('project sync drift helpers', () => {
  it('computes the larger of safety lookback and current clock drift', () => {
    expect(resolveProjectDeltaWindow(
      '2026-04-29T08:00:30.000Z',
      -45_000,
      30_000,
    )).toEqual({
      lookbackMs: 45_000,
      effectiveSince: '2026-04-29T07:59:45.000Z',
    });
  });

  it('returns a fresh empty drift result', () => {
    const first = createEmptyProjectDeltaDrift();
    const second = createEmptyProjectDeltaDrift();

    first.tasks.push(task('mutated', '2026-04-29T08:00:00.000Z'));

    expect(second).toEqual({ tasks: [], connections: [], nextCursor: null });
  });

  it('replays the whole timestamp boundary while filtering older rows and advancing the cursor', () => {
    const drift = buildProjectDeltaDrift({
      taskRows: [
        taskRow('task-older', '2026-04-29T08:00:29.000Z', 'before boundary'),
        taskRow('task-a', '2026-04-29T08:00:30.000Z', 'old'),
        taskRow('task-b', '2026-04-29T08:00:30.000Z', 'newer-same-timestamp'),
        taskRow('task-c', '2026-04-29T08:00:35.000Z', 'latest'),
        taskRow('task-c', '2026-04-29T08:00:31.000Z', 'stale-duplicate'),
      ],
      connectionRows: [
        connectionRow('conn-a', '2026-04-29T08:00:30.000Z'),
        connectionRow('conn-z', '2026-04-29T08:00:35.000Z'),
      ],
      lastCursor: { updatedAt: '2026-04-29T08:00:30.000Z', entityType: 'task', id: 'task-a' },
      rowToTask: (row) => task(row.id, row.updated_at, row.title),
      rowToConnection: (row) => connection(row.id, row.updated_at),
    });

    expect(drift.tasks.map((item) => [item.id, item.title])).toEqual([
      ['task-a', 'old'],
      ['task-b', 'newer-same-timestamp'],
      ['task-c', 'latest'],
    ]);
    expect(drift.connections.map((item) => item.id)).toEqual(['conn-a', 'conn-z']);
    expect(drift.nextCursor).toEqual({
      updatedAt: '2026-04-29T08:00:35.000Z',
      entityType: 'connection',
      id: 'conn-z',
    });
  });

  it('selects the newer payload and advances nextCursor for reverse-ordered microsecond task/connection rows', () => {
    const taskNewer = '2026-12-07T04:00:00.123900+00:00';
    const taskOlder = '2026-12-07T04:00:00.123100+00:00';
    const connNewer = '2026-12-07T04:00:00.123800+00:00';
    const connOlder = '2026-12-07T04:00:00.123000+00:00';
    const drift = buildProjectDeltaDrift({
      taskRows: [
        taskRow('task-a', taskNewer, 'newer'),
        taskRow('task-a', taskOlder, 'older'),
      ],
      connectionRows: [
        connectionRow('conn-a', connNewer),
        connectionRow('conn-a', connOlder),
      ],
      lastCursor: null,
      rowToTask: (row) => task(row.id, row.updated_at, row.title),
      rowToConnection: (row) => connection(row.id, row.updated_at),
    });

    expect(drift.tasks.map((item) => [item.id, item.updatedAt, item.title])).toEqual([
      ['task-a', taskNewer, 'newer'],
    ]);
    expect(drift.connections.map((item) => [item.id, item.updatedAt])).toEqual([
      ['conn-a', connNewer],
    ]);
    expect(drift.nextCursor).toEqual({ updatedAt: taskNewer, entityType: 'task', id: 'task-a' });
  });

  it('keeps a late-visible task at the connection cursor timestamp', () => {
    const updatedAt = '2026-12-18T05:00:00.000Z';
    const drift = buildProjectDeltaDrift({
      taskRows: [taskRow('task-late', updatedAt, 'arrived after cursor read')],
      connectionRows: [],
      lastCursor: { updatedAt, entityType: 'connection', id: 'conn-z' },
      rowToTask: row => task(row.id, row.updated_at, row.title),
      rowToConnection: row => connection(row.id, row.updated_at),
    });

    expect(drift.tasks.map(row => [row.id, row.content])).toEqual([
      ['task-late', 'arrived after cursor read'],
    ]);
    expect(drift.nextCursor).toEqual({ updatedAt, entityType: 'connection', id: 'conn-z' });
  });
});

function taskRow(id: string, updatedAt: string, title: string): TaskRow {
  return {
    structure_revision: 0,
    id,
    project_id: 'project-1',
    title,
    content: title,
    stage: 1,
    parent_id: null,
    order: 0,
    rank: 1000,
    status: 'active',
    x: 0,
    y: 0,
    updated_at: updatedAt,
    created_at: '2026-04-29T08:00:00.000Z',
    completed_at: null,
    deleted_at: null,
    short_id: id,
    priority: null,
    due_date: null,
    expected_minutes: null,
    cognitive_load: null,
    wait_minutes: null,
    parking_meta: null,
    attention_meta: null,
    attachments: [],
    tags: [],
  };
}

function connectionRow(id: string, updatedAt: string): ConnectionRow {
  return {
    id,
    project_id: 'project-1',
    source_id: 'task-a',
    target_id: 'task-b',
    title: '',
    description: '',
    created_at: '2026-04-29T08:00:00.000Z',
    deleted_at: null,
    updated_at: updatedAt,
    identity_version: 1,
    relation_kind: null,
  };
}

function task(id: string, updatedAt: string, title = id): Task {
  return {
    id,
    title,
    content: title,
    stage: 1,
    parentId: null,
    order: 0,
    rank: 1000,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: updatedAt,
    updatedAt,
    displayId: id,
    attachments: [],
  };
}

function connection(id: string, updatedAt: string): Connection {
  return {
    id,
    source: 'task-a',
    target: 'task-b',
    title: '',
    description: '',
    deletedAt: null,
    updatedAt,
  };
}
