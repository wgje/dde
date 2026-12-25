import type { Project } from '../models';
import type { QueuedAction } from './action-queue.types';
import type { PreparedLocalMutationSnapshot, CommittedLocalMutationSnapshotProof } from './local-mutation-snapshot.types';
import type { SnapshotRestoreExpectedCurrent } from './offline-snapshot-durable-authority';
import {
  createQueueBackupLocalMutationIntent,
  createQueueBackupLocalMutationSnapshotMarker,
  type QueueBackupLocalMutationIntentInput,
  type QueueBackupLocalMutationPrepareResult,
  type QueueBackupLocalMutationActivateResult,
  type QueueBackupLocalMutationAuthGuard,
} from './queue-backup-local-mutation-journal';

export interface LocalMutationCommitRuntime {
  reserve(projects: Project[], owner: string, marker: ReturnType<typeof createQueueBackupLocalMutationSnapshotMarker>,
    candidateId: string, expectedCurrent?: SnapshotRestoreExpectedCurrent | null): Promise<PreparedLocalMutationSnapshot>;
  prepare(owner: string, input: QueueBackupLocalMutationIntentInput): Promise<QueueBackupLocalMutationPrepareResult>;
  commit(prepared: PreparedLocalMutationSnapshot, canCommit?: () => boolean): Promise<CommittedLocalMutationSnapshotProof>;
  activate(owner: string, identity: { intentIdentity: string; payloadBinding: string }, proof: CommittedLocalMutationSnapshotProof, guard: QueueBackupLocalMutationAuthGuard): Promise<QueueBackupLocalMutationActivateResult>;
}

export type LocalMutationCommitResult =
  | { status: 'committed'; identity: string; queue: QueuedAction[] }
  | { status: 'blocked'; stage: 'before-reserve' | 'reserved' | 'prepared' | 'snapshot-committed' | 'sealed'; reason: string }
  | { status: 'failed'; stage: string; error: unknown };

/**
 * Two-database saga: a prepared queue entry is never executable. Only an actual
 * committed snapshot proof may seal it. Every crash cut retains original bytes;
 * this function deliberately has no best-effort enqueue or success fallback.
 */
export async function commitLocalMutation(input: {
  projects: Project[];
  intent: QueueBackupLocalMutationIntentInput;
  guard: QueueBackupLocalMutationAuthGuard;
  runtime: LocalMutationCommitRuntime;
  expectedCurrent?: SnapshotRestoreExpectedCurrent | null;
}): Promise<LocalMutationCommitResult> {
  let stage: Extract<LocalMutationCommitResult, { status: 'blocked' }>['stage'] = 'before-reserve';
  try {
    const projects = structuredClone(input.projects);
    const baseline = input.expectedCurrent;
    const expectedCurrent = baseline == null ? baseline : { candidateId: baseline.candidateId, ordinal: baseline.ordinal };
    if (!input.guard.isCurrent()) return { status: 'blocked', stage, reason: 'owner-incarnation-retired' };
    const built = await createQueueBackupLocalMutationIntent(input.intent);
    if (!input.guard.isCurrent()) return { status: 'blocked', stage, reason: 'owner-incarnation-retired' };
    const marker = createQueueBackupLocalMutationSnapshotMarker(built.intentIdentity, built.payloadBinding);
    const reserved = expectedCurrent === undefined
      ? await input.runtime.reserve(projects, built.intent.ownerUserId, marker, built.intent.expectedSnapshot.candidateId)
      : await input.runtime.reserve(projects, built.intent.ownerUserId, marker, built.intent.expectedSnapshot.candidateId, expectedCurrent);
    stage = 'reserved';
    if (!input.guard.isCurrent()) return { status: 'blocked', stage, reason: 'owner-incarnation-retired' };
    const prepared = await input.runtime.prepare(built.intent.ownerUserId, built.intent);
    if (prepared.status !== 'prepared' && prepared.status !== 'already-prepared' && prepared.status !== 'already-activated') {
      return { status: 'blocked', stage, reason: prepared.status };
    }
    if (prepared.identity !== built.intentIdentity) return { status: 'blocked', stage, reason: 'intent-identity-mismatch' };
    stage = 'prepared';
    if (!input.guard.isCurrent()) return { status: 'blocked', stage, reason: 'owner-incarnation-retired' };
    const proof = expectedCurrent === undefined
      ? await input.runtime.commit(reserved)
      : await input.runtime.commit(reserved, () => input.guard.isCurrent());
    stage = 'snapshot-committed';
    if (!input.guard.isCurrent()) return { status: 'blocked', stage, reason: 'owner-incarnation-retired' };
    const sealed = await input.runtime.activate(built.intent.ownerUserId, built, proof, input.guard);
    if (sealed.status !== 'activated' && sealed.status !== 'already-activated') return { status: 'blocked', stage, reason: sealed.status };
    stage = 'sealed';
    if (!input.guard.isCurrent()) return { status: 'blocked', stage, reason: 'owner-incarnation-retired' };
    return { status: 'committed', identity: built.intentIdentity, queue: sealed.queue };
  } catch (error) {
    return { status: 'failed', stage, error };
  }
}
