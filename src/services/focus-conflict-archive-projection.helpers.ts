import type { DeadLetterItem } from './action-queue.types';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { focusRecoveryComparisonSignature } from './focus-conflict-archive.helpers';

/**
 * Merge durable archive survivors into the live projection without reintroducing
 * a second JSON representation of a Focus conflict that is already visible.
 *
 * Exact persisted equality is not enough here: IndexedDB can retain an explicit
 * `undefined` object field while localStorage/JSON omits it. The durable copy is
 * still preserved; the live queue and mirror keep one representation so archiving
 * one conflict cannot make the visible count grow for unrelated conflicts.
 */
export function mergeFocusConflictArchiveProjection(
  current: readonly DeadLetterItem[],
  durable: readonly DeadLetterItem[],
): DeadLetterItem[] {
  const merged: DeadLetterItem[] = [];
  const exactSignatures = new Set<string>();
  const comparisonSignatures = new Set<string>();

  for (const items of [current, durable]) {
    for (const candidate of items) {
      let exactSignature: string | null = null;
      try {
        exactSignature = canonicalizePersistedValue(candidate);
      } catch {
        // Malformed evidence is retained verbatim for inspection and export.
      }
      if (exactSignature !== null && exactSignatures.has(exactSignature)) continue;

      const comparisonSignature = focusRecoveryComparisonSignature(candidate);
      if (comparisonSignature !== null && comparisonSignatures.has(comparisonSignature)) continue;

      merged.push(candidate);
      if (exactSignature !== null) exactSignatures.add(exactSignature);
      if (comparisonSignature !== null) comparisonSignatures.add(comparisonSignature);
    }
  }

  return merged;
}