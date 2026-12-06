const inputEpochByOwner = new Map<string, number>();
const LOCAL_OWNER_KEY = '__local__';

function ownerKey(ownerUserId: string | null | undefined): string {
  const value = ownerUserId?.trim();
  return value ? value : LOCAL_OWNER_KEY;
}

/** Records an editor write attempt even when the mutation is fenced or rejected. */
export function markLocalEditorInputAttempt(ownerUserId: string | null | undefined): void {
  const key = ownerKey(ownerUserId);
  inputEpochByOwner.set(key, (inputEpochByOwner.get(key) ?? 0) + 1);
}

/** Captures the current editor input epoch for a reload witness. */
export function captureLocalEditorInputEpoch(ownerUserId: string | null | undefined): number {
  return inputEpochByOwner.get(ownerKey(ownerUserId)) ?? 0;
}

/** Test-only reset; production epochs are intentionally process-local. */
export function resetLocalEditorInputEpochForTests(): void {
  inputEpochByOwner.clear();
}