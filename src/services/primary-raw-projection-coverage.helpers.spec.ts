import { describe, expect, it } from 'vitest';

import type { Connection, Project, Task } from '../models';
import { DB_CONFIG } from '../app/core/state/persistence/indexeddb.service';
import type {
  PrimaryRawEvidence,
  PrimaryRawEvidenceRow,
  PrimaryRawStoreEvidence,
} from './primary-raw-evidence';
import {
  applyProjectionCoverageToAssessment,
  assessPrimaryRawProjectionCoverage,
  projectionCoverageReasons,
} from './primary-raw-projection-coverage.helpers';

const TIMESTAMP = '2026-12-17T00:00:00.000Z';

function project(
  id: string,
  tasks: Task[] = [],
  connections: Connection[] = [],
): Project {
  return {
    id,
    name: id,
    description: '',
    createdDate: TIMESTAMP,
    updatedAt: TIMESTAMP,
    tasks,
    connections,
  };
}

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    content: id,
    stage: null,
    parentId: null,
    order: 0,
    rank: 0,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: TIMESTAMP,
    updatedAt: TIMESTAMP,
    displayId: id,
    ...overrides,
  };
}

function connection(id: string, overrides: Partial<Connection> = {}): Connection {
  return {
    id,
    source: 'task-1',
    target: 'task-1',
    updatedAt: TIMESTAMP,
    ...overrides,
  };
}

function row(value: Record<string, unknown>): PrimaryRawEvidenceRow {
  return {
    physicalKey: String(value['id']),
    physicalKeyKind: 'string',
    value,
  };
}

function store(
  name: PrimaryRawStoreEvidence['name'],
  keyPath: 'id' | 'key',
  rows: PrimaryRawEvidenceRow[] = [],
): PrimaryRawStoreEvidence {
  return {
    name,
    status: 'captured',
    complete: true,
    schema: { keyPath, autoIncrement: false, expectedKeyPath: keyPath, canonical: true },
    rows,
    observedRowCount: rows.length,
    failures: [],
  };
}

function evidence(input: {
  projects?: Record<string, unknown>[];
  tasks?: Record<string, unknown>[];
  connections?: Record<string, unknown>[];
  status?: PrimaryRawEvidence['coverage']['status'];
} = {}): PrimaryRawEvidence {
  const status = input.status ?? 'complete';
  return {
    schemaVersion: 1,
    exportKind: 'raw-primary-store-evidence',
    restorable: false,
    deviceScoped: true,
    ownerProven: false,
    dbName: 'nanoflow-store-cache',
    capturedAt: TIMESTAMP,
    coverage: {
      status,
      complete: status === 'complete',
      storeNamesRequested: ['projects', 'tasks', 'connections', 'meta', 'sync_cursors'],
      storeNamesRead: status === 'missing' ? [] : ['projects', 'tasks', 'connections', 'meta', 'sync_cursors'],
      missingStoreNames: [],
      schemaMismatchStoreNames: [],
      failures: [],
      structuredValueCount: 0,
    },
    stores: [
      store(DB_CONFIG.stores.projects, 'id', (input.projects ?? []).map(row)),
      store(DB_CONFIG.stores.tasks, 'id', (input.tasks ?? []).map(row)),
      store(DB_CONFIG.stores.connections, 'id', (input.connections ?? []).map(row)),
      store(DB_CONFIG.stores.meta, 'key'),
      store(DB_CONFIG.stores.syncCursors, 'key'),
    ],
  };
}

