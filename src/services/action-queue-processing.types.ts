import type { ActionQueueProcessorResult } from './action-queue-processor-result.helpers';
import type { QueuedAction } from './action-queue.types';

export type ActionQueueBlockReason =
  | 'already-processing'
  | 'recovery-barrier'
  | 'offline'
  | 'queue-frozen'
  | 'write-guard-blocked'
  | 'defer-queue-processing'
  | 'lease-retry-later'
  | 'lease-unavailable'
  | 'lease-lost'
  | 'held'
  | 'blocked-by-auth'
  | 'blocked-by-protocol'
  | 'backoff'
  | 'retry-scheduled'
  | 'dependent-create'
  | 'processor-unavailable'
  | 'missing-processor'
  | 'persistence-failed'
  | 'missing'
  | 'stale'
  | 'local-handoff-waiting'
  | 'transition-failed'
  | 'settle-failed'
  | 'pass-budget';

export const ACTION_QUEUE_PROCESSING_BUDGET = {
  MAX_ITEMS_PER_PASS: 8,
  MAX_DURATION_MS: 15_000,
} as const;

export type ActionQueuePassStopReason = 'item-budget' | 'time-budget';

export interface ActionQueueBlockedAction {
  actionId: string;
  reason: ActionQueueBlockReason;
  detail?: string;
  entityType?: string;
  actionType?: string;
  syncState?: string;
}

export interface ActionQueueBlockedSummary {
  total: number;
  byReason: Partial<Record<ActionQueueBlockReason, number>>;
  actions: ActionQueueBlockedAction[];
}

export type ActionQueueProcessResult = {
  processed: number;
  failed: number;
  movedToDeadLetter: number;
  /** Present only when the pass returned before examining the queue. */
  earlyReturnReason?: ActionQueueBlockReason;
  /** Pending actions left by skips, deferrals, or unconfirmed settlement. */
  blocked?: ActionQueueBlockedSummary;
  /** pendingActions length after this pass. */
  remaining?: number;
  /** Remote writes confirmed during this pass; independent of local settlement. */
  remoteSuccessCount?: number;
  /** Unique action ids behind remoteSuccessCount. */
  remoteSuccessActionIds?: string[];
  /** Remote writes confirmed and not left blocked by local settlement. */
  settledRemoteSuccessCount?: number;
  /** Unique action ids behind settledRemoteSuccessCount. */
  settledRemoteSuccessActionIds?: string[];
  /** Actions acknowledged locally without a remote write. */
  resolvedNoOpCount?: number;
  /** Unique action ids behind resolvedNoOpCount. */
  resolvedNoOpActionIds?: string[];
  /** Set when the pass stopped before starting another action to honor its finite budget. */
  passStopReason?: ActionQueuePassStopReason;
  /** True when a continuation was requested after releasing this pass. */
  continuationScheduled?: boolean;
};

export type QueueProcessorContext = {
  leaseSignal?: AbortSignal;
  isCurrent?: () => boolean;
};

export type QueueProcessor = (
  action: QueuedAction,
  context?: QueueProcessorContext,
) => Promise<ActionQueueProcessorResult>;

export type QueueProcessContext = {
  processGeneration: number;
  processOwnerUserId: string;
  isOwnerViewCurrent: () => boolean;
  processLifecycleToken: number;
  /** An explicit user sync may bypass an in-memory retry deadline, but never replay safety checks. */
  manualTrigger: boolean;
  leaseSignal?: AbortSignal;
  queue: QueuedAction[];
  actionsToProcess: QueuedAction[];
  failedCreateEntities: Set<string>;
  deferredSupersessionTaskIds: Set<string>;
  passStartedAt: number;
  attemptedActionCount: number;
  examinedActionIds: Set<string>;
};
