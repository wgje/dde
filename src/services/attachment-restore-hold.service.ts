import { Injectable, inject } from '@angular/core';
import type { Attachment } from '../models';
import { SyncRpcClientService } from './sync-rpc-client.service';
import { AuthService } from './auth.service';

/** Frozen server task shape. Object paths are always derived server-side. */
export interface AttachmentRestoreHoldTask {
  id: string;
  projectId: string;
  attachments: readonly Attachment[];
}

export interface AttachmentRestoreHoldObject {
  objectPath: string;
  projectId: string;
  taskId: string;
  objectPresent: boolean;
}

export type AttachmentRestoreHoldResult =
  | { kind: 'held'; runId: string; payloadDigest: string; objectCount: number; missingCount: number; objects: readonly AttachmentRestoreHoldObject[] }
  | { kind: 'not-required' }
  | { kind: 'unknown'; reason: string };

/**
 * Result of one planned multi-batch hold run. Unlike repeated [acquire] calls,
 * the caller gets the whole-run totals and run evidence without a readback after
 * every batch. Partial evidence is returned on failure so a server-side hold
 * created before an error remains discoverable.
 */
export type AttachmentRestoreHoldRunResult =
  | { kind: 'held'; runId: string; payloadDigest: string; objectCount: number; missingCount: number;
      objects: readonly AttachmentRestoreHoldObject[]; batchCount: number; readPageCount: number }
  | { kind: 'not-required' }
  | { kind: 'unknown'; reason: string; runId: string; completedBatches: number;
      totalBatches: number; failedBatchIndex: number | null };

type HeldAttachmentRestoreHoldResult = Extract<AttachmentRestoreHoldResult, { kind: 'held' }>;

export interface AttachmentRestoreHoldRequest {
  ownerUserId: string;
  runId: string;
  authFence: string;
  tasks: readonly AttachmentRestoreHoldTask[];
}

/** Per-request bound for one batched run; it never starts a later batch after a timeout. */
export interface AttachmentRestoreHoldRunOptions {
  requestTimeoutMs?: number;
}

const DEFAULT_ATTACHMENT_RESTORE_HOLD_REQUEST_TIMEOUT_MS = 15_000;

class AttachmentRestoreHoldRequestTimeoutError extends Error {}

export interface AttachmentRestoreHoldReadRequest {
  ownerUserId: string;
  runId: string;
  authFence: string;
  pageSize: number;
  cursor: string | null;
}

export type AttachmentRestoreHoldReleaseMode = 'published' | 'abandoned' | 'settled';

/**
 * Client-proven reason that no restored attachment bytes were published.
 * The server cannot verify local state, so the caller must supply one of these
 * receipts; an assumed or TTL-based abandonment is not representable.
 */
export type AttachmentRestoreHoldAbandonEvidenceKind = 'rollback-complete' | 'restore-never-started';

export interface AttachmentRestoreHoldAbandonEvidence {
  kind: AttachmentRestoreHoldAbandonEvidenceKind;
  ownerUserId: string;
  runId: string;
  payloadDigest: string;
}

export interface AttachmentRestoreHoldReleaseInput {
  ownerUserId: string;
  runId: string;
  authFence: string;
  expectedDigest: string;
}

export interface AttachmentRestoreHoldAbandonInput extends AttachmentRestoreHoldReleaseInput {
  evidence: AttachmentRestoreHoldAbandonEvidence;
}

/** Explicit release request; abandonment carries its local rollback receipt. */
export type AttachmentRestoreHoldReleaseRequest =
  | (AttachmentRestoreHoldReleaseInput & { mode: 'published' })
  | (AttachmentRestoreHoldReleaseInput & { mode: 'abandoned'; evidence: AttachmentRestoreHoldAbandonEvidence })
  | (AttachmentRestoreHoldReleaseInput & { mode: 'settled' });

export interface AttachmentRestoreHoldEvidenceRequest {
  ownerUserId: string;
  runId: string;
  authFence: string;
}

/** Why a release stayed holding. Counts are null when an older response omits them. */
export type AttachmentRestoreHoldNotReadyReason = 'unreferenced_hold_paths' | 'no_deleted_reference';

export type AttachmentRestoreHoldReleaseResult =
  | { kind: 'released'; runId: string; payloadDigest: string; objectCount: number; releasedAt: string; mode: AttachmentRestoreHoldReleaseMode }
  | { kind: 'already-released'; runId: string; payloadDigest: string; objectCount: number; releasedAt: string; mode: AttachmentRestoreHoldReleaseMode }
  | { kind: 'not-ready'; runId: string; reason: AttachmentRestoreHoldNotReadyReason;
      unreferencedCount: number; samplePaths: readonly string[];
      activeCount: number | null; deletedCount: number | null }
  | { kind: 'stale'; runId: string; reason: string; payloadDigest: string | null; expectedDigest: string }
  | { kind: 'missing'; runId: string }
  | { kind: 'unauthorized'; runId: string; reason: string }
  | { kind: 'unknown'; runId: string; reason: string; mayHaveCommitted: boolean };

/** Evidence read by run id; unlike acquire, released runs stay readable. */
export type AttachmentRestoreHoldEvidenceResult =
  | { kind: 'evidence'; runId: string; state: 'holding' | 'released'; payloadDigest: string;
      objectCount: number; missingCount: number; objects: readonly AttachmentRestoreHoldObject[];
      releasedAt: string | null; releasedReason: AttachmentRestoreHoldReleaseMode | null }
  | { kind: 'missing' }
  | { kind: 'unauthorized'; reason: string }
  | { kind: 'unknown'; reason: string };

