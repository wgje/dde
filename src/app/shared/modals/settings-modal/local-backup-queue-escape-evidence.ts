/** Owner-scoped raw recovery evidence. Original queue payloads are never rewritten into evidence. */
export interface QueueEscapeEvidence {
  id: string;
  ownerUserId: string;
  checksum: string;
  filename: string;
  sourceJson: string;
  createdAt: string;
  outcome: 'prepared' | 'completed' | 'uncertain' | 'not-committed';
}
const DATABASE = 'nanoflow-data-safety-restore-journal';
const STORE = 'restore_markers';
const EVIDENCE_PREFIX = 'queue-escape-evidence:';
interface EvidenceArchiveRecord { key: string; ownerUserId: string; markerKind: 'queue-escape-evidence'; evidence: QueueEscapeEvidence }

async function openEvidence(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') throw new Error('队列恢复证据存储不可用');
  return await new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true; clearTimeout(timeout); reject(error);
    };
    const timeout = setTimeout(() => fail(new Error('队列恢复证据存储打开超时')), 5000);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => {
      if (settled) { request.result.close(); return; }
      settled = true; clearTimeout(timeout); resolve(request.result);
    };
    request.onerror = () => fail(request.error ?? new Error('队列恢复证据无法打开'));
    request.onblocked = () => fail(new Error('队列恢复证据存储被阻止'));
  });
}

export async function saveQueueEscapeEvidence(value: QueueEscapeEvidence): Promise<void> {
  const db = await openEvidence();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE, 'readwrite');
      const record: EvidenceArchiveRecord = { key: EVIDENCE_PREFIX + value.id, ownerUserId: value.ownerUserId,
        markerKind: 'queue-escape-evidence', evidence: value };
      transaction.objectStore(STORE).put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('原始队列恢复包未能保存'));
    });
    const actual = await readEvidence(db, value.id);
    if (JSON.stringify(actual) !== JSON.stringify(value)) throw new Error('原始队列恢复包读回未确认');
  } finally { db.close(); }
}

export async function readLatestQueueEscapeEvidence(ownerUserId: string): Promise<QueueEscapeEvidence | null> {
  if (!ownerUserId || typeof indexedDB === 'undefined') return null;
  const db = await openEvidence();
  try {
    return await new Promise((resolve, reject) => {
      const prefix = EVIDENCE_PREFIX + ownerUserId + ':';
      const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).openCursor(range);
      let latest: QueueEscapeEvidence | null = null;
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { resolve(latest); return; }
        const record = cursor.value as EvidenceArchiveRecord;
        if (record.markerKind === 'queue-escape-evidence' && record.ownerUserId === ownerUserId
          && record.evidence?.ownerUserId === ownerUserId
          && (!latest || record.evidence.createdAt >= latest.createdAt)) latest = record.evidence;
        cursor.continue();
      };
      request.onerror = () => reject(request.error ?? new Error('队列恢复证据无法读取'));
    });
  } finally { db.close(); }
}

function readEvidence(db: IDBDatabase, id: string): Promise<QueueEscapeEvidence | null> {
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(EVIDENCE_PREFIX + id);
    request.onsuccess = () => resolve((request.result as EvidenceArchiveRecord | undefined)?.evidence ?? null);
    request.onerror = () => reject(request.error ?? new Error('队列恢复证据读回失败'));
  });
}
