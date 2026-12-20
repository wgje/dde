export type RetryQueueRowOwnerKind = 'owner' | 'foreign' | 'unknown';

/**
 * Shared owner tri-state for raw evidence and the complete reader.
 * Trim only detects an empty owner; the owner value itself is never rewritten.
 */
export function resolveRetryQueueRowOwner(
  value: unknown,
  ownerUserId: string,
): RetryQueueRowOwnerKind {
  if (typeof value !== 'string') return 'unknown';
  if (value.trim().length === 0) return 'unknown';
  return value === ownerUserId ? 'owner' : 'foreign';
}
