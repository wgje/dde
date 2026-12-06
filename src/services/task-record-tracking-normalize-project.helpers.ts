import type { Project } from '../models';
import type { CategoryLogger } from './logger.service';

/** Structural normalization must never invent relation deletion from parentId overlap. */
export function normalizeTaskRecordProjectConnections(
  project: Project,
  _logger: Pick<CategoryLogger, 'warn'>,
): Project {
  return project;
}
