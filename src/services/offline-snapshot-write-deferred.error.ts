/** Expected pause: no durable snapshot receipt exists, so downstream cursors must remain unchanged. */
export type OfflineSnapshotWriteDeferredReason =
  | 'hint-only'
  | 'superseded'
  | 'owner-retired'
  | 'no-durable-authority'
  | 'mirror-unavailable';

const MESSAGES: Record<OfflineSnapshotWriteDeferredReason, string> = {
  'hint-only': 'Offline snapshot write deferred until startup owner confirmation',
  'superseded': 'Offline snapshot write superseded by a newer durable snapshot',
  'owner-retired': 'Offline snapshot write belongs to a retired session',
  'no-durable-authority': 'Offline snapshot write deferred: no durable authority receipt; recoverable local copy retained',
  'mirror-unavailable': 'Offline snapshot write deferred: durable receipt committed but localStorage mirror unavailable',
};

export class OfflineSnapshotWriteDeferredError extends Error {
  constructor(readonly reason: OfflineSnapshotWriteDeferredReason = 'hint-only') {
    super(MESSAGES[reason] ?? MESSAGES['hint-only']);
    this.name = 'OfflineSnapshotWriteDeferredError';
  }
}
