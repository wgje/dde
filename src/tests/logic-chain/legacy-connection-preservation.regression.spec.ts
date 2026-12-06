import { describe, expect, it, vi } from 'vitest';
import type { Connection, Project, Task } from '../../models';
import { normalizeTaskRecordProjectConnections } from '../../services/task-record-tracking-normalize-project.helpers';
import { filterParentChildDuplicateConnections, softDeleteParentChildDuplicateConnections } from '../../utils/parent-child-connection-integrity';

const baseline = '2026-12-01T00:00:00.000Z';
function fixture(): Project {
  const parentId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const task = (id: string, parentId: string | null): Task => ({
    id, parentId, title: id, content: `Original content ${id}`, status: 'active',
    stage: parentId === null ? 1 : 2, order: 0, rank: 1000, x: 0, y: 0,
    createdDate: baseline, updatedAt: baseline, displayId: id,
  });
  const connections: Connection[] = [
    { id: crypto.randomUUID(), source: parentId, target: childId,
      title: '用户保存的业务关联', description: '端点相同不证明它是生成的父子线',
      updatedAt: baseline, deletedAt: null },
    { id: crypto.randomUUID(), source: childId, target: parentId,
      description: '', updatedAt: baseline, deletedAt: null },
  ];
  return { id: crypto.randomUUID(), name: 'Synthetic relation preservation', description: '',
    createdDate: baseline, updatedAt: baseline, version: 1,
    tasks: [task(parentId, null), task(childId, parentId)], connections };
}

describe('legacy relation preservation across structural normalization and import', () => {
  it('never publishes an inferred tombstone for an existing relation merely sharing a hierarchy endpoint pair', () => {
    const project = fixture();
    const before = JSON.stringify(project);
    const logger = { warn: vi.fn() };
    const result = normalizeTaskRecordProjectConnections(project, logger);
    expect(JSON.stringify(result), 'ordinary task recording must preserve original relations').toBe(before);
    expect(result).toBe(project);
    expect(result.connections[0].deletedAt).toBeNull();
    expect(result.connections[0].updatedAt).toBe(baseline);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(JSON.stringify(project), 'original input remains unchanged').toBe(before);
  });
  it.each(['', '有内容的关联'])('preserves an unknown legacy import with title %j; title and endpoints do not prove provenance', title => {
    const project = fixture();
    project.connections[0] = { ...project.connections[0], title };
    const before = JSON.stringify(project.connections);
    const imported = filterParentChildDuplicateConnections(project.tasks, project.connections);
    expect(JSON.stringify(imported)).toBe(before);
    expect(imported).toBe(project.connections);
  });
  it('does not convert structural overlap into an implicit deletion operation', () => {
    const project = fixture();
    const before = JSON.stringify(project.connections);
    const result = softDeleteParentChildDuplicateConnections(project.tasks, project.connections, '2026-12-06T00:00:00.000Z');
    expect(JSON.stringify(result)).toBe(before);
    expect(result).toBe(project.connections);
  });
  it('keeps real existing tombstones and all original IDs unchanged on repeated normalization', () => {
    const project = fixture();
    project.connections[0] = { ...project.connections[0], deletedAt: baseline };
    const before = JSON.stringify(project);
    const logger = { warn: vi.fn() };
    const once = normalizeTaskRecordProjectConnections(project, logger);
    const twice = normalizeTaskRecordProjectConnections(once, logger);
    expect(JSON.stringify(twice)).toBe(before);
    expect(twice).toBe(project);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
