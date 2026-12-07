import { describe, it, expect } from 'vitest';
import {
  dedupeTasksByLatest,
  dedupeConnectionsByLatest,
  computeProjectSyncCursor,
  isProjectRowAfterCursor,
  buildProjectSyncCursorFromProject,
} from './sync-delta-projection';
import type { Task, Connection, Project } from '../../../../models';
import type { TaskRow, ConnectionRow } from '../../../../models/supabase-types';
import type { ProjectSyncCursor } from '../../state/persistence';

function task(id: string, updatedAt: string, content = id): Task {
  return { id, updatedAt, content } as unknown as Task;
}
function conn(id: string, updatedAt: string): Connection {
  return { id, updatedAt } as unknown as Connection;
}

// Real repro: these collide at Date#getTime (same millisecond) but 123900 > 123100.
const NEWER_US = '2026-12-07T04:00:00.123900+00:00';
const OLDER_US = '2026-12-07T04:00:00.123100+00:00';

describe('sync-delta-projection · dedupe', () => {
  it('dedupeTasksByLatest 保留最新 updatedAt', () => {
    const result = dedupeTasksByLatest([
      task('a', '2026-01-01T00:00:00.000Z'),
      task('a', '2026-03-01T00:00:00.000Z'),
      task('b', '2026-02-01T00:00:00.000Z'),
    ]);
    expect(result).toHaveLength(2);
    expect(result.find(t => t.id === 'a')?.updatedAt).toBe('2026-03-01T00:00:00.000Z');
  });

  it('dedupeConnectionsByLatest 时间戳相等时保留后者', () => {
    const result = dedupeConnectionsByLatest([
      conn('c', '2026-01-01T00:00:00.000Z'),
      conn('c', '2026-01-01T00:00:00.000Z'),
    ]);
    expect(result).toHaveLength(1);
  });

  it('dedupeTasksByLatest 较新在前/较旧在后保留较新（同毫秒不同微秒）', () => {
    const result = dedupeTasksByLatest([task('a', NEWER_US, 'newer'), task('a', OLDER_US, 'older')]);
    expect(result).toHaveLength(1);
    expect(result[0].updatedAt).toBe(NEWER_US);
    expect(result[0].content).toBe('newer');
  });

  it('dedupeTasksByLatest 较旧在前/较新在后保留较新（同毫秒不同微秒）', () => {
    const result = dedupeTasksByLatest([task('a', OLDER_US, 'older'), task('a', NEWER_US, 'newer')]);
    expect(result).toHaveLength(1);
    expect(result[0].updatedAt).toBe(NEWER_US);
    expect(result[0].content).toBe('newer');
  });

  it('dedupeConnectionsByLatest 较新在前/较旧在后保留较新（同毫秒不同微秒）', () => {
    const result = dedupeConnectionsByLatest([conn('c', NEWER_US), conn('c', OLDER_US)]);
    expect(result).toHaveLength(1);
    expect(result[0].updatedAt).toBe(NEWER_US);
  });

  it('dedupeConnectionsByLatest 较旧在前/较新在后保留较新（同毫秒不同微秒）', () => {
    const result = dedupeConnectionsByLatest([conn('c', OLDER_US), conn('c', NEWER_US)]);
    expect(result).toHaveLength(1);
    expect(result[0].updatedAt).toBe(NEWER_US);
  });

  it('dedupeTasksByLatest 同毫秒不同微秒且时区等价（+00:00 与 Z）保留较新', () => {
    const result = dedupeTasksByLatest([
      task('a', '2026-12-07T04:00:00.123900Z', 'newer-z'),
      task('a', '2026-12-07T04:00:00.123100+00:00', 'older-offset'),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].content).toBe('newer-z');
  });

  it('dedupeTasksByLatest 分数位长度不同（9 位 vs 3 位）保留较新', () => {
    const result = dedupeTasksByLatest([
      task('a', '2026-12-07T04:00:00.123100000Z', 'newer-9'),
      task('a', '2026-12-07T04:00:00.123Z', 'older-3'),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].content).toBe('newer-9');
  });

  it('dedupeTasksByLatest 真正相等 timestamp 保留后者', () => {
    const result = dedupeTasksByLatest([
      task('a', NEWER_US, 'first'),
      task('a', '2026-12-07T04:00:00.123900Z', 'second'),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].content).toBe('second');
  });

  it('dedupeConnectionsByLatest 真正相等 timestamp 保留后者', () => {
    const result = dedupeConnectionsByLatest([
      { id: 'c', updatedAt: NEWER_US, title: 'first' } as unknown as Connection,
      { id: 'c', updatedAt: '2026-12-07T04:00:00.123900Z', title: 'second' } as unknown as Connection,
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].title).toBe('second');
  });

  it('dedupeTasksByLatest 缺值/无效 updatedAt 保持现有行为', () => {
    // 旧语义：缺失视为 0。
    const missing = dedupeTasksByLatest([
      { id: 'a', content: 'first' } as unknown as Task,
      { id: 'a', content: 'second' } as unknown as Task,
    ]);
    expect(missing).toHaveLength(1);
    expect(missing[0].content).toBe('second');

    // 旧语义：后续缺值(0) >= 已有正时间(false)，保留已有。
    const nextMissing = dedupeTasksByLatest([
      task('a', NEWER_US, 'existing'),
      { id: 'a', content: 'missing' } as unknown as Task,
    ]);
    expect(nextMissing).toHaveLength(1);
    expect(nextMissing[0].content).toBe('existing');

    // 旧语义：无效日期为 NaN，NaN >= NaN 为 false，保留前者。
    const invalid = dedupeTasksByLatest([
      task('a', 'not-a-date', 'first'),
      task('a', 'not-a-date', 'second'),
    ]);
    expect(invalid).toHaveLength(1);
    expect(invalid[0].content).toBe('first');
  });

  it('dedupe 缺值/空值与 pre1970/epoch/post1970 的 numeric fallback 与旧语义一致', () => {
    const cases: Array<{ first: string | undefined; second: string | undefined; expected: string }> = [
      { first: undefined, second: undefined, expected: 'second' },
      { first: undefined, second: '1969-12-31T23:59:59.999Z', expected: 'first' },
      { first: undefined, second: '1970-01-01T00:00:00.000Z', expected: 'second' },
      { first: undefined, second: '1970-01-01T00:00:00.001Z', expected: 'second' },
      { first: '', second: undefined, expected: 'second' },
      { first: '', second: '1969-12-31T23:59:59.999Z', expected: 'first' },
      { first: '', second: '1970-01-01T00:00:00.000Z', expected: 'second' },
      { first: '', second: '1970-01-01T00:00:00.001Z', expected: 'second' },
      { first: '1969-12-31T23:59:59.999Z', second: undefined, expected: 'second' },
      { first: '1969-12-31T23:59:59.999Z', second: '', expected: 'second' },
      { first: '1970-01-01T00:00:00.000Z', second: undefined, expected: 'second' },
      { first: '1970-01-01T00:00:00.000Z', second: '', expected: 'second' },
      { first: '1970-01-01T00:00:00.001Z', second: undefined, expected: 'first' },
      { first: '1970-01-01T00:00:00.001Z', second: '', expected: 'first' },
    ];
    for (const testCase of cases) {
      const expected = testCase.expected === 'first' ? 'first' : 'second';
      const tasks = dedupeTasksByLatest([
        { id: 'a', updatedAt: testCase.first, content: 'first' } as Task,
        { id: 'a', updatedAt: testCase.second, content: 'second' } as Task,
      ]);
      const connections = dedupeConnectionsByLatest([
        { id: 'c', updatedAt: testCase.first, title: 'first' } as Connection,
        { id: 'c', updatedAt: testCase.second, title: 'second' } as Connection,
      ]);
      expect([tasks[0].content, connections[0].title], JSON.stringify(testCase)).toEqual([expected, expected]);
    }
  });

  it('dedupe 不改变输入实体数组与对象', () => {
    const first = task('a', OLDER_US, 'older');
    const second = task('a', NEWER_US, 'newer');
    const input = [first, second];
    const snapshot = input.slice();

    const result = dedupeTasksByLatest(input);

    expect(input).toEqual(snapshot);
    expect(input[0]).toBe(first);
    expect(input[1]).toBe(second);
    expect(result[0]).toBe(second);
  });
});

