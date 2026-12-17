import type { Project } from '../models';
import { DB_CONFIG } from '../app/core/state/persistence/indexeddb.service';
import type {
  PrimaryRawEvidence,
  PrimaryRawEvidenceAssessment,
  PrimaryRawEvidenceRow,
} from './primary-raw-evidence';

export interface PrimaryRawProjectionCoverage {
  readonly evaluated: boolean;
  readonly complete: boolean;
  readonly requiresRawEvidence: boolean;
  readonly missingProjectIds: string[];
  readonly missingTaskIds: string[];
  readonly missingConnectionIds: string[];
  readonly taskProjectMismatchIds: string[];
  readonly connectionProjectMismatchIds: string[];
  readonly ambiguousTaskIds: string[];
  readonly ambiguousConnectionIds: string[];
  readonly duplicateProjectIds: string[];
  readonly duplicateTaskIds: string[];
  readonly duplicateConnectionIds: string[];
}

interface ProjectionIndexes {
  readonly projectIds: Set<string>;
  readonly taskProjects: Map<string, Set<string>>;
  readonly connectionProjects: Map<string, Set<string>>;
  readonly duplicateProjectIds: string[];
  readonly duplicateTaskIds: string[];
  readonly duplicateConnectionIds: string[];
}

/**
 * Compares captured physical entity IDs with the caller's authoritative in-memory projection.
 * It never compares content or writes physical values back: newer in-memory content and extra
 * in-memory entities are allowed, while missing physical entities or an unconfirmable project
 * assignment fail closed. The walk is O(P+T+C).
 */
export function assessPrimaryRawProjectionCoverage(
  evidence: PrimaryRawEvidence,
  projects: readonly Project[],
): PrimaryRawProjectionCoverage {
  const indexes = buildProjectionIndexes(projects);
  const duplicateProjectIds = indexes.duplicateProjectIds;
  const duplicateTaskIds = indexes.duplicateTaskIds;
  const duplicateConnectionIds = indexes.duplicateConnectionIds;
  const missingProjectIds: string[] = [];
  const missingTaskIds: string[] = [];
  const missingConnectionIds: string[] = [];
  const taskProjectMismatchIds: string[] = [];
  const connectionProjectMismatchIds: string[] = [];
  const ambiguousTaskIds: string[] = [];
  const ambiguousConnectionIds: string[] = [];

  if (evidence.coverage.status !== 'missing') {
    const projectRows = rowsForStore(evidence, DB_CONFIG.stores.projects);
    const taskRows = rowsForStore(evidence, DB_CONFIG.stores.tasks);
    const connectionRows = rowsForStore(evidence, DB_CONFIG.stores.connections);

    for (const row of projectRows) {
      const projectId = entityId(row);
      if (projectId !== null && !indexes.projectIds.has(projectId)) {
        missingProjectIds.push(projectId);
      }
    }

    for (const row of taskRows) {
      const taskId = entityId(row);
      if (taskId === null) continue;
      const assignments = indexes.taskProjects.get(taskId);
      if (assignments === undefined || assignments.size === 0) {
        missingTaskIds.push(taskId);
        continue;
      }
      assessEntityAssignment(
        row,
        assignments,
        taskProjectMismatchIds,
        ambiguousTaskIds,
      );
    }

    for (const row of connectionRows) {
      const connectionId = entityId(row);
      if (connectionId === null) continue;
      const assignments = indexes.connectionProjects.get(connectionId);
      if (assignments === undefined || assignments.size === 0) {
        missingConnectionIds.push(connectionId);
        continue;
      }
      assessEntityAssignment(
        row,
        assignments,
        connectionProjectMismatchIds,
        ambiguousConnectionIds,
      );
    }
  }

  const result: PrimaryRawProjectionCoverage = {
    evaluated: evidence.coverage.status !== 'missing',
    complete: false,
    requiresRawEvidence: false,
    missingProjectIds,
    missingTaskIds,
    missingConnectionIds,
    taskProjectMismatchIds,
    connectionProjectMismatchIds,
    ambiguousTaskIds,
    ambiguousConnectionIds,
    duplicateProjectIds,
    duplicateTaskIds,
    duplicateConnectionIds,
  };
  const reasons = projectionCoverageReasons(result);
  return {
    ...result,
    complete: reasons.length === 0,
    requiresRawEvidence: reasons.length > 0,
  };
}

/**
 * Adds projection-only reasons to the existing primary assessment without changing the
 * assessment's semantics or inventing a second error type. The raw export remains the recovery
 * path for every projection gap.
 */
