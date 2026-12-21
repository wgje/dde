/**
 * In-memory automatic-schedule suppression for detached RetryDeferredError rows.
 *
 * This controller only suppresses automatic polling; it grants no replay permission
 * and never mutates queue items, durable storage, or unknown-outcome fences.
 */
import { SYNC_CONFIG } from '../../../../config';
import { isSyncReplayReconciliationError } from '../../../../utils/sync-replay-reconciliation-error';
import { buildMutationFingerprint } from './retry-queue-fingerprint';
import type { RetryQueueItem, RetryQueueSliceRuntime } from './retry-queue.types';

export type RetryQueueDetachedDeferResult = 'defer-entity' | 'defer-project';
export type RetryQueueOwnerSession = { ownerUserId: string; epoch: number };

export const RETRY_QUEUE_OPERATION_IN_PROGRESS_RETRY_DELAY_MS = 1_000;
export const RETRY_QUEUE_GENERIC_DEFERRED_RETRY_DELAY_MS = SYNC_CONFIG.POLLING_ACTIVE_INTERVAL;
export const RETRY_QUEUE_RECONCILIATION_RETRY_DELAY_MS = SYNC_CONFIG.POLLING_INTERVAL;
export const RETRY_QUEUE_MAX_DEFERRED_RETRY_DELAY_MS = Math.max(
  RETRY_QUEUE_OPERATION_IN_PROGRESS_RETRY_DELAY_MS,
  RETRY_QUEUE_GENERIC_DEFERRED_RETRY_DELAY_MS,
  RETRY_QUEUE_RECONCILIATION_RETRY_DELAY_MS,
);
export const RETRY_QUEUE_MAX_DEFERRED_RETRY_ENTRIES = 256;

export interface RetryQueueDeferredRetryScheduleOptions {
  now?: () => number;
  maxEntries?: number;
}

interface DeferredRetryEntry {
  ownerUserId: string;
  ownerSessionEpoch: number;
  queueGeneration: number;
  queueItemId: string;
  operationId: string;
  mutationFingerprint: string;
  scheduledAt: number;
  deadlineAt: number;
  delayMs: number;
}

export class RetryQueueDeferredRetryScheduleController {
  private readonly entries = new Map<string, DeferredRetryEntry>();
  private readonly manualBypassByRuntime = new WeakMap<RetryQueueSliceRuntime, Set<string>>();
  private readonly now: () => number;
  private readonly maxEntries: number;

  constructor(options: RetryQueueDeferredRetryScheduleOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxEntries = Number.isInteger(options.maxEntries) && (options.maxEntries as number) > 0
      ? options.maxEntries as number
      : RETRY_QUEUE_MAX_DEFERRED_RETRY_ENTRIES;
  }

  get size(): number {
    return this.entries.size;
  }

  defer(
    runtime: RetryQueueSliceRuntime,
    session: RetryQueueOwnerSession,
    item: RetryQueueItem,
    error: unknown,
  ): RetryQueueDetachedDeferResult {
    const projectScopeId = resolveProjectScopeId(item);
    const result = projectScopeId ? 'defer-project' : 'defer-entity';
    const now = this.now();
    this.prune(now, runtime, session);
    if (item.lastFailure?.remoteOutcome === 'unknown') {
      this.entries.delete(item.id);
      return result;
    }
    const mutationFingerprint = buildMutationFingerprint(item);
    if (!mutationFingerprint || typeof item.operationId !== 'string' || item.operationId.length === 0) {
      this.entries.delete(item.id);
      return result;
    }
    const delayMs = resolveDeferredRetryDelayMs(error);
    const scheduledAt = now;
    const deadlineAt = scheduledAt + delayMs;
    if (!Number.isFinite(scheduledAt) || !Number.isFinite(deadlineAt)) {
      this.entries.delete(item.id);
      return result;
    }
    this.entries.delete(item.id);
    this.makeRoom();
    this.entries.set(item.id, {
      ownerUserId: session.ownerUserId,
      ownerSessionEpoch: session.epoch,
      queueGeneration: runtime.generation,
      queueItemId: item.id,
      operationId: item.operationId,
      mutationFingerprint,
      scheduledAt,
      deadlineAt,
      delayMs,
    });
    return result;
  }