describe('sync-delta-projection · cursor', () => {
  it('computeProjectSyncCursor 取最大游标', () => {
    const taskRows = [
      { id: 't1', updated_at: '2026-01-01T00:00:00.000Z' },
      { id: 't2', updated_at: '2026-05-01T00:00:00.000Z' },
    ] as unknown as TaskRow[];
    const connRows = [
      { id: 'c1', updated_at: '2026-02-01T00:00:00.000Z' },
    ] as unknown as ConnectionRow[];
    const cursor = computeProjectSyncCursor(taskRows, connRows);
    expect(cursor?.updatedAt).toBe('2026-05-01T00:00:00.000Z');
    expect(cursor?.id).toBe('t2');
  });

  it('computeProjectSyncCursor 空输入返回 null', () => {
    expect(computeProjectSyncCursor([], [])).toBeNull();
  });

  it('isProjectRowAfterCursor 无游标视为全量通过', () => {
    expect(isProjectRowAfterCursor('task', 't1', '2026-01-01T00:00:00.000Z', null)).toBe(true);
  });

  it('isProjectRowAfterCursor 早于游标返回 false', () => {
    const cursor: ProjectSyncCursor = { updatedAt: '2026-05-01T00:00:00.000Z', entityType: 'task', id: 't9' };
    expect(isProjectRowAfterCursor('task', 't1', '2026-01-01T00:00:00.000Z', cursor)).toBe(false);
  });

  it('isProjectRowAfterCursor 非字符串入参返回 false（有游标时）', () => {
    const cursor: ProjectSyncCursor = { updatedAt: '2026-05-01T00:00:00.000Z', entityType: 'task', id: 't9' };
    expect(isProjectRowAfterCursor('task', 123, '2026-06-01T00:00:00.000Z', cursor)).toBe(false);
  });

  it('buildProjectSyncCursorFromProject 综合项目/任务/连接取最大', () => {
    const project = {
      id: 'p1',
      updatedAt: '2026-01-01T00:00:00.000Z',
      tasks: [task('t1', '2026-04-01T00:00:00.000Z')],
      connections: [conn('c1', '2026-02-01T00:00:00.000Z')],
    } as unknown as Project;
    const cursor = buildProjectSyncCursorFromProject(project);
    expect(cursor?.updatedAt).toBe('2026-04-01T00:00:00.000Z');
    expect(cursor?.entityType).toBe('task');
  });
});
