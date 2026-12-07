import type { Project, Task } from '../models';
import type {
  TaskStructurePlanMember,
  TaskStructurePlanValues,
  TaskStructureRestoreConnection,
  TaskStructureRestorePlan,
} from './task-structure-keep-children-plan';

export function boundaryTask(fields: Partial<Task> & Pick<Task, 'id'>): Task {
  return {
    title: fields.id,
    content: '',
    stage: 1,
    parentId: null,
    order: 0,
    rank: 10000,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: '2026-12-07T00:00:00.000Z',
    displayId: '1',
    ...fields,
  };
}

export function boundaryProject(tasks: Task[], connections: Project['connections'] = []): Project {
  return {
    id: crypto.randomUUID(),
    name: 'hierarchy boundary',
    description: '',
    createdDate: '2026-12-07T00:00:00.000Z',
    tasks,
    connections,
    version: 1,
  };
}

export function boundaryPlanValues(task: Task): TaskStructurePlanValues {
  return {
    parentId: task.parentId ?? null,
    stage: task.stage ?? null,
    order: task.order,
    rank: task.rank,
    x: task.x,
    y: task.y,
    shortId: task.shortId ?? null,
    deletedAt: task.deletedAt ?? null,
    parkingMeta: (task.parkingMeta ?? null) as unknown as TaskStructurePlanValues['parkingMeta'],
  };
}

export function boundaryPlanMember(
  task: Task,
  post: Partial<TaskStructurePlanValues> = {},
): TaskStructurePlanMember {
  return {
    taskId: task.id,
    pre: boundaryPlanValues(task),
    post: { ...boundaryPlanValues(task), deletedAt: null, ...post },
  };
}

export function boundaryRestorePlan(
  project: Project,
  deletedTaskId: string,
  members: TaskStructurePlanMember[],
  connectionIds: string[] = [],
  connections?: TaskStructureRestoreConnection[],
): TaskStructureRestorePlan {
  return {
    version: 1,
    kind: 'keep-children-restore',
    projectId: project.id,
    deletedTaskId,
    operationId: crypto.randomUUID(),
    members,
    connectionIds,
    ...(connections ? { connections } : {}),
  };
}