import type { Project } from '../models';

/** Persistence preserves entities; active-endpoint filtering belongs to rendered views. */
export function normalizeOfflineSnapshotProject(project: Project): Project {
  return {
    ...project,
    tasks: project.tasks ?? [],
    connections: project.connections ?? [],
  };
}