export interface AttachmentRestoreHoldTransport {
  acquire(request: AttachmentRestoreHoldRequest): Promise<unknown>;
  read(request: AttachmentRestoreHoldReadRequest): Promise<unknown>;
  /** Wire shape only; local abandon evidence never leaves the client. */
  release(request: AttachmentRestoreHoldReleaseInput & { mode: AttachmentRestoreHoldReleaseMode }): Promise<unknown>;
}

@Injectable({ providedIn: 'root' })
export class AttachmentRestoreHoldService {
  private readonly auth = inject(AuthService);
  private readonly syncRpc = inject(SyncRpcClientService);
  private testTransport: AttachmentRestoreHoldTransport | null = null;
  private readonly transport: AttachmentRestoreHoldTransport = {
    acquire: async request => await this.syncRpc.acquireAttachmentRestoreHoldPinned({
      ownerUserId: request.ownerUserId,
      runId: request.runId,
      pageSize: 0,
      cursor: null,
      tasks: request.tasks,
      isCurrent: () => this.isCurrentIdentity(request),
    }),
    read: async request => await this.syncRpc.readAttachmentRestoreHoldPinned({
      ownerUserId: request.ownerUserId,
      runId: request.runId,
      pageSize: request.pageSize,
      cursor: request.cursor,
      tasks: [],
      isCurrent: () => this.isCurrentIdentity(request),
    }),
    release: async request => await this.syncRpc.releaseAttachmentRestoreHoldPinned({
      ownerUserId: request.ownerUserId,
      runId: request.runId,
      expectedDigest: request.expectedDigest,
      mode: request.mode,
      isCurrent: () => this.isCurrentIdentity(request),
    }),
  };
  /** Test-only override; production always uses the DB-named transport above. */
  setTransportForTesting(transport: AttachmentRestoreHoldTransport | null): void {
    this.testTransport = transport;
  }


  async acquire(
    input: AttachmentRestoreHoldRequest,
    previouslyHeldTasks: readonly AttachmentRestoreHoldTask[] = [],
  ): Promise<AttachmentRestoreHoldResult> {
    assertIdentity(input);
    this.assertAuth(input);
    const tasks = collectActiveAttachmentTasks(input.tasks);
    if (tasks.length === 0) return { kind: 'not-required' };
    const transport = this.testTransport ?? this.transport;
    let raw: unknown;
    try {
      raw = await transport.acquire({ ...input, tasks });
    } catch {
      return { kind: 'unknown', reason: 'transport-failed' };
    }
    // The server response is the cumulative run, not just this request batch.
    // Accept paths from earlier batches only when the caller explicitly supplied
    // their task identities; otherwise fail closed.
    const heldTasks = mergeHeldTasks(previouslyHeldTasks, tasks);
    const acquired = parseAcquire(raw, input, heldTasks);
    if (acquired.kind !== 'held') return acquired;
    return (await this.readAll(input, acquired, transport, heldTasks)).result;
  }

  /** Explicit publish release; the server still verifies active references. */
  async releasePublished(input: AttachmentRestoreHoldReleaseInput): Promise<AttachmentRestoreHoldReleaseResult> {
    return await this.release({ ...input, mode: 'published' });
  }

  /** Explicit abandon release; requires a caller-proven rollback/no-write receipt. */
  async releaseAbandoned(input: AttachmentRestoreHoldAbandonInput): Promise<AttachmentRestoreHoldReleaseResult> {
    return await this.release({ ...input, mode: 'abandoned' });
  }

  /**
   * Explicit tombstone-settled release for a successful restore that includes
   * trash data. The server still requires every held path to resolve to an exact
   * retained attachment row (including soft-deleted task/project/attachment) and
   * at least one deleted reference. It never deletes objects or bypasses cleanup.
   */
  async releaseSettled(input: AttachmentRestoreHoldReleaseInput): Promise<AttachmentRestoreHoldReleaseResult> {
    return await this.release({ ...input, mode: 'settled' });
  }

  /**
   * Digest-CAS release. Stale is returned unchanged: adopting the observed digest
   * would release paths appended after this caller reviewed the hold set. Only a
   * transport failure reads evidence, and only released evidence with the same
   * digest is reported as success.
   */
  async release(input: AttachmentRestoreHoldReleaseRequest): Promise<AttachmentRestoreHoldReleaseResult> {
    assertIdentity(input);
    this.assertAuth(input);
    const runId = input.runId;
    if (!HEX_DIGEST.test(input.expectedDigest)) return releaseUnknown(runId, 'invalid-digest', false);
    if (input.mode !== 'published' && input.mode !== 'abandoned' && input.mode !== 'settled') {
      return releaseUnknown(runId, 'invalid-mode', false);
    }
    if (input.mode === 'abandoned') {
      const evidence = (input as { evidence?: AttachmentRestoreHoldAbandonEvidence }).evidence;
      if (!evidence) return releaseUnknown(runId, 'abandoned-evidence-required', false);
      if (!abandonEvidenceMatches(input, evidence)) {
        return releaseUnknown(runId, 'abandoned-evidence-mismatch', false);
      }
    }
    const transport = this.testTransport ?? this.transport;
    const wire: AttachmentRestoreHoldReleaseInput & { mode: AttachmentRestoreHoldReleaseMode } = {
      ownerUserId: input.ownerUserId,
      runId: input.runId,
      authFence: input.authFence,
      expectedDigest: input.expectedDigest,
      mode: input.mode,
    };
    let raw: unknown;
    try {
      raw = await withRequestTimeout(
        transport.release(wire),
        DEFAULT_ATTACHMENT_RESTORE_HOLD_REQUEST_TIMEOUT_MS,
      );
    } catch {
      return await this.recoverReleaseAfterTransportFailure(wire, transport);
    }
    return parseRelease(raw, wire);
  }

