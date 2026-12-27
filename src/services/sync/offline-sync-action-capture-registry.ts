import type { QueuedAction } from '../action-queue.types';

export type FocusOfflineReplayState = 'waiting' | 'acknowledged' | 'review';

export interface OfflineSyncActionCaptureHooks {
  readonly enabled: boolean;
  readonly captureQueuedAction: (ownerUserId: string, action: QueuedAction) => Promise<void>;
  readonly focusReplayState?: (ownerUserId: string, action: QueuedAction) => Promise<FocusOfflineReplayState>;
}

let hooks: OfflineSyncActionCaptureHooks | null = null;

export function configureOfflineSyncActionCaptureHooks(next: OfflineSyncActionCaptureHooks | null): void {
  hooks = next;
}

export function getOfflineSyncActionCaptureHooks(): OfflineSyncActionCaptureHooks | null {
  return hooks;
}