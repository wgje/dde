/** Backpressure never evicts an unexported conflict or a pending queue payload. */
export const MAX_CONFLICT_RECORD_BYTES = 8 * 1024 * 1024;

export class ConflictEvidenceCapacityError extends Error {
  constructor(readonly byteLength: number) {
    super('Conflict evidence capacity reached; original evidence and pending action retained');
    this.name = 'ConflictEvidenceCapacityError';
  }
}

export function assertConflictRecordCapacity(record: unknown): void {
  const byteLength = new TextEncoder().encode(JSON.stringify(record)).byteLength;
  if (byteLength > MAX_CONFLICT_RECORD_BYTES) throw new ConflictEvidenceCapacityError(byteLength);
}