export function applyProjectionCoverageToAssessment(
  assessment: PrimaryRawEvidenceAssessment,
  coverage: PrimaryRawProjectionCoverage,
): PrimaryRawEvidenceAssessment {
  if (!coverage.requiresRawEvidence) return assessment;
  const reasons = projectionCoverageReasons(coverage);
  return {
    ...assessment,
    requiresRawEvidence: true,
    reasons: [...new Set([...assessment.reasons, ...reasons])],
  };
}

export function projectionCoverageReasons(
  coverage: Pick<PrimaryRawProjectionCoverage,
    | 'missingProjectIds'
    | 'missingTaskIds'
    | 'missingConnectionIds'
    | 'taskProjectMismatchIds'
    | 'connectionProjectMismatchIds'
    | 'ambiguousTaskIds'
    | 'ambiguousConnectionIds'
    | 'duplicateProjectIds'
    | 'duplicateTaskIds'
    | 'duplicateConnectionIds'>,
): string[] {
  const reasons: string[] = [];
  const add = (label: string, count: number): void => {
    if (count > 0) reasons.push(`${label}:${count}`);
  };
  add('projection-missing-projects', coverage.missingProjectIds.length);
  add('projection-missing-tasks', coverage.missingTaskIds.length);
  add('projection-missing-connections', coverage.missingConnectionIds.length);
  add('projection-task-project-mismatch', coverage.taskProjectMismatchIds.length);
  add('projection-connection-project-mismatch', coverage.connectionProjectMismatchIds.length);
  add('projection-ambiguous-task-project', coverage.ambiguousTaskIds.length);
  add('projection-ambiguous-connection-project', coverage.ambiguousConnectionIds.length);
  add('projection-duplicate-project-ids', coverage.duplicateProjectIds.length);
  add('projection-duplicate-task-ids', coverage.duplicateTaskIds.length);
  add('projection-duplicate-connection-ids', coverage.duplicateConnectionIds.length);
  return reasons;
}

function buildProjectionIndexes(projects: readonly Project[]): ProjectionIndexes {
  const projectIds = new Set<string>();
  const taskProjects = new Map<string, Set<string>>();
  const connectionProjects = new Map<string, Set<string>>();
  const projectIdCounts = new Map<string, number>();
  const taskIdCounts = new Map<string, number>();
  const connectionIdCounts = new Map<string, number>();
  for (const project of projects) {
    if (typeof project.id === 'string') {
      projectIds.add(project.id);
      incrementCount(projectIdCounts, project.id);
    }
    for (const task of Array.isArray(project.tasks) ? project.tasks : []) {
      if (typeof task.id === 'string') incrementCount(taskIdCounts, task.id);
      addAssignment(taskProjects, task.id, project.id);
    }
    for (const connection of Array.isArray(project.connections) ? project.connections : []) {
      if (typeof connection.id === 'string') incrementCount(connectionIdCounts, connection.id);
      addAssignment(connectionProjects, connection.id, project.id);
    }
  }
  return {
    projectIds,
    taskProjects,
    connectionProjects,
    duplicateProjectIds: duplicatedIds(projectIdCounts),
    duplicateTaskIds: duplicatedIds(taskIdCounts),
    duplicateConnectionIds: duplicatedIds(connectionIdCounts),
  };
}

function incrementCount(counts: Map<string, number>, id: string): void {
  counts.set(id, (counts.get(id) ?? 0) + 1);
}

function duplicatedIds(counts: Map<string, number>): string[] {
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id);
}

function addAssignment(
  index: Map<string, Set<string>>,
  entityId: unknown,
  projectId: unknown,
): void {
  if (typeof entityId !== 'string' || typeof projectId !== 'string') return;
  const assignments = index.get(entityId) ?? new Set<string>();
  assignments.add(projectId);
  index.set(entityId, assignments);
}

function assessEntityAssignment(
  row: PrimaryRawEvidenceRow,
  assignments: Set<string>,
  mismatchIds: string[],
  ambiguousIds: string[],
): void {
  const projectId = confirmableProjectId(row);
  if (projectId !== null) {
    if (assignments.size !== 1 || !assignments.has(projectId)) {
      mismatchIds.push(entityId(row)!);
    }
    return;
  }
  if (assignments.size > 1) ambiguousIds.push(entityId(row)!);
}

function confirmableProjectId(row: PrimaryRawEvidenceRow): string | null {
  if (!isRecord(row.value)) return null;
  const projectId = row.value['projectId'];
  return typeof projectId === 'string' && projectId.length > 0 ? projectId : null;
}

function entityId(row: PrimaryRawEvidenceRow): string | null {
  if (!isRecord(row.value)) return null;
  const id = row.value['id'];
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function rowsForStore(
  evidence: PrimaryRawEvidence,
  storeName: string,
): PrimaryRawEvidenceRow[] {
  return evidence.stores.find(store => store.name === storeName)?.rows ?? [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
