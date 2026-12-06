import type { Task } from '../models';
import { FLOATING_TREE_CONFIG } from '../config/layout.config';

/** Read-only view model. Never persist these structural fields over canonical entities. */
export function projectVisibleTaskHierarchy(tasks: readonly Task[]): Task[] {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const visible = tasks.filter(task => !task.deletedAt && task.status !== 'archived');
  const visibleIds = new Set(visible.map(task => task.id));
  const projected = new Map<string, Task>();
  const affected = new Set<string>();
  for (const task of visible) {
    const projection = resolveVisibleAncestry(task, byId, visibleIds);
    if (projection !== task || needsVisibleLabel(projection)) affected.add(task.id);
    projected.set(task.id, projection);
  }
  if (!affected.size) return visible;
  assignProjectedLabels(projected, affected);
  return visible.map(task => projected.get(task.id)!);
}

function resolveVisibleAncestry(task: Task, byId: ReadonlyMap<string, Task>, visibleIds: ReadonlySet<string>): Task {
  // Traverse all ancestors for stage compression, but bridge only consecutive hidden parents.
  // Both passes are bounded; canonical entities remain the recovery/export authority.
  let parentId = task.parentId;
  let hiddenCount = 0;
  let current = parentId;
  const seen = new Set([task.id]);
  for (let depth = 0; current; depth++) {
    if (seen.has(current) || depth >= FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH) { parentId = null; break; }
    seen.add(current);
    const ancestor = byId.get(current);
    if (!ancestor) { if (current === parentId) parentId = null; break; }
    if (!visibleIds.has(current)) {
      hiddenCount++;
      if (current === parentId) parentId = ancestor.parentId;
    }
    current = ancestor.parentId;
  }
  if (parentId && !visibleIds.has(parentId)) parentId = null;
  // A bridged ancestor can be a visible floating task (stage null). An assigned task must not
  // hang below an unassigned parent; keep it as a floating-root candidate instead.
  if (hiddenCount && parentId) {
    const visibleParent = byId.get(parentId);
    if (visibleParent && visibleParent.stage === null && task.stage !== null) parentId = null;
  }
  if (!hiddenCount && parentId === task.parentId) return task;
  const stage = task.stage === null ? null : Math.max(1, task.stage - hiddenCount);
  return { ...task, parentId, stage };
}

function needsVisibleLabel(task: Task): boolean {
  return task.stage !== null && (!task.displayId?.trim() || task.displayId === '?' || task.displayId.startsWith('?,'));
}

function assignProjectedLabels(projected: Map<string, Task>, affected: Set<string>): void {
  const children = new Map<string, Task[]>();
  const roots: Task[] = [];
  for (const task of projected.values()) {
    if (task.parentId) {
      const list = children.get(task.parentId) ?? []; list.push(task); children.set(task.parentId, list);
    } else roots.push(task);
  }
  const compare = (a: Task, b: Task) => (a.stage ?? Infinity) - (b.stage ?? Infinity)
    || (Number.isFinite(a.rank) ? a.rank : 0) - (Number.isFinite(b.rank) ? b.rank : 0)
    || a.id.localeCompare(b.id);
  roots.sort(compare);
  const usedRootLabels = new Set(roots.filter(task => !affected.has(task.id)).map(task => task.displayId));
  let nextRoot = 1;
  for (const root of roots) {
    if (!affected.has(root.id)) continue;
    while (usedRootLabels.has(String(nextRoot))) nextRoot++;
    const displayId = root.stage === null ? '?' : String(nextRoot++);
    projected.set(root.id, { ...root, displayId }); usedRootLabels.add(displayId);
  }
  const queue = roots.map(task => ({ id: task.id, depth: 0 }));
  const visited = new Set<string>();
  for (let i = 0; i < queue.length; i++) {
    const { id, depth } = queue[i];
    if (visited.has(id) || depth >= FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH) continue;
    visited.add(id);
    const parent = projected.get(id)!;
    const siblings = (children.get(id) ?? []).sort(compare);
    if (affected.has(id)) for (const child of siblings) affected.add(child.id);
    const used = new Set(siblings.filter(task => !affected.has(task.id)).map(task => task.displayId));
    let suffix = 0;
    for (const child of siblings) {
      if (affected.has(child.id)) {
        let displayId: string;
        do { displayId = `${parent.displayId},${taskSiblingLabel(suffix++)}`; } while (used.has(displayId));
        projected.set(child.id, { ...projected.get(child.id)!, displayId: child.stage === null ? '?' : displayId });
        used.add(displayId);
      }
      queue.push({ id: child.id, depth: depth + 1 });
    }
  }
}


export function taskSiblingLabel(index: number): string {
  let n = (Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0) + 1;
  let label = '';
  while (n > 0) { n--; label = String.fromCharCode(97 + n % 26) + label; n = Math.floor(n / 26); }
  return label;
}

/** IDs, not display labels, define ancestry; includes a hidden root for scoped recovery. */
export function collectTaskSubtreeIds(tasks: readonly Task[], rootId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const task of tasks) {
    if (!task.parentId) continue;
    const list = children.get(task.parentId) ?? []; list.push(task.id); children.set(task.parentId, list);
  }
  const result = new Set([rootId]);
  const queue = [{ id: rootId, depth: 0 }];
  for (let i = 0; i < queue.length; i++) {
    const { id, depth } = queue[i];
    if (depth >= FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH) continue;
    for (const child of children.get(id) ?? []) {
      if (result.has(child)) continue;
      result.add(child); queue.push({ id: child, depth: depth + 1 });
    }
  }
  return result;
}

export function isTaskWithinRoot(task: Task, rootId: string, getTask: (id: string) => Task | null | undefined): boolean {
  let current: Task | null | undefined = task;
  const seen = new Set<string>();
  for (let depth = 0; current && depth <= FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH; depth++) {
    if (current.id === rootId) return true;
    if (seen.has(current.id) || !current.parentId) return false;
    seen.add(current.id); current = getTask(current.parentId);
  }
  return false;
}