  /** Read a run by id; released runs stay readable as release evidence. */
  async readRunEvidence(input: AttachmentRestoreHoldEvidenceRequest): Promise<AttachmentRestoreHoldEvidenceResult> {
    assertIdentity(input);
    this.assertAuth(input);
    return await this.readRunEvidenceVia(this.testTransport ?? this.transport, input);
  }

  private async recoverReleaseAfterTransportFailure(
    input: AttachmentRestoreHoldReleaseInput & { mode: AttachmentRestoreHoldReleaseMode },
    transport: AttachmentRestoreHoldTransport,
  ): Promise<AttachmentRestoreHoldReleaseResult> {
    const evidence = await this.readRunEvidenceVia(transport, input);
    if (evidence.kind === 'evidence' && evidence.state === 'released') {
      if (evidence.payloadDigest !== input.expectedDigest) {
        return releaseUnknown(input.runId, 'transport-failed-release-digest-mismatch', true);
      }
      if (evidence.releasedReason !== input.mode) {
        return releaseUnknown(input.runId, 'transport-failed-release-mode-mismatch', true);
      }
      return releasedFromEvidence(evidence);
    }
    return releaseUnknown(
      input.runId,
      evidence.kind === 'evidence' ? 'transport-failed-still-holding' : `transport-failed-evidence-${evidence.kind}`,
      true,
    );
  }

  private async readRunEvidenceVia(
    transport: AttachmentRestoreHoldTransport,
    input: AttachmentRestoreHoldEvidenceRequest,
  ): Promise<AttachmentRestoreHoldEvidenceResult> {
    const objects: AttachmentRestoreHoldObject[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let state: 'holding' | 'released' | null = null;
    let digest: string | null = null;
    let objectCount: number | null = null;
    let missingCount = 0;
    let releasedAt: string | null = null;
    let releasedReason: AttachmentRestoreHoldReleaseMode | null = null;
    for (let page = 0; page < 10_000; page += 1) {
      this.assertAuth(input);
      const read = await readHoldPage(transport, {
        ownerUserId: input.ownerUserId,
        runId: input.runId,
        authFence: input.authFence,
        pageSize: 100,
        cursor,
      });
      if (!read.ok) return { kind: 'unknown', reason: read.reason };
      const parsed = parseEvidencePage(read.raw, input, state);
      if (parsed.kind !== 'page') return parsed;
      if (digest !== null && (parsed.payloadDigest !== digest
        || parsed.objectCount !== objectCount
        || parsed.releasedAt !== releasedAt
        || parsed.releasedReason !== releasedReason)) {
        return { kind: 'unknown', reason: 'read-metadata-mismatch' };
      }
      state = parsed.state;
      digest = parsed.payloadDigest;
      objectCount = parsed.objectCount;
      missingCount = parsed.missingCount;
      releasedAt = parsed.releasedAt;
      releasedReason = parsed.releasedReason;
      for (const item of parsed.objects) {
        if (seen.has(item.objectPath)) return { kind: 'unknown', reason: 'duplicate-page-object' };
        seen.add(item.objectPath);
        objects.push(item);
      }
      if (!parsed.hasMore) {
        if (objects.length !== objectCount) return { kind: 'unknown', reason: 'read-page-incomplete' };
        const falseCount = objects.reduce((total, item) => total + (item.objectPresent ? 0 : 1), 0);
        if (falseCount !== missingCount) return { kind: 'unknown', reason: 'read-missing-count-mismatch' };
        return {
          kind: 'evidence', runId: input.runId, state, payloadDigest: digest, objectCount,
          missingCount, objects, releasedAt, releasedReason,
        };
      }
      if (!parsed.nextCursor || parsed.nextCursor === cursor) {
        return { kind: 'unknown', reason: 'pagination-stalled' };
      }
      cursor = parsed.nextCursor;
    }
    return { kind: 'unknown', reason: 'pagination-exhausted' };
  }

  /**
   * Acquire a whole restore run through the planner in one call: every batch is
   * acquired and identity-checked, then the cumulative run is read back exactly
   * once. Per-batch readAll calls scale quadratically with batch count; this is
   * the supported path for callers that need more than one batch.
   */
  async acquireBatchedRun(
    input: AttachmentRestoreHoldRequest,
    maxTasksPerBatch = 25,
    options: AttachmentRestoreHoldRunOptions = {},
  ): Promise<AttachmentRestoreHoldRunResult> {
    assertIdentity(input);
    this.assertAuth(input);
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_ATTACHMENT_RESTORE_HOLD_REQUEST_TIMEOUT_MS;
    if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
      return runUnknown(input.runId, 'invalid-request-timeout', 0, 0, null);
    }
    let batches: AttachmentRestoreHoldTask[][];
    try {
      const tasks = collectActiveAttachmentTasks(input.tasks);
      if (tasks.length === 0) return { kind: 'not-required' };
      batches = planAttachmentRestoreHoldBatches(tasks, maxTasksPerBatch);
    } catch {
      return runUnknown(input.runId, 'invalid-batch-plan', 0, 0, null);
    }
    if (batches.length === 0) return { kind: 'not-required' };
    const transport = this.testTransport ?? this.transport;
    let heldTasks: AttachmentRestoreHoldTask[] = [];
    let acquired: HeldAttachmentRestoreHoldResult | null = null;
    for (let index = 0; index < batches.length; index += 1) {
      const step = await this.acquireBatch(
        input, batches[index]!, index, batches.length, transport, heldTasks, requestTimeoutMs,
      );
      if (!step.ok) return step.result;
      acquired = step.acquired;
      heldTasks = step.heldTasks;
    }
    // The planner always emits at least one batch, so a successful loop sets this.
    if (!acquired) return runUnknown(input.runId, 'batch-not-held', 0, batches.length, 0);
    const verified = await this.readAll(input, acquired, transport, heldTasks, requestTimeoutMs);
    if (verified.result.kind !== 'held') {
      return runUnknown(
        input.runId,
        verified.result.kind === 'unknown' ? verified.result.reason : 'final-read-not-held',
        batches.length,
        batches.length,
        null,
      );
    }
    return { ...verified.result, batchCount: batches.length, readPageCount: verified.pagesRead };
  }

