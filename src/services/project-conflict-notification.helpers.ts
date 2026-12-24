import type {
  ConflictPendingTaskDeleteIntent,
  ConflictRecord,
} from './conflict-storage.helpers';

export interface ConflictNotificationSaveOptions {
  pendingTaskDeleteIntent?: ConflictPendingTaskDeleteIntent;
}

export interface ConflictNotificationStorage {
  saveConflict: (record: ConflictRecord, options?: ConflictNotificationSaveOptions) => Promise<boolean>;
  getConflict?: (projectId: string) => Promise<ConflictRecord | null>;
}

type ConflictWarning = (title: string, message: string) => void;
interface NotificationLifecycle {
  notified: Set<string>;
  flights: Map<string, Promise<boolean>>;
}
const lifecycles = new WeakMap<object, NotificationLifecycle>();

/** Notify only after durable capture; an unresolved owner/project keeps one notification lifecycle. */
export async function saveConflictWithNotification(
  record: ConflictRecord,
  storage: ConflictNotificationStorage,
  warn: ConflictWarning | undefined,
  isCurrent: () => boolean = () => true,
  options?: ConflictNotificationSaveOptions,
): Promise<boolean> {
  let lifecycle = lifecycles.get(storage);
  if (!lifecycle) {
    lifecycle = { notified: new Set(), flights: new Map() };
    lifecycles.set(storage, lifecycle);
  }
  const state = lifecycle;
  const key = JSON.stringify([record.ownerUserId ?? 'unknown-owner', record.projectId]);
  const previous = state.flights.get(key);
  const capture = async () => {
    if (!isCurrent()) return false;
    const existing = storage.getConflict
      ? await storage.getConflict(record.projectId).catch(() => undefined)
      : null;
    const alreadyInReview = existing?.projectId === record.projectId
      && existing.ownerUserId === record.ownerUserId && !existing.acknowledged;
    if (existing === null || existing?.acknowledged === true) state.notified.delete(key);
    if (!isCurrent()) return false;
    const saved = options
      ? await storage.saveConflict(record, options)
      : await storage.saveConflict(record);
    if (saved && warn && isCurrent() && !record.acknowledged && !alreadyInReview && !state.notified.has(key)) {
      warn('检测到数据冲突', `项目「${record.localProject.name || record.projectId}」的本地修改已保留，请到冲突中心处理`);
      state.notified.add(key);
    }
    return saved;
  };
  const pending = previous ? previous.catch(() => false).then(capture) : capture();
  state.flights.set(key, pending);
  try { return await pending; }
  finally { if (state.flights.get(key) === pending) state.flights.delete(key); }
}
