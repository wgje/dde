/**
 * BlackBoxSyncService 的「同步游标」纯函数模块。
 *
 * 从 BlackBoxSyncService「下切」出的无状态游标助手：解析/比较/推进 BlackBox 同步游标，
 * 以及游标有效性校验与 keyset 分页过滤构造。
 *
 * 职责单一、纯函数（无 `this`、无副作用）：
 * - parseStoredSyncCursor：把 IndexedDB 里存的 legacy 字符串 / 对象解析为游标
 * - compareBlackBoxCursor：updatedAt 时间优先、id 次之的全序比较
 * - isValidBlackBoxDeltaPage：校验远端页的账号范围和游标边界
 * - isValidBlackBoxCursor：updatedAt 可解析 + id 为空或合法 UUID
 * - createSafeBlackBoxKeysetFilter：构造 (updated_at,id) keyset 分页 PostgREST 过滤
 * - isBlackBoxCursorRow：远端行的游标字段类型守卫
 *
 * 为什么抽离：AGENTS.md §12 单文件 ≤ 800 行硬线；BlackBoxSyncService 长期越界，
 * 这些纯游标助手自洽且零依赖服务态，最适合先行下切。
 */
import { compareLwwTimestamp } from '../utils/timestamp-order';
import { isValidUUID } from '../utils/validation';

export function blackBoxSyncCursorKey(ownerUserId: string): string {
  return `black_box_last_sync_time:${ownerUserId}`;
}

export function blackBoxCursorQuarantineKey(ownerUserId: string, quarantineId: string): string {
  return 'black_box_cursor_quarantine:' + ownerUserId + ':' + quarantineId;
}

export function blackBoxCursorGenerationKey(ownerUserId: string): string {
  return 'black_box_cursor_generation:' + ownerUserId;
}

export function readBlackBoxCursorGeneration(record: unknown, key: string): string | null {
  if (record === undefined) return null;
  if (record && typeof record === 'object' && !Array.isArray(record)) {
    const row = record as Record<string, unknown>;
    if (row['key'] === key && Object.keys(row).length === 2 && isBlackBoxCursorGeneration(row['value'])) {
      return row['value'];
    }
  }
  throw new Error('Black Box cursor generation record is invalid');
}

export function isBlackBoxCursorGeneration(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const colon = value.indexOf(':');
  return /^(sync|apply|rollback)$/.test(value.slice(0, colon)) && colon > 0 && isValidUUID(value.slice(colon + 1));
}

export interface BlackBoxSyncCursor {
  updatedAt: string;
  id: string;
}

export interface BlackBoxCursorRewind {
  expected: BlackBoxSyncCursor;
  expectedGeneration: string | null;
  isCurrent: () => boolean;
}

export function parseBlackBoxCursorRecord(value: unknown, key: string): BlackBoxSyncCursor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || !Object.hasOwn(record, 'key')
    || !Object.hasOwn(record, 'value') || record['key'] !== key) return null;
  return parseStoredSyncCursor(record['value']);
}
export function parseStoredSyncCursor(value: unknown): BlackBoxSyncCursor | null {
  if (typeof value === 'string' && value) {
    const legacy = { updatedAt: value, id: '' };
    return isValidBlackBoxCursor(legacy) ? legacy : null;
  }
  if (value && typeof value === 'object') {
    const record = value as { updatedAt?: unknown; id?: unknown };
    if (Object.keys(record).length === 2
      && Object.hasOwn(record, 'updatedAt') && Object.hasOwn(record, 'id')
      && typeof record.updatedAt === 'string' && typeof record.id === 'string') {
      const cursor = { updatedAt: record.updatedAt, id: record.id };
      return isValidBlackBoxCursor(cursor) ? cursor : null;
    }
  }
  return null;
}

export function compareBlackBoxCursor(left: BlackBoxSyncCursor, right: BlackBoxSyncCursor): number {
  const timeOrder = compareLwwTimestamp(left.updatedAt, right.updatedAt);
  if (timeOrder !== 0) return timeOrder;
  return left.id.localeCompare(right.id);
}

export function isValidBlackBoxCursor(cursor: BlackBoxSyncCursor): boolean {
  const updatedAtMs = Date.parse(cursor.updatedAt);
  return Number.isFinite(updatedAtMs) && (!cursor.id || isValidUUID(cursor.id));
}

export function createSafeBlackBoxKeysetFilter(cursor: BlackBoxSyncCursor): string | null {
  if (!cursor.id || !isValidBlackBoxCursor(cursor)) return null;
  return `updated_at.gt.${cursor.updatedAt},and(updated_at.eq.${cursor.updatedAt},id.gt.${cursor.id})`;
}

type BlackBoxCursorRow = Record<string, unknown> & {
  id: string;
  updated_at: string;
};

export function isBlackBoxCursorRow(row: Record<string, unknown> | undefined): row is BlackBoxCursorRow {
  return typeof row?.['id'] === 'string'
    && isValidUUID(row['id'])
    && typeof row['updated_at'] === 'string'
    && Number.isFinite(Date.parse(row['updated_at']));
}

export function isValidBlackBoxDeltaPage(
  rows: Record<string, unknown>[],
  requestedCursor: BlackBoxSyncCursor,
  expectedOwner: string,
  upperWatermark: string | null,
): rows is BlackBoxCursorRow[] {
  // A corrupt persisted cursor is already handled by the query's full-window fallback.
  let previous = isValidBlackBoxCursor(requestedCursor) ? requestedCursor : null;
  for (const row of rows) {
    if (!isBlackBoxCursorRow(row) || row['user_id'] !== expectedOwner) return false;
    const cursor = { updatedAt: row.updated_at, id: row.id };
    if (previous) {
      const order = previous.id
        ? compareBlackBoxCursor(cursor, previous)
        : compareLwwTimestamp(cursor.updatedAt, previous.updatedAt);
      if (order <= 0) return false;
    }
    previous = cursor;
  }
  return upperWatermark === null || rows.length === 0
    || compareLwwTimestamp(previous?.updatedAt, upperWatermark) <= 0;
}
