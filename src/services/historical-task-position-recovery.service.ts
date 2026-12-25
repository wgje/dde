import { Injectable, inject } from '@angular/core';
import { ProjectDataService, RetryQueueService } from '../core-bridge';
import {
  LocalMutationStartupRecoveryService,
  type HistoricalPositionRecoveryChoice,
  type HistoricalPositionRecoveryResult,
} from './local-mutation-startup-recovery.service';

/** Explicit, owner-scoped position recovery using the normal snapshot and retry stores. */
@Injectable({ providedIn: 'root' })
export class HistoricalTaskPositionRecoveryService {
  private readonly recovery = inject(LocalMutationStartupRecoveryService);
  private readonly projectData = inject(ProjectDataService);
  private readonly retryQueue = inject(RetryQueueService);

  list(ownerUserId: string): Promise<HistoricalPositionRecoveryChoice[]> {
    return this.recovery.listHistoricalPositionRecoveryChoices(ownerUserId);
  }

  recover(ownerUserId: string, intentIdentity: string, isCurrent: () => boolean): Promise<HistoricalPositionRecoveryResult> {
    return this.recovery.recoverHistoricalTaskPosition({
      ownerUserId, intentIdentity, isCurrent,
      verifyRetryScopeClear: (projectId, taskId, isWriterCurrent) =>
        this.retryQueue.verifyHistoricalPositionRecoveryScope(ownerUserId, projectId, taskId, isWriterCurrent),
      snapshots: {
        reserve: (...args) => this.projectData.reserveLocalMutationSnapshot(...args),
        commit: (...args) => this.projectData.commitLocalMutationSnapshot(...args),
      },
    });
  }
}
