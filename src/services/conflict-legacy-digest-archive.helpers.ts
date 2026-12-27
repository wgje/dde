import { sha256DigestUtf8 } from '../utils/sha256';

export const CONFLICT_LEGACY_DIGEST_DB_NAME = 'nanoflow-conflict-legacy-digests';
const CONFLICT_LEGACY_DIGEST_STORE = 'entries';
const CONFLICT_LEGACY_DIGEST_DB_VERSION = 1;

const SHA256_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const REMOTE_PROJECT_SELECTION_PREFIX = 'remote-project-selection:';

export type LegacyConflictDigestKind = 'payloadDigest' | 'conflictFingerprint';

export interface LegacyConflictDigestEvidence {
  digest: string;
  kind: LegacyConflictDigestKind;
  raw: string;
  ownerUserId: string;
  projectId: string;
  archivedAt: string;
}

export interface LegacyConflictDigestReference {
  digest: string;
  kind: LegacyConflictDigestKind;
}

interface StoredLegacyConflictDigestEvidence extends LegacyConflictDigestEvidence {
  id: string;
}

export function isCompactConflictDigest(value: unknown): value is string {
  return typeof value === 'string' && SHA256_DIGEST_PATTERN.test(value);
}

export function isRemoteProjectSelectionPayloadDigest(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(REMOTE_PROJECT_SELECTION_PREFIX);
}

/**
 * Legacy handoff receipts stored the canonical payload/fingerprint JSON directly
 * in fields named "digest". Treat only JSON-shaped, non-compact values as legacy;
 * arbitrary test/legacy identity tokens and remote-selection payloads stay exact.
 */
export function isLegacyRawConflictDigest(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (isCompactConflictDigest(value) || isRemoteProjectSelectionPayloadDigest(value)) return false;
  const trimmed = String(value).trimStart();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

export function compactLegacyConflictDigest(raw: string): string {
  return sha256DigestUtf8(raw);
}

export function getLegacyConflictDigestArchiveId(kind: LegacyConflictDigestKind, digest: string): string {
  return `${kind}:${digest}`;
}

export function collectLegacyConflictDigestArchiveReferences(
  record: { retiredLocalHandoffs?: Array<{ payloadDigest?: string; conflictFingerprint?: string }> } | null | undefined,
): LegacyConflictDigestReference[] {
  const references = new Map<string, LegacyConflictDigestReference>();
  for (const receipt of record?.retiredLocalHandoffs ?? []) {
    for (const kind of ['payloadDigest', 'conflictFingerprint'] as const) {
      const digest = receipt[kind];
      if (!isCompactConflictDigest(digest)) continue;
      references.set(getLegacyConflictDigestArchiveId(kind, digest), { digest, kind });
    }
  }
  return Array.from(references.values());
}

export async function archiveLegacyConflictDigestEvidence(
  evidence: readonly LegacyConflictDigestEvidence[],
): Promise<boolean> {
  if (evidence.length === 0) return true;
  if (typeof indexedDB === 'undefined') return false;

  let db: IDBDatabase | null = null;
  try {
    db = await openLegacyConflictDigestDb();
    const unique = new Map<string, StoredLegacyConflictDigestEvidence>();
    for (const entry of evidence) {
      unique.set(getLegacyConflictDigestArchiveId(entry.kind, entry.digest), {
        ...entry,
        id: getLegacyConflictDigestArchiveId(entry.kind, entry.digest),
      });
    }
    await new Promise<void>((resolve, reject) => {
      const transaction = db!.transaction([CONFLICT_LEGACY_DIGEST_STORE], 'readwrite');
      const store = transaction.objectStore(CONFLICT_LEGACY_DIGEST_STORE);
      for (const entry of unique.values()) store.put(entry);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('legacy digest archive transaction failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('legacy digest archive transaction aborted'));
    });
    return true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* best-effort close */ }
  }
}

export async function readLegacyConflictDigestEvidence(
  references: readonly LegacyConflictDigestReference[],
): Promise<LegacyConflictDigestEvidence[] | null> {
  if (references.length === 0) return [];
  const records = await readAllLegacyConflictDigestEvidence();
  if (records === null) return null;
  const wanted = new Set(
    references.map(reference => getLegacyConflictDigestArchiveId(reference.kind, reference.digest)),
  );
  return records
    .filter(record => wanted.has(record.id))
    .map(({ id: _id, ...record }) => record)
    .sort(compareLegacyConflictDigestEvidence);
}

export async function readLegacyConflictDigestEvidenceForProject(
  ownerUserId: string,
  projectId: string,
): Promise<LegacyConflictDigestEvidence[] | null> {
  const records = await readAllLegacyConflictDigestEvidence();
  if (records === null) return null;
  return records
    .filter(record => record.ownerUserId === ownerUserId && record.projectId === projectId)
    .map(({ id: _id, ...record }) => record)
    .sort(compareLegacyConflictDigestEvidence);
}

async function readAllLegacyConflictDigestEvidence(): Promise<StoredLegacyConflictDigestEvidence[] | null> {
  if (typeof indexedDB === 'undefined') return null;
  let db: IDBDatabase | null = null;
  try {
    db = await openExistingLegacyConflictDigestDb();
    if (!db) return [];
    return await new Promise<StoredLegacyConflictDigestEvidence[]>((resolve, reject) => {
      const transaction = db!.transaction([CONFLICT_LEGACY_DIGEST_STORE], 'readonly');
      const store = transaction.objectStore(CONFLICT_LEGACY_DIGEST_STORE);
      const request = store.getAll();
      request.onerror = () => reject(request.error ?? new Error('legacy digest archive read failed'));
      request.onsuccess = () => resolve((request.result ?? []) as StoredLegacyConflictDigestEvidence[]);
    });
  } catch {
    // eslint-disable-next-line no-restricted-syntax -- null means archive read is unknown, never empty.
    return null;
  } finally {
    try { db?.close(); } catch { /* best-effort close */ }
  }
}

function compareLegacyConflictDigestEvidence(
  left: LegacyConflictDigestEvidence,
  right: LegacyConflictDigestEvidence,
): number {
  return left.kind.localeCompare(right.kind) || left.digest.localeCompare(right.digest);
}

function openLegacyConflictDigestDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(CONFLICT_LEGACY_DIGEST_DB_NAME, CONFLICT_LEGACY_DIGEST_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CONFLICT_LEGACY_DIGEST_STORE)) {
        db.createObjectStore(CONFLICT_LEGACY_DIGEST_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('legacy digest archive open failed'));
    request.onblocked = () => reject(new Error('legacy digest archive open blocked'));
  });
}

function openExistingLegacyConflictDigestDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(CONFLICT_LEGACY_DIGEST_DB_NAME);
    let missing = false;
    request.onupgradeneeded = () => {
      missing = true;
      try { request.transaction?.abort(); } catch { /* nothing to abort */ }
    };
    request.onerror = event => {
      if (missing) {
        event.preventDefault();
        resolve(null);
      } else {
        reject(request.error ?? new Error('legacy digest archive open failed'));
      }
    };
    request.onblocked = () => reject(new Error('legacy digest archive open blocked'));
    request.onsuccess = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CONFLICT_LEGACY_DIGEST_STORE)) {
        db.close();
        resolve(null);
        return;
      }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}