  private async acquireBatch(
    input: AttachmentRestoreHoldRequest,
    batch: readonly AttachmentRestoreHoldTask[],
    index: number,
    totalBatches: number,
    transport: AttachmentRestoreHoldTransport,
    heldTasks: readonly AttachmentRestoreHoldTask[],
    requestTimeoutMs: number,
  ): Promise<{ ok: true; acquired: HeldAttachmentRestoreHoldResult; heldTasks: AttachmentRestoreHoldTask[] }
    | { ok: false; result: AttachmentRestoreHoldRunResult }> {
    this.assertAuth(input);
    let raw: unknown;
    try {
      raw = await withRequestTimeout(
        transport.acquire({ ...input, tasks: batch }),
        requestTimeoutMs,
      );
    } catch (error) {
      const reason = error instanceof AttachmentRestoreHoldRequestTimeoutError
        ? 'request-timeout'
        : 'transport-failed';
      return { ok: false, result: runUnknown(input.runId, reason, index, totalBatches, index) };
    }
    const cumulativeTasks = mergeHeldTasks(heldTasks, batch);
    const parsed = parseAcquire(raw, input, cumulativeTasks);
    if (parsed.kind !== 'held') {
      return {
        ok: false,
        result: runUnknown(
          input.runId,
          parsed.kind === 'unknown' ? parsed.reason : 'batch-not-held',
          index,
          totalBatches,
          index,
        ),
      };
    }
    return { ok: true, acquired: parsed, heldTasks: cumulativeTasks };
  }

  private isCurrentIdentity(input: { ownerUserId: string; authFence: string }): boolean {
    const owner = this.auth.currentUserId();
    const fence = this.auth.captureAuthIdentityFence?.() ?? null;
    return owner === input.ownerUserId && fence === input.authFence;
  }

  private assertAuth(input: { ownerUserId: string; authFence: string }): void {
    const owner = this.auth.currentUserId();
    const fence = this.auth.captureAuthIdentityFence?.() ?? null;
    if (owner !== input.ownerUserId || fence !== input.authFence) {
      throw new Error('attachment restore hold identity changed');
    }
  }

  private async readAll(
    input: AttachmentRestoreHoldRequest,
    acquired: HeldAttachmentRestoreHoldResult,
    transport: AttachmentRestoreHoldTransport,
    batchTasks: readonly AttachmentRestoreHoldTask[] = input.tasks,
    requestTimeoutMs?: number,
  ): Promise<{ result: AttachmentRestoreHoldResult; pagesRead: number }> {
    const objects: AttachmentRestoreHoldObject[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let digest: string | null = null;
    let objectCount: number | null = null;
    let missingCount = 0;
    let pagesRead = 0;
    for (let page = 0; page < 10_000; page += 1) {
      this.assertAuth(input);
      pagesRead += 1;
      const page = await readHoldPage(transport, {
        ownerUserId: input.ownerUserId,
        runId: input.runId,
        authFence: input.authFence,
        pageSize: 100,
        cursor,
      }, requestTimeoutMs);
      if (!page.ok) return { result: { kind: 'unknown', reason: page.reason }, pagesRead };
      const parsed = parseReadPage(page.raw, input, acquired.runId, batchTasks);
      if (parsed.kind !== 'page') return { result: parsed, pagesRead };
      digest ??= parsed.payloadDigest;
      objectCount ??= parsed.objectCount;
      if (parsed.payloadDigest !== digest || parsed.objectCount !== objectCount) {
        return { result: { kind: 'unknown', reason: 'read-metadata-mismatch' }, pagesRead };
      }
      missingCount = parsed.missingCount;
      for (const item of parsed.objects) {
        if (seen.has(item.objectPath)) {
          return { result: { kind: 'unknown', reason: 'duplicate-page-object' }, pagesRead };
        }
        seen.add(item.objectPath);
        objects.push(item);
      }
      if (!parsed.hasMore) {
        return finishRead(objects, digest, objectCount, missingCount, acquired, pagesRead);
      }
      if (!parsed.nextCursor || parsed.nextCursor === cursor) {
        return { result: { kind: 'unknown', reason: 'pagination-stalled' }, pagesRead };
      }
      cursor = parsed.nextCursor;
    }
    return { result: { kind: 'unknown', reason: 'pagination-exhausted' }, pagesRead };
  }
}

async function readHoldPage(
  transport: AttachmentRestoreHoldTransport,
  request: AttachmentRestoreHoldReadRequest,
  timeoutMs?: number,
): Promise<{ ok: true; raw: unknown } | { ok: false; reason: string }> {
  try {
    return { ok: true, raw: await withRequestTimeout(transport.read(request), timeoutMs) };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof AttachmentRestoreHoldRequestTimeoutError
        ? 'request-timeout'
        : 'transport-failed',
    };
  }
}

