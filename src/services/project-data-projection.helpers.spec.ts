import { describe, expect, it } from 'vitest';
import type { Connection } from '../models';
import { createProject, createTask } from './task-trash.service.spec-helpers';
import { normalizeOfflineSnapshotProject } from './project-data-projection.helpers';

describe('lossless authoritative offline snapshot projection', () => {
  it('preserves original relations and their evidence even when an endpoint is soft deleted', () => {
    const stamp = '2026-12-07T00:00:00.000Z';
    const parent = createTask({ deletedAt: stamp });
    const child = createTask({ parentId: parent.id });
    const connections: Connection[] = [
      { id: crypto.randomUUID(), source: parent.id, target: child.id, title: 'Original relation body', deletedAt: stamp, updatedAt: stamp },
      { id: crypto.randomUUID(), source: parent.id, target: child.id, description: 'Legacy identity is independent', deletedAt: null, updatedAt: stamp },
    ];
    const project = { ...createProject([parent, child]), connections };
    const before = JSON.stringify(project);
    const once = normalizeOfflineSnapshotProject(project);
    const twice = normalizeOfflineSnapshotProject(once);
    expect(once.connections).toEqual(connections);
    expect(JSON.stringify(twice)).toBe(before);
    expect(JSON.stringify(project)).toBe(before);
  });
  it('does not turn view filtering into deletion of a retained relation with an unavailable endpoint', () => {
    const active = createTask();
    const connection: Connection = { id: crypto.randomUUID(), source: active.id, target: crypto.randomUUID(),
      title: 'Retain for inspect/export, invalid references are rejected at validation', updatedAt: '2026-12-07T00:00:00.000Z' };
    const project = { ...createProject([active]), connections: [connection] };
    expect(normalizeOfflineSnapshotProject(project).connections).toEqual([connection]);
  });
});
