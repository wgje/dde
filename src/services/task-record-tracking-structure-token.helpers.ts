import type { Project, Task } from '../models';

/** Local structural identity only. Never a remote revision, UI epoch, or updatedAt proof. */
export const TASK_STRUCTURE_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isTaskStructureToken(value: unknown): value is string {
  return typeof value === 'string' && TASK_STRUCTURE_TOKEN_PATTERN.test(value);
}

export function createTaskStructureToken(): string {
  return crypto.randomUUID();
}

function sameStructuralValue(left: unknown, right: unknown): boolean {
  return stableStructuralValue(left) === stableStructuralValue(right);
}

function stableStructuralValue(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStructuralValue).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort()
    .map(key => JSON.stringify(key) + ':' + stableStructuralValue(record[key]))
    .join(',') + '}';
}

/** Fields whose mutation invalidates a keep-children inverse. Content is deliberately excluded. */
export function hasTaskStructuralMutation(before: Task, after: Task): boolean {
  return !sameStructuralValue(before.parentId, after.parentId)
    || !sameStructuralValue(before.stage, after.stage)
    || !sameStructuralValue(before.order, after.order)
    || !sameStructuralValue(before.rank, after.rank)
    || !sameStructuralValue(before.x, after.x)
    || !sameStructuralValue(before.y, after.y)
    || !sameStructuralValue(before.displayId, after.displayId)
    || !sameStructuralValue(before.shortId, after.shortId)
    || !sameStructuralValue(before.deletedAt, after.deletedAt)
    || !sameStructuralValue(before.parkingMeta ?? null, after.parkingMeta ?? null);
}

/**
 * Stamps authoritative structural tokens after a durable mutator.
 * - content-only edits keep the before token verbatim
 * - structural edits get a fresh token; mutator-supplied tokens are never trusted
 * - new tasks get a fresh token
 */
export function applyTaskStructureTokens(beforeTasks: readonly Task[], afterTasks: readonly Task[]): Task[] {
  const beforeById = new Map(beforeTasks.map(task => [task.id, task] as const));
  return afterTasks.map(task => {
    const before = beforeById.get(task.id);
    if (!before) return { ...task, structureToken: createTaskStructureToken() };
    if (!hasTaskStructuralMutation(before, task)) {
      return before.structureToken === task.structureToken
        ? task
        : { ...task, structureToken: before.structureToken };
    }
    return { ...task, structureToken: createTaskStructureToken() };
  });
}

export function applyTaskStructureTokensToProject(before: Project, after: Project): Project {
  const tasks = applyTaskStructureTokens(before.tasks, after.tasks);
  if (tasks.length === after.tasks.length
    && tasks.every((task, index) => task === after.tasks[index])) {
    return after;
  }
  return { ...after, tasks };
}

export function hasMissingTaskStructureToken(tasks: readonly Task[]): boolean {
  return tasks.some(task => !isTaskStructureToken(task.structureToken));
}