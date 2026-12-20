import type { Connection, Project, Task } from '../models';

export interface TaskConnectionQueryResult {
  outgoing: { connectionId: string; targetId: string; targetTask: Task | undefined; description?: string; relationKind?: Connection['relationKind'] }[];
  incoming: { connectionId: string; sourceId: string; sourceTask: Task | undefined; description?: string; relationKind?: Connection['relationKind'] }[];
}

export function getTaskConnections(project: Project | null, taskId: string): TaskConnectionQueryResult {
  if (!project) {
    return { outgoing: [], incoming: [] };
  }

  const taskMap = new Map(project.tasks.map(task => [task.id, task] as const));

  return {
    outgoing: project.connections
      .filter(connection => connection.source === taskId)
      .map(connection => ({
        connectionId: connection.id,
        targetId: connection.target,
        targetTask: taskMap.get(connection.target),
        description: connection.description,
        ...(connection.relationKind === undefined ? {} : { relationKind: connection.relationKind }),
      })),
    incoming: project.connections
      .filter(connection => connection.target === taskId)
      .map(connection => ({
        connectionId: connection.id,
        sourceId: connection.source,
        sourceTask: taskMap.get(connection.source),
        description: connection.description,
        ...(connection.relationKind === undefined ? {} : { relationKind: connection.relationKind }),
      })),
  };
}