  shouldSkip(
    runtime: RetryQueueSliceRuntime,
    session: RetryQueueOwnerSession,
    item: RetryQueueItem,
  ): boolean {
    if (runtime.leaseHandle?.signal?.aborted === true) {
      this.clear();
      return false;
    }
    const now = this.now();
    this.prune(now, runtime, session);
    if (item.lastFailure?.remoteOutcome === 'unknown') {
      this.entries.delete(item.id);
      return false;
    }
    const mutationFingerprint = buildMutationFingerprint(item);
    if (!mutationFingerprint) {
      this.entries.delete(item.id);
      return false;
    }
    const existing = this.entries.get(item.id);
    if (existing && !matchesItemIdentity(existing, item.operationId, mutationFingerprint)) {
      this.entries.delete(item.id);
    }
    const active = this.entries.get(item.id);
    if (runtime.options._manualTrigger === true) {
      return this.consumeOneManualCheck(runtime, item.id, item.operationId, mutationFingerprint, active);
    }
    return Boolean(active && isActiveEntry(active, now));
  }

  markQueueSliceSuppressed(runtime: RetryQueueSliceRuntime, deferredProjectIds: Set<string>, projectScopeId: string | null): void {
    runtime.stoppedByBudget = true;
    if (projectScopeId) deferredProjectIds.add(projectScopeId);
  }

  clear(): void {
    this.entries.clear();
  }

  private consumeOneManualCheck(
    runtime: RetryQueueSliceRuntime,
    queueItemId: string,
    operationId: string,
    mutationFingerprint: string,
    active: DeferredRetryEntry | undefined,
  ): boolean {
    let seen = this.manualBypassByRuntime.get(runtime);
    if (!seen) {
      seen = new Set<string>();
      this.manualBypassByRuntime.set(runtime, seen);
    }
    const key = JSON.stringify([queueItemId, operationId, mutationFingerprint]);
    if (seen.has(key)) return true;
    seen.add(key);
    if (active) this.entries.delete(queueItemId);
    return false;
  }

  private prune(now: number, runtime: RetryQueueSliceRuntime, session: RetryQueueOwnerSession): void {
    for (const [key, entry] of this.entries) {
      const scopeMatches = entry.ownerUserId === session.ownerUserId
        && entry.ownerSessionEpoch === session.epoch
        && entry.queueGeneration === runtime.generation;
      if (!scopeMatches || !isActiveEntry(entry, now)) this.entries.delete(key);
    }
  }

  private makeRoom(): void {
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) return;
      this.entries.delete(oldestKey);
    }
  }
}

function resolveProjectScopeId(item: RetryQueueItem): string | null {
  const scopeId = item.projectId ?? (item.type === 'project' ? item.data.id : null);
  return typeof scopeId === 'string' && scopeId.length > 0 ? scopeId : null;
}

function resolveDeferredRetryDelayMs(error: unknown): number {
  const details = readErrorDetails(error);
  const reconciliationPending = isSyncReplayReconciliationError(error)
    || details?.['reason'] === 'sync-replay-reconciliation-pending'
    || details?.['reason'] === 'task-proof-inconclusive';
  if (!reconciliationPending) return RETRY_QUEUE_GENERIC_DEFERRED_RETRY_DELAY_MS;
  return details?.['rpcReason'] === 'operation_in_progress'
    ? RETRY_QUEUE_OPERATION_IN_PROGRESS_RETRY_DELAY_MS
    : RETRY_QUEUE_RECONCILIATION_RETRY_DELAY_MS;
}

function readErrorDetails(error: unknown): Record<string, unknown> | null {
  const details = (error as { details?: unknown } | null)?.details;
  return details && typeof details === 'object' && !Array.isArray(details)
    ? details as Record<string, unknown>
    : null;
}

function matchesItemIdentity(
  entry: DeferredRetryEntry,
  operationId: string,
  mutationFingerprint: string,
): boolean {
  return entry.operationId === operationId
    && entry.mutationFingerprint === mutationFingerprint;
}

function isActiveEntry(entry: DeferredRetryEntry, now: number): boolean {
  const boundedDelay = entry.delayMs > 0
    && entry.delayMs <= RETRY_QUEUE_MAX_DEFERRED_RETRY_DELAY_MS
    && entry.deadlineAt - entry.scheduledAt === entry.delayMs;
  return boundedDelay
    && Number.isFinite(now)
    && Number.isFinite(entry.scheduledAt)
    && Number.isFinite(entry.deadlineAt)
    && now >= entry.scheduledAt
    && now < entry.deadlineAt;
}
