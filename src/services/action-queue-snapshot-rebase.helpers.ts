import type { QueuedAction } from './action-queue.types';
import { canonicalizePersistedValue, haveExactPersistedActions } from './action-queue-identity.helpers';

export interface QueueSnapshotRebaseBaseline {
  recordFound: boolean;
  actions: QueuedAction[];
}

export type QueueSnapshotRebaseResult =
  | { status: 'rebased'; queue: QueuedAction[] }
  | { status: 'conflict'; identity: string }
  | { status: 'stale-candidate'; queue: QueuedAction[] };

function identity(action: QueuedAction): string {
  return action.operationId || action.id;
}

function indexByIdentity(actions: QueuedAction[]): Map<string, QueuedAction> | null {
  const result = new Map<string, QueuedAction>();
  for (const action of actions) {
    const key = identity(action);
    if (!key || result.has(key)) return null;
    result.set(key, action);
  }
  return result;
}

/**
 * Rebase a local full snapshot onto the durable queue without discarding either
 * writer's actions. The baseline must be the exact durable queue the candidate
 * was derived from.
 */
export function rebaseQueueSnapshotAgainstDurable(input: {
  baseline: QueueSnapshotRebaseBaseline;
  candidate: QueuedAction[];
  durable: QueuedAction[];
}): QueueSnapshotRebaseResult {
  const { baseline, candidate, durable } = input;
  if (!baseline.recordFound) {
    return { status: 'stale-candidate', queue: durable };
  }
  if (haveExactPersistedActions(baseline.actions, durable)) {
    return { status: 'rebased', queue: candidate };
  }

  const baselineByIdentity = indexByIdentity(baseline.actions);
  const candidateByIdentity = indexByIdentity(candidate);
  const durableByIdentity = indexByIdentity(durable);
  if (!baselineByIdentity || !candidateByIdentity || !durableByIdentity) {
    return { status: 'conflict', identity: 'duplicate-or-missing-operation-identity' };
  }

  const queue: QueuedAction[] = [];
  const seen = new Set<string>();
  for (const remote of durable) {
    const key = identity(remote);
    const local = candidateByIdentity.get(key);
    const base = baselineByIdentity.get(key);
    if (!local) {
      // The local side removed an action only if it was unchanged in durable.
      // A remote edit is evidence that this deletion must not be applied.
      if (base && canonicalizePersistedValue(base) === canonicalizePersistedValue(remote)) {
        continue;
      }
      queue.push(remote);
      seen.add(key);
      continue;
    }
    if (!base) {
      // A missing baseline entry means the local candidate invents an action.
      // Do not overwrite a remote action with the same identity.
      if (canonicalizePersistedValue(local) !== canonicalizePersistedValue(remote)) {
        return { status: 'conflict', identity: key };
      }
      queue.push(remote);
      seen.add(key);
      continue;
    }
    const baseLocal = canonicalizePersistedValue(base);
    const localChanged = canonicalizePersistedValue(local) !== baseLocal;
    const remoteChanged = canonicalizePersistedValue(remote) !== baseLocal;
    if (localChanged && remoteChanged && canonicalizePersistedValue(local) !== canonicalizePersistedValue(remote)) {
      return { status: 'conflict', identity: key };
    }
    queue.push(localChanged ? local : remote);
    seen.add(key);
  }
  for (const local of candidate) {
    const key = identity(local);
    if (seen.has(key)) continue;
    const base = baselineByIdentity.get(key);
    if (base) {
      // A remote deletion plus a divergent local edit is not a safe delete.
      if (canonicalizePersistedValue(base) !== canonicalizePersistedValue(local)) {
        return { status: 'conflict', identity: key };
      }
      continue;
    }
    queue.push(local);
  }
  return { status: 'rebased', queue };
}