async function withRequestTimeout<T>(operation: Promise<T>, timeoutMs?: number): Promise<T> {
  if (timeoutMs === undefined) return operation;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new AttachmentRestoreHoldRequestTimeoutError('attachment restore hold request timeout')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function finishRead(
  objects: AttachmentRestoreHoldObject[],
  digest: string | null,
  objectCount: number | null,
  missingCount: number,
  acquired: HeldAttachmentRestoreHoldResult,
  pagesRead: number,
): { result: AttachmentRestoreHoldResult; pagesRead: number } {
  if (objects.length !== objectCount) {
    return { result: { kind: 'unknown', reason: 'read-page-incomplete' }, pagesRead };
  }
  if (digest !== acquired.payloadDigest || objectCount !== acquired.objectCount) {
    return { result: { kind: 'unknown', reason: 'acquire-read-mismatch' }, pagesRead };
  }
  // Final aggregation must be self-consistent: the server's missing_count is
  // authoritative only if it equals the collected object_present=false total.
  const falseCount = objects.reduce((total, item) => total + (item.objectPresent ? 0 : 1), 0);
  if (falseCount !== missingCount) {
    return { result: { kind: 'unknown', reason: 'read-missing-count-mismatch' }, pagesRead };
  }
  return {
    result: { ...acquired, payloadDigest: digest, objectCount, missingCount, objects },
    pagesRead,
  };
}

function runUnknown(
  runId: string,
  reason: string,
  completedBatches: number,
  totalBatches: number,
  failedBatchIndex: number | null,
): AttachmentRestoreHoldRunResult {
  return { kind: 'unknown', reason, runId, completedBatches, totalBatches, failedBatchIndex };
}

/** Union of already-held batch tasks and the current batch, keyed by task id. */
export function mergeHeldTasks(
  held: readonly AttachmentRestoreHoldTask[],
  current: readonly AttachmentRestoreHoldTask[],
): AttachmentRestoreHoldTask[] {
  const merged = new Map<string, AttachmentRestoreHoldTask>();
  for (const task of held) merged.set(task.id, task);
  for (const task of current) merged.set(task.id, task);
  return [...merged.values()];
}
export function collectActiveAttachmentTasks(
  tasks: readonly AttachmentRestoreHoldTask[],
): AttachmentRestoreHoldTask[] {
  const seenTaskIds = new Set<string>();
  const result: AttachmentRestoreHoldTask[] = [];
  for (const task of tasks) {
    if (seenTaskIds.has(task.id)) throw new Error('attachment restore hold task IDs must be unique');
    seenTaskIds.add(task.id);
    if (task.attachments.length === 0) continue;
    result.push({
      id: task.id,
      projectId: task.projectId,
      attachments: task.attachments.map(attachment => ({ ...attachment })),
    });
  }
  return result;
}

/** One acquire request carries at most 100 tasks and 100 unique object paths. */
const ATTACHMENT_RESTORE_HOLD_MAX_TASKS = 100;
const ATTACHMENT_RESTORE_HOLD_MAX_PATHS = 100;
/**
 * Worst case paths per active attachment: the source object plus a thumbnail object
 * when durable evidence exists. Thumbnail evidence is resolved server-side, so the
 * client cannot count exact paths and must charge every active attachment both.
 */
const ATTACHMENT_RESTORE_HOLD_PATHS_PER_ATTACHMENT = 2;

/**
 * A task is atomic. No batching may split one task's attachments because each page
 * must retain the full task identity used by the server path resolver.
 *
 * The server rejects any acquire request whose derived path count exceeds 100, so
 * batches are planned against that cap, not just a task count. Attachments the server
 * skips as deleted are not charged.
 */
export function planAttachmentRestoreHoldBatches(
  tasks: readonly AttachmentRestoreHoldTask[],
  maxTasksPerBatch = 25,
): AttachmentRestoreHoldTask[][] {
  if (!Number.isInteger(maxTasksPerBatch) || maxTasksPerBatch < 1) {
    throw new Error('attachment restore hold batch size must be a positive integer');
  }
  if (maxTasksPerBatch > ATTACHMENT_RESTORE_HOLD_MAX_TASKS) {
    throw new Error('attachment restore hold batch size exceeds the server task limit');
  }
  const batches: AttachmentRestoreHoldTask[][] = [];
  let current: AttachmentRestoreHoldTask[] = [];
  let currentPaths = 0;
  for (const task of collectActiveAttachmentTasks(tasks)) {
    const taskPaths = worstCaseRestoreHoldPaths(task);
    if (taskPaths > ATTACHMENT_RESTORE_HOLD_MAX_PATHS) {
      throw new Error('attachment restore hold task exceeds the server object path limit');
    }
    if (current.length > 0
      && (current.length + 1 > maxTasksPerBatch
        || currentPaths + taskPaths > ATTACHMENT_RESTORE_HOLD_MAX_PATHS)) {
      batches.push(current);
      current = [];
      currentPaths = 0;
    }
    current.push(task);
    currentPaths += taskPaths;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function worstCaseRestoreHoldPaths(task: AttachmentRestoreHoldTask): number {
  let active = 0;
  for (const attachment of task.attachments) {
    // Mirrors attachment_object_paths(..., p_active_only = true).
    if (typeof attachment.deletedAt === 'string' && attachment.deletedAt !== '') continue;
    active += 1;
  }
  return active * ATTACHMENT_RESTORE_HOLD_PATHS_PER_ATTACHMENT;
}

function assertIdentity(input: { ownerUserId: string; runId: string; authFence: string }): void {
  if (!input.ownerUserId || !input.runId || !input.authFence) {
    throw new Error('attachment restore hold requires owner, run and auth fence');
  }
}

const HEX_DIGEST = /^[0-9a-f]{64}$/;
/** Absent optional count, or a sentinel so malformed values cannot pass as null. */
const INVALID_COUNT = Symbol('invalid-count');
function optionalNonNegativeInt(value: unknown): number | null | typeof INVALID_COUNT {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return INVALID_COUNT;
  return value;
}
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.includes('T') && !Number.isNaN(Date.parse(value));
}

function releaseUnknown(runId: string, reason: string, mayHaveCommitted: boolean): AttachmentRestoreHoldReleaseResult {
  return { kind: 'unknown', runId, reason, mayHaveCommitted };
}

function abandonEvidenceMatches(
  input: { ownerUserId: string; runId: string; expectedDigest: string },
  evidence: AttachmentRestoreHoldAbandonEvidence,
): boolean {
  if (evidence.kind !== 'rollback-complete' && evidence.kind !== 'restore-never-started') return false;
  return evidence.ownerUserId === input.ownerUserId
    && evidence.runId === input.runId
    && evidence.payloadDigest === input.expectedDigest
    && HEX_DIGEST.test(evidence.payloadDigest);
}

function releasedFromEvidence(
  evidence: Extract<AttachmentRestoreHoldEvidenceResult, { kind: 'evidence' }>,
): AttachmentRestoreHoldReleaseResult {
  if (evidence.state !== 'released' || !evidence.releasedAt || !evidence.releasedReason) {
    return releaseUnknown(evidence.runId, 'released-evidence-incomplete', false);
  }
  return {
    kind: 'already-released', runId: evidence.runId, payloadDigest: evidence.payloadDigest,
    objectCount: evidence.objectCount, releasedAt: evidence.releasedAt, mode: evidence.releasedReason,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseAcquire(
  raw: unknown,
  input: AttachmentRestoreHoldRequest,
  tasks: readonly AttachmentRestoreHoldTask[],
): AttachmentRestoreHoldResult {
  const data = asRecord(raw);
  if (!data) return { kind: 'unknown', reason: 'invalid-response' };
  const status = data['status'];
  // The caller never asks acquire with an empty set, so a not-required reply is
  // indeterminate: accepting it would let a hold be silently bypassed.
  if (status === 'not-required') return { kind: 'unknown', reason: 'unexpected-not-required' };
  if (status === 'retired' || status === 'released' || status === 'unauthorized') {
    return { kind: 'unknown', reason: `server-${status}` };
  }
  if (status !== 'held') return { kind: 'unknown', reason: 'status-not-held' };
  if (data['run_id'] !== input.runId) return { kind: 'unknown', reason: 'run-mismatch' };
  const digest = data['payload_digest'];
  const objectCount = data['object_count'];
  const missingCount = data['missing_count'];
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)
    || typeof objectCount !== 'number' || !Number.isInteger(objectCount) || objectCount < 1
    || typeof missingCount !== 'number' || !Number.isInteger(missingCount) || missingCount < 0) {
    return { kind: 'unknown', reason: 'invalid-metadata' };
  }
  const parsed = parseObjects(data['objects'], tasks, input.ownerUserId);
  if (!parsed || parsed.objects.length !== objectCount) return { kind: 'unknown', reason: 'object-identity-invalid' };
  // acquire returns the whole run, so the reported missing_count must equal the
  // actual object_present=false count. Both over- and under-reporting are RED:
  // an over-reported count would otherwise be accepted as "nothing missing".
  if (missingCount > objectCount) return { kind: 'unknown', reason: 'missing-count-invalid' };
  if (parsed.missingCount !== missingCount) return { kind: 'unknown', reason: 'missing-count-mismatch' };
  return {
    kind: 'held', runId: input.runId, payloadDigest: digest,
    objectCount, missingCount, objects: parsed.objects,
  };
}

function parseReadPage(
  raw: unknown,
  input: AttachmentRestoreHoldRequest,
  expectedRunId: string,
  batchTasks: readonly AttachmentRestoreHoldTask[] = input.tasks,
): { kind: 'page'; payloadDigest: string; objectCount: number; missingCount: number; objects: AttachmentRestoreHoldObject[]; hasMore: boolean; nextCursor: string | null } | { kind: 'unknown'; reason: string } {
  const data = asRecord(raw);
  if (!data || data['status'] !== 'holding' || data['run_id'] !== expectedRunId) {
    return { kind: 'unknown', reason: 'read-not-holding' };
  }
  const digest = data['payload_digest'];
  const objectCount = data['object_count'];
  const missingCount = data['missing_count'];
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)
    || typeof objectCount !== 'number' || !Number.isInteger(objectCount) || objectCount < 1
    || typeof missingCount !== 'number' || !Number.isInteger(missingCount) || missingCount < 0) {
    return { kind: 'unknown', reason: 'read-metadata-invalid' };
  }
  const tasks = collectActiveAttachmentTasks(batchTasks);
  const parsed = parseObjects(data['objects'], tasks, input.ownerUserId);
  if (!parsed) return { kind: 'unknown', reason: 'read-object-invalid' };
  const hasMore = data['has_more'] === true;
  const nextCursor = typeof data['next_cursor'] === 'string' ? data['next_cursor'] : null;
  return { kind: 'page', payloadDigest: digest, objectCount, missingCount, objects: parsed.objects, hasMore, nextCursor };
}

