import { describe, expect, it } from 'vitest';
import { normalizeOfflineSnapshotProject } from './project-data-projection';
import { validateOfflineSnapshotProjects } from './project-offline-snapshot-validation';

function snapshotWithRevision(structureRevision: unknown) {
  return [{
    id: '20000000-0000-4000-8000-000000000001',
    name: 'project',
    description: '',
    createdDate: '2026-12-07T00:00:00.000Z',
    tasks: [{
      id: '00000000-0000-4000-8000-000000000001',
      title: 'task',
      content: 'body',
      displayId: 'T1',
      createdDate: '2026-12-07T00:00:00.000Z',
      stage: null,
      parentId: null,
      order: 0,
      rank: 0,
      x: 0,
      y: 0,
      status: 'active',
      structureRevision,
    }],
    connections: [] as unknown[],
  }];
}

describe('offline snapshot structure revision', () => {
  it('preserves an exact bigint revision string across validation', () => {
    const projects = snapshotWithRevision('9007199254740993');
    const result = validateOfflineSnapshotProjects(projects);
    expect(result.valid).toBe(true);
    if (!result.valid) return;
    expect(result.projects[0].tasks[0].structureRevision).toBe('9007199254740993');
    expect(normalizeOfflineSnapshotProject(result.projects[0]).tasks[0].structureRevision)
      .toBe('9007199254740993');
  });

  it('rejects a non-string or out-of-range structural revision', () => {
    expect(validateOfflineSnapshotProjects(snapshotWithRevision(1))).toMatchObject({ valid: false });
    expect(validateOfflineSnapshotProjects(snapshotWithRevision('9223372036854775808'))).toMatchObject({ valid: false });
  });
  it('keeps historical unknown relations and validates explicit kinds before normalizing stored rows', () => {
    const [project] = snapshotWithRevision('12');
    const source = project.tasks[0];
    const target = { ...source, id: crypto.randomUUID() };
    project.tasks.push(target);
    const legacy = { id: crypto.randomUUID(), source: source.id, target: target.id };
    const explicit = { ...legacy, id: crypto.randomUUID(), relationKind: 'reference' };
    project.connections.push(legacy, explicit);
    const checked = validateOfflineSnapshotProjects([project]);
    expect(checked.valid).toBe(true);
    if (!checked.valid) return;
    expect(normalizeOfflineSnapshotProject(checked.projects[0]).connections).toEqual([legacy, explicit]);
    project.connections[1] = { ...explicit, relationKind: 'parent-child' };
    expect(validateOfflineSnapshotProjects([project])).toMatchObject({ valid: false,
      errors: expect.arrayContaining([expect.stringMatching(/relationKind/)]),
    });
  });
});
