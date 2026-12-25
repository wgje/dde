import { Injectable, inject } from '@angular/core';
import { AuthService } from '../../../../services/auth.service';
import { SyncRpcClientService } from '../../../../services/sync-rpc-client.service';
import { createOfflineCommandStore } from '../../../../services/sync/offline-command-store';
import { readOfflineSyncDeviceIdentity } from '../../../../services/sync/offline-sync-device-identity';
import { reconcileCapturedLegacyUpsert } from './offline-sync-command-replay-adapter';
import type { RetryQueueItem, RetryQueueUnknownOutcomeReconcileResult } from './retry-queue.types';

@Injectable({ providedIn: 'root' })
export class LegacyRetryQueueReceiptService {
  private readonly auth = inject(AuthService);
  private readonly syncRpc = inject(SyncRpcClientService);
  private readonly store = createOfflineCommandStore();

  async reconcile(item: RetryQueueItem): Promise<RetryQueueUnknownOutcomeReconcileResult> {
    const ownerUserId = this.auth.currentUserId();
    const fence = this.auth.captureAuthIdentityFence();
    if (!ownerUserId || !fence) return 'unknown';

    try {
      const identity = readOfflineSyncDeviceIdentity(localStorage);
      if (!identity) return 'unknown';
      return await reconcileCapturedLegacyUpsert({
        item,
        ownerUserId,
        identity,
        store: this.store,
        isCurrent: () => {
          const currentIdentity = readOfflineSyncDeviceIdentity(localStorage);
          return this.auth.currentUserId() === ownerUserId
            && this.auth.captureAuthIdentityFence() === fence
            && currentIdentity?.installationId === identity.installationId
            && currentIdentity?.deviceId === identity.deviceId;
        },
        readReceipt: operationId => this.syncRpc.getOfflineCommandStatus({ operationId }),
      });
    } catch {
      return 'unknown';
    }
  }
}