function parseObjects(
  raw: unknown,
  tasks: readonly AttachmentRestoreHoldTask[] | null,
  ownerUserId: string,
): { objects: AttachmentRestoreHoldObject[]; missingCount: number } | null {
  if (!Array.isArray(raw)) return null;
  const allowedProjectByTask = new Map<string, string>();
  for (const task of tasks ?? []) allowedProjectByTask.set(task.id, task.projectId);
  const objects: AttachmentRestoreHoldObject[] = [];
  const seen = new Set<string>();
  let missingCount = 0;
  for (const value of raw) {
    const item = asRecord(value);
    if (!item) return null;
    const objectPath = item['object_path'];
    const projectId = item['project_id'];
    const taskId = item['task_id'];
    const objectPresent = item['object_present'];
    if (typeof objectPath !== 'string' || !objectPath || typeof projectId !== 'string'
      || typeof taskId !== 'string' || typeof objectPresent !== 'boolean'
      || seen.has(objectPath)) return null;
    const segments = objectPath.split('/');
    if (segments.length < 4 || segments[0] !== ownerUserId
      || segments[1] !== projectId || segments[2] !== taskId || !segments[3]) return null;
    if (tasks === null) {
      // Evidence reads by run id carry no task allowlist; require canonical UUID
      // segments so a malformed path cannot masquerade as another entity.
      if (!UUID_LIKE.test(projectId) || !UUID_LIKE.test(taskId)) return null;
    } else if (allowedProjectByTask.get(taskId) !== projectId) return null;
    seen.add(objectPath);
    if (!objectPresent) missingCount += 1;
    objects.push({ objectPath, projectId, taskId, objectPresent });
  }
  return { objects, missingCount };
}
function parseRelease(
  raw: unknown,
  input: AttachmentRestoreHoldReleaseInput & { mode: AttachmentRestoreHoldReleaseMode },
): AttachmentRestoreHoldReleaseResult {
  const data = asRecord(raw);
  if (!data) return releaseUnknown(input.runId, 'invalid-response', false);
  if (data['run_id'] !== input.runId) return releaseUnknown(input.runId, 'run-mismatch', false);
  const status = data['status'];
  if (status === 'missing') return { kind: 'missing', runId: input.runId };
  if (status === 'unauthorized') {
    const reason = typeof data['reason'] === 'string' && data['reason'] ? data['reason'] : 'unauthorized';
    return { kind: 'unauthorized', runId: input.runId, reason };
  }
  if (status === 'stale') {
    const reason = data['reason'];
    if (reason !== 'digest_mismatch' && reason !== 'released_digest_mismatch' && reason !== 'release_race') {
      return releaseUnknown(input.runId, 'invalid-stale-reason', false);
    }
    const digest = data['payload_digest'];
    if (digest !== null && (typeof digest !== 'string' || !HEX_DIGEST.test(digest))) {
      return releaseUnknown(input.runId, 'invalid-stale-digest', false);
    }
    if (data['expected_digest'] !== input.expectedDigest) return releaseUnknown(input.runId, 'stale-expected-mismatch', false);
    return { kind: 'stale', runId: input.runId, reason, payloadDigest: digest as string | null, expectedDigest: input.expectedDigest };
  }
  if (status === 'not-ready') {
    const reason = data['reason'];
    if (reason !== 'unreferenced_hold_paths' && reason !== 'no_deleted_reference') {
      return releaseUnknown(input.runId, 'invalid-not-ready-reason', false);
    }
    // Counts are optional for an older published response, but when present they
    // must be non-negative integers and active/deleted must travel together.
    const activeCount = optionalNonNegativeInt(data['active_count']);
    const deletedCount = optionalNonNegativeInt(data['deleted_count']);
    if (activeCount === INVALID_COUNT || deletedCount === INVALID_COUNT
      || (activeCount === null) !== (deletedCount === null)) {
      return releaseUnknown(input.runId, 'invalid-not-ready-counts', false);
    }
    const count = data['unreferenced_count'];
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      return releaseUnknown(input.runId, 'invalid-unreferenced-count', false);
    }
    if (reason === 'no_deleted_reference') {
      // Only a settled request may receive this classification, and it must be a
      // clean active-only hold set: no deleted reference and no unreferenced path.
      if (input.mode !== 'settled') return releaseUnknown(input.runId, 'not-ready-reason-mode-mismatch', false);
      if (deletedCount !== 0 || count !== 0) {
        return releaseUnknown(input.runId, 'invalid-no-deleted-reference', false);
      }
      return { kind: 'not-ready', runId: input.runId, reason, unreferencedCount: 0, samplePaths: [],
        activeCount, deletedCount };
    }
    if (count < 1) return releaseUnknown(input.runId, 'invalid-unreferenced-count', false);
    const paths = data['unreferenced_paths'];
    if (!Array.isArray(paths) || paths.length > 20 || paths.length > count) {
      return releaseUnknown(input.runId, 'invalid-unreferenced-paths', false);
    }
    const seen = new Set<string>();
    for (const path of paths) {
      if (typeof path !== 'string' || seen.has(path)) return releaseUnknown(input.runId, 'invalid-unreferenced-path', false);
      const segments = path.split('/');
      if (segments.length < 4 || segments[0] !== input.ownerUserId) {
        return releaseUnknown(input.runId, 'invalid-unreferenced-path', false);
      }
      seen.add(path);
    }
    return { kind: 'not-ready', runId: input.runId, reason, unreferencedCount: count,
      samplePaths: paths as string[], activeCount, deletedCount };
  }
  if (status !== 'released' && status !== 'already-released') {
    return releaseUnknown(input.runId, `status-${String(status)}`, false);
  }
  const digest = data['payload_digest'];
  const objectCount = data['object_count'];
  const releasedAt = data['released_at'];
  const mode = data['mode'];
  if (typeof digest !== 'string' || !HEX_DIGEST.test(digest) || digest !== input.expectedDigest) {
    return releaseUnknown(input.runId, 'release-digest-mismatch', false);
  }
  if (typeof objectCount !== 'number' || !Number.isInteger(objectCount) || objectCount < 1) {
    return releaseUnknown(input.runId, 'invalid-object-count', false);
  }
  if (!isIsoTimestamp(releasedAt)) return releaseUnknown(input.runId, 'invalid-released-at', false);
  if (mode !== 'published' && mode !== 'abandoned' && mode !== 'settled') {
    return releaseUnknown(input.runId, 'invalid-released-mode', false);
  }
  if (status === 'released' && mode !== input.mode) return releaseUnknown(input.runId, 'released-mode-mismatch', false);
  return { kind: status, runId: input.runId, payloadDigest: digest, objectCount, releasedAt, mode };
}

