export interface RecoveryEvidenceDownloadDeps {
  readonly documentRef?: Document;
  readonly urlApi?: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>;
  readonly setTimeoutFn?: (callback: () => void, delayMs: number) => unknown;
  readonly now?: () => Date;
}

export const RECOVERY_EVIDENCE_REVOKE_DELAY_MS = 1_000;

export function buildRecoveryEvidenceFilename(now: Date = new Date()): string {
  const stamp = now.toISOString().slice(0, 19).replace(/:/g, '-');
  return `nanoflow-retry-queue-raw-evidence-${stamp}.json`;
}

function resolveDocument(deps: RecoveryEvidenceDownloadDeps): Document {
  if (deps.documentRef) return deps.documentRef;
  if (typeof document === 'undefined') throw new Error('Recovery evidence download requires a document');
  return document;
}

function resolveUrlApi(deps: RecoveryEvidenceDownloadDeps): Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'> {
  if (deps.urlApi) return deps.urlApi;
  if (typeof URL === 'undefined') throw new Error('Recovery evidence download requires URL APIs');
  return URL;
}

export function dispatchRecoveryEvidenceDownload(
  value: unknown,
  deps: RecoveryEvidenceDownloadDeps = {},
): void {
  const documentRef = resolveDocument(deps);
  const urlApi = resolveUrlApi(deps);
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const objectUrl = urlApi.createObjectURL(blob);

  let anchor: HTMLAnchorElement | null = null;
  try {
    anchor = documentRef.createElement('a');
    anchor.href = objectUrl;
    anchor.download = buildRecoveryEvidenceFilename(deps.now?.() ?? new Date());
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    documentRef.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor?.remove();
    const schedule = deps.setTimeoutFn ?? setTimeout;
    schedule(() => {
      try {
        urlApi.revokeObjectURL(objectUrl);
      } catch {
        // Best-effort cleanup; a revoke failure must not turn a dispatched download into a crash.
      }
    }, RECOVERY_EVIDENCE_REVOKE_DELAY_MS);
  }
}