describe('primary raw projection coverage', () => {
  it('reports every missing physical project, task, and connection while allowing extra memory entities', () => {
    const coverage = assessPrimaryRawProjectionCoverage(
      evidence({
        projects: [{ id: 'project-1' }],
        tasks: [{ id: 'task-1', projectId: 'project-1' }],
        connections: [{ id: 'conn-1', projectId: 'project-1' }],
      }),
      [project('project-extra', [task('task-extra')], [connection('conn-extra')])],
    );

    expect(coverage).toMatchObject({
      evaluated: true,
      complete: false,
      requiresRawEvidence: true,
      missingProjectIds: ['project-1'],
      missingTaskIds: ['task-1'],
      missingConnectionIds: ['conn-1'],
    });
    expect(projectionCoverageReasons(coverage)).toEqual([
      'projection-missing-projects:1',
      'projection-missing-tasks:1',
      'projection-missing-connections:1',
    ]);
  });

  it('allows newer and extra memory entities while retaining soft-deleted physical coverage', () => {
    const physical = evidence({
      projects: [{ id: 'project-1', deletedAt: '2026-12-16T00:00:00.000Z' }],
      tasks: [{ id: 'task-1', projectId: 'project-1', deletedAt: '2026-12-16T00:00:00.000Z' }],
      connections: [{ id: 'conn-1', projectId: 'project-1', deletedAt: '2026-12-16T00:00:00.000Z' }],
    });
    const before = JSON.stringify(physical);
    const coverage = assessPrimaryRawProjectionCoverage(physical, [
      project('project-1', [
        task('task-1', { content: 'newer memory content', deletedAt: '2026-12-16T00:00:00.000Z' }),
      ], [
        connection('conn-1', { title: 'newer memory title', deletedAt: '2026-12-16T00:00:00.000Z' }),
      ]),
      project('project-extra', [task('task-extra')], [connection('conn-extra')]),
    ]);

    expect(coverage).toMatchObject({ complete: true, requiresRawEvidence: false });
    expect(JSON.stringify(physical)).toBe(before);
  });

  it('rejects cross-project assignment even when the entity ID exists elsewhere', () => {
    const coverage = assessPrimaryRawProjectionCoverage(
      evidence({
        projects: [{ id: 'project-1' }, { id: 'project-2' }],
        tasks: [{ id: 'task-1', projectId: 'project-1' }],
        connections: [{ id: 'conn-1', projectId: 'project-1' }],
      }),
      [
        project('project-1'),
        project('project-2', [task('task-1')], [connection('conn-1')]),
      ],
    );

    expect(coverage).toMatchObject({
      missingProjectIds: [],
      missingTaskIds: [],
      missingConnectionIds: [],
      taskProjectMismatchIds: ['task-1'],
      connectionProjectMismatchIds: ['conn-1'],
      complete: false,
      requiresRawEvidence: true,
    });
    expect(projectionCoverageReasons(coverage)).toEqual([
      'projection-task-project-mismatch:1',
      'projection-connection-project-mismatch:1',
    ]);
  });

  it('allows legacy projectId-less physical entities with one projection assignment', () => {
    const coverage = assessPrimaryRawProjectionCoverage(
      evidence({
        projects: [{ id: 'project-1' }],
        tasks: [{ id: 'task-1' }],
        connections: [{ id: 'conn-1' }],
      }),
      [project('project-1', [task('task-1')], [connection('conn-1')])],
    );

    expect(coverage).toMatchObject({
      complete: true,
      requiresRawEvidence: false,
      missingTaskIds: [],
      missingConnectionIds: [],
      ambiguousTaskIds: [],
      ambiguousConnectionIds: [],
    });
  });

  it('rejects ambiguous legacy IDs and skips projection checks only when the physical DB is missing', () => {
    const ambiguous = assessPrimaryRawProjectionCoverage(
      evidence({
        projects: [{ id: 'project-1' }, { id: 'project-2' }],
        tasks: [{ id: 'task-1' }],
        connections: [{ id: 'conn-1' }],
      }),
      [
        project('project-1', [task('task-1')], [connection('conn-1')]),
        project('project-2', [task('task-1')], [connection('conn-1')]),
      ],
    );
    expect(ambiguous).toMatchObject({
      ambiguousTaskIds: ['task-1'],
      ambiguousConnectionIds: ['conn-1'],
      complete: false,
    });

    const missing = assessPrimaryRawProjectionCoverage(
      evidence({ status: 'missing' }),
      [project('project-extra')],
    );
    expect(missing).toMatchObject({
      evaluated: false,
      complete: true,
      requiresRawEvidence: false,
    });
  });

  it('rejects duplicate project, task, and connection IDs while keeping unique extra-memory entities representable', () => {
    const coverage = assessPrimaryRawProjectionCoverage(
      evidence({ status: 'missing' }),
      [
        project('project-1', [task('task-1'), task('task-1')], [connection('conn-1')]),
        project('project-1', [task('task-extra')]),
        project('project-2', [task('task-1')], [connection('conn-1'), connection('conn-extra')]),
      ],
    );

    expect(coverage).toMatchObject({
      evaluated: false,
      complete: false,
      requiresRawEvidence: true,
      duplicateProjectIds: ['project-1'],
      duplicateTaskIds: ['task-1'],
      duplicateConnectionIds: ['conn-1'],
    });
    expect(projectionCoverageReasons(coverage)).toEqual([
      'projection-duplicate-project-ids:1',
      'projection-duplicate-task-ids:1',
      'projection-duplicate-connection-ids:1',
    ]);
    expect(coverage.duplicateTaskIds).not.toContain('task-extra');
    expect(coverage.duplicateConnectionIds).not.toContain('conn-extra');
  });

  it('merges projection reasons into the existing typed raw assessment', () => {
    const coverage = assessPrimaryRawProjectionCoverage(
      evidence({ projects: [{ id: 'project-1' }] }),
      [],
    );
    const assessment = applyProjectionCoverageToAssessment({
      requiresRawEvidence: false,
      coverageStatus: 'complete',
      reasons: [],
      invalidEntityRowCounts: {},
      invalidCursorRowCount: 0,
      unexpectedMetaRowCount: 0,
      schemaMismatchStoreNames: [],
    }, coverage);

    expect(assessment).toMatchObject({
      requiresRawEvidence: true,
      coverageStatus: 'complete',
      reasons: ['projection-missing-projects:1'],
    });
  });
});