function parseEvidencePage(
  raw: unknown,
  input: AttachmentRestoreHoldEvidenceRequest,
  expectedState: 'holding' | 'released' | null,
): { kind: 'page'; state: 'holding' | 'released'; payloadDigest: string; objectCount: number; missingCount: number;
    releasedAt: string | null; releasedReason: AttachmentRestoreHoldReleaseMode | null;
    objects: AttachmentRestoreHoldObject[]; hasMore: boolean; nextCursor: string | null }
  | { kind: 'missing' }
  | { kind: 'unauthorized'; reason: string }
  | { kind: 'unknown'; reason: string } {
  const data = asRecord(raw);
  if (!data) return { kind: 'unknown', reason: 'invalid-response' };
  const status = data['status'];
  if (status === 'missing') {
    if (data['run_id'] !== input.runId) return { kind: 'unknown', reason: 'run-mismatch' };
    return { kind: 'missing' };
  }
  if (status === 'unauthorized') {
    if (data['run_id'] !== input.runId) return { kind: 'unknown', reason: 'run-mismatch' };
    const reason = typeof data['reason'] === 'string' && data['reason'] ? data['reason'] : 'unauthorized';
    return { kind: 'unauthorized', reason };
  }
  if (status !== 'holding' && status !== 'released') return { kind: 'unknown', reason: 'read-not-holding-or-released' };
  if (data['run_id'] !== input.runId) return { kind: 'unknown', reason: 'run-mismatch' };
  if (expectedState !== null && status !== expectedState) return { kind: 'unknown', reason: 'read-state-changed' };
  const digest = data['payload_digest'];
  const objectCount = data['object_count'];
  const missingCount = data['missing_count'];
  if (typeof digest !== 'string' || !HEX_DIGEST.test(digest)
    || typeof objectCount !== 'number' || !Number.isInteger(objectCount) || objectCount < 1
    || typeof missingCount !== 'number' || !Number.isInteger(missingCount)
    || missingCount < 0 || missingCount > objectCount) {
    return { kind: 'unknown', reason: 'read-metadata-invalid' };
  }
  const releasedAtRaw = data['released_at'];
  const releasedReasonRaw = data['released_reason'];
  let releasedAt: string | null = null;
  let releasedReason: AttachmentRestoreHoldReleaseMode | null = null;
  if (status === 'released') {
    if (!isIsoTimestamp(releasedAtRaw)) return { kind: 'unknown', reason: 'invalid-released-at' };
    if (releasedReasonRaw !== 'published' && releasedReasonRaw !== 'abandoned' && releasedReasonRaw !== 'settled') {
      return { kind: 'unknown', reason: 'invalid-released-reason' };
    }
    releasedAt = releasedAtRaw;
    releasedReason = releasedReasonRaw;
  } else {
    if (releasedAtRaw !== null && releasedAtRaw !== undefined) return { kind: 'unknown', reason: 'holding-with-released-at' };
    if (releasedReasonRaw !== null && releasedReasonRaw !== undefined) return { kind: 'unknown', reason: 'holding-with-released-reason' };
  }
  const parsed = parseObjects(data['objects'], null, input.ownerUserId);
  if (!parsed) return { kind: 'unknown', reason: 'read-object-invalid' };
  const hasMore = data['has_more'] === true;
  const nextCursor = typeof data['next_cursor'] === 'string' ? data['next_cursor'] : null;
  return {
    kind: 'page', state: status, payloadDigest: digest, objectCount, missingCount,
    releasedAt, releasedReason, objects: parsed.objects, hasMore, nextCursor,
  };
}