import { describe, expect, it } from 'vitest';
import type { Connection, Task } from '../../models';
import { sanitizeProject } from '../../utils/validation';

const stamp = '2026-12-11T00:00:00.000Z';

function tasks(): Task[] {
  const base = {
    content: '', stage: 1, order: 0, rank: 1000, status: 'active' as const,
    x: 0, y: 0, createdDate: stamp, updatedAt: stamp, displayId: 't',
  };
  return [
    { ...base, id: 'parent', title: 'Parent', parentId: null, displayId: 'P' },
    { ...base, id: 'child', title: 'Child', parentId: 'parent', displayId: 'C' },
  ];
}

describe('connection relation semantics persistence boundaries', () => {
  it('preserves a same-endpoint explicit relation and the structural truth during sanitize', () => {
    const connection: Connection = {
      id: 'relation-explicit', source: 'parent', target: 'child',
      title: '用户关联', description: '不是自动生成的父子线',
      relationKind: 'reference', updatedAt: stamp,
    };
    const project = sanitizeProject({
      id: 'project', name: 'P', tasks: tasks(), connections: [connection],
    });
    expect(project.tasks.find(task => task.id === 'child')?.parentId).toBe('parent');
    expect(project.connections).toEqual([connection]);
    expect(project.connections[0].relationKind).toBe('reference');
  });

  it('does not invent semantics for a legacy record lacking relationKind', () => {
    const legacy: Connection = {
      id: 'relation-legacy', source: 'parent', target: 'child', updatedAt: stamp,
    };
    const project = sanitizeProject({
      id: 'project', name: 'P', tasks: tasks(), connections: [legacy],
    });
    expect(project.connections).toEqual([legacy]);
    expect('relationKind' in project.connections[0]).toBe(false);
  });

  it('retains both same-endpoint IDs independently through sanitize and rejects unknown kinds', () => {
    const dependencies: Connection[] = [
      { id: 'relation-a', source: 'parent', target: 'child', relationKind: 'dependency', updatedAt: stamp },
      { id: 'relation-b', source: 'parent', target: 'child', relationKind: 'reference', updatedAt: stamp },
      { id: 'relation-c', source: 'parent', target: 'child', updatedAt: stamp },
    ];
    const project = sanitizeProject({
      id: 'project', name: 'P', tasks: tasks(), connections: dependencies,
    });
    expect(project.connections.map(connection => connection.id)).toEqual([
      'relation-a', 'relation-b', 'relation-c',
    ]);
    expect(project.connections.map(connection => connection.relationKind)).toEqual([
      'dependency', 'reference', undefined,
    ]);
  });
});
