import { Injectable, inject } from '@angular/core';
import { TaskSyncOperationsService } from '../core-bridge';
import {
  parseTaskStructureRecoveryManifest,
  type TaskStructureRecoveryManifest,
} from './task-structure-operation-manifest.adapter';

/** Loads the owner-bound manifest when the local device has no queue receipt. */
@Injectable({ providedIn: 'root' })
export class TaskStructureManifestRecoveryService {
  private readonly taskSyncOps = inject(TaskSyncOperationsService);

  async loadRestorePlan(
    projectId: string,
    deletedTaskId: string,
    signal?: AbortSignal,
  ): Promise<TaskStructureRecoveryManifest | null> {
    const result = await this.taskSyncOps.getTaskStructureOperationForTask(
      projectId,
      deletedTaskId,
      signal,
    );
    if (result.status === 'rejected' && result.reason === 'manifest_not_found') return null;
    return parseTaskStructureRecoveryManifest(result, projectId, deletedTaskId);
  }
}
