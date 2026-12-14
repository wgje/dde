import type { ConnectionMergeIssue } from './connection-merge';

export const CONNECTION_MERGE_BLOCKED_CODE = 'CONNECTION_MERGE_BLOCKED' as const;

/** Stable failure identity for strict legacy connection merge ambiguity. */
export class ConnectionMergeBlockedError extends Error {
  readonly name = 'ConnectionMergeBlockedError';
  readonly code = CONNECTION_MERGE_BLOCKED_CODE;

  constructor(readonly issues: readonly ConnectionMergeIssue[]) {
    super(issues.map(issue => issue.message).join('; '));
  }
}
