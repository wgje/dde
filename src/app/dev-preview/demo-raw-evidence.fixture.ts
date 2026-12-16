
import { ExportConnectionIdentityVersionError } from '../../services/disaster-backup.service';
import type { RawEvidenceRead } from '../../services/data-safety-export-evidence';
import {
  createRetryQueueRawInspectError,
  RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE,
  type RetryQueueRawEvidencePackage,
  type RetryQueueRawInspectReason,
} from '../../services/retry-queue-raw-evidence';

/** Owner/fence used only by isolated development previews; never a real account identity. */
export const DEMO_EXPORT_OWNER = 'preview-owner';
export const DEMO_EXPORT_FENCE = 'preview-fence';

export const DEMO_RAW_EVIDENCE_WARNING = '原始证据已导出；不可直接恢复';
export const DEMO_RAW_EVIDENCE_WARNING_BODY = '连接 identityVersion 无法校验，已保留原始项目、任务、连接与本地队列证据。';
export const DEMO_EXPORT_FAILURE_TEXT = '完整恢复包导出失败';
export const DEMO_EXPORT_FAILURE_BODY = '本地队列与核对记录仍保留，请重试并检查浏览器存储。';
export const DEMO_RETRY_QUEUE_RAW_WARNING = '原始证据已导出（读取不完整）';
export const DEMO_RETRY_QUEUE_RAW_WARNING_BODY = '仅供检查，不能直接恢复。';
export const DEMO_DEVICE_ORIGINAL_CONFIRM = '设备原件可能含其他账号数据，仅供检查，不能直接恢复。是否导出？';
export const DEMO_DEVICE_ORIGINAL_NONE = '没有可导出的异常原件';

/**
 * The adapter outcomes a preview can drive:
 * - safe: strict export succeeds with an in-memory blob.
 * - identity: strict throws the typed identity error, raw evidence is readable.
 * - failure: strict throws a non-identity error; the adapter rethrows before any evidence read.
 * - evidence-failure: typed identity error, then the raw evidence read itself fails.
 * - retry-inspect: strict recovery fails on unreadable RetryQueue disk state, then
 *   the inspect-only raw evidence path succeeds with partial coverage.
 */
export type DemoRawExportMode = 'safe' | 'identity' | 'failure' | 'evidence-failure' | 'retry-inspect';
export type DemoDeviceOriginalMode = 'original' | 'none' | 'fence-change' | 'failure' | 'busy';

/** Result-state links append `-result`; the timing of the failure is unchanged. */
const RESULT_SUFFIX = '-result';

export function isDemoRawExportResultState(state: string): boolean {
  return state.endsWith(RESULT_SUFFIX);
}

export function demoRawExportMode(state: string): DemoRawExportMode {
  const base = state.endsWith(RESULT_SUFFIX) ? state.slice(0, -RESULT_SUFFIX.length) : state;
  if (base.startsWith('device-original')) return 'safe';
  if (base.endsWith('retry-inspect') || base.endsWith('raw-inspect')) return 'retry-inspect';
  if (base.endsWith('identity')) return 'identity';
  if (base.endsWith('evidence-failure')) return 'evidence-failure';
  if (base.endsWith('failure')) return 'failure';
  return 'safe';
}

/**
 * Only seeds the visible outcome. It never throws, downloads, or reads storage; a real
 * click on a result link still runs the production export path from the same fixture.
 */
export function demoDeviceOriginalMode(state: string): DemoDeviceOriginalMode {
  const base = state.endsWith(RESULT_SUFFIX) ? state.slice(0, -RESULT_SUFFIX.length) : state;
  if (base === 'device-original-none') return 'none';
  if (base === 'device-original-fence-change') return 'fence-change';
  if (base === 'device-original-failure') return 'failure';
  if (base === 'device-original-busy') return 'busy';
  return 'original';
}

export function demoDeviceOriginalResultMessage(state: string): string | null {
  if (!state.endsWith(RESULT_SUFFIX) || !state.startsWith('device-original')) return null;
  const mode = demoDeviceOriginalMode(state);
  if (mode === 'none') return DEMO_DEVICE_ORIGINAL_NONE;
  if (mode === 'failure') return '设备原件导出失败：演示：原件读取失败';
  if (mode === 'busy') return '设备原件正在读取；请稍候。';
  if (mode === 'fence-change') return '设备原件导出失败：身份已变化';
  return '设备原件已导出：演示仅生成内存原件。';
}

export function demoRawExportResultMessage(state: string): string | null {
  if (!isDemoRawExportResultState(state)) return null;
  const mode = demoRawExportMode(state);
  if (mode === 'retry-inspect') {
    return `${DEMO_RETRY_QUEUE_RAW_WARNING} ${DEMO_RETRY_QUEUE_RAW_WARNING_BODY}`.trim();
  }
  if (mode === 'identity') return `${DEMO_RAW_EVIDENCE_WARNING} ${DEMO_RAW_EVIDENCE_WARNING_BODY}`.trim();
  if (mode === 'failure' || mode === 'evidence-failure') return `${DEMO_EXPORT_FAILURE_TEXT} ${DEMO_EXPORT_FAILURE_BODY}`.trim();
  return '完整恢复包已导出 待核对记录、冲突证据与本地恢复材料已包含。';
}

/** Settings uses alert() with its own wording (`安全包导出失败：…`), not the toast text. */
export function demoSettingsSafetyResultMessage(state: string): string | null {
  if (!isDemoRawExportResultState(state)) return null;
  const mode = demoRawExportMode(state);
  if (mode === 'identity') return `${DEMO_RAW_EVIDENCE_WARNING}。${DEMO_RAW_EVIDENCE_WARNING_BODY}`.trim();
  if (mode === 'failure') return '安全包导出失败：演示：本地队列读取失败';
  if (mode === 'evidence-failure') return '安全包导出失败：演示：原始证据读取失败';
  return '安全包已导出：演示仅生成内存包。';
}

export function demoStrictExportFailure(mode: DemoRawExportMode): Error | null {
  if (mode === 'retry-inspect') {
    return createRetryQueueRawInspectError(RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE);
  }
  if (mode === 'identity' || mode === 'evidence-failure') {
    return new ExportConnectionIdentityVersionError('preview-project', 'preview-connection', 'preview');
  }
  return mode === 'failure' ? new Error('演示：本地队列读取失败') : null;
}

/** Strict-mode value; a synthetic blob that never contains user data. */
export function demoMemoryRecoveryBlob(): { blob: Blob; deferredCloudUserState: boolean } {
  return {
    blob: new Blob(
      [JSON.stringify({ preview: true, note: 'development preview memory fixture; no user data' })],
      { type: 'application/json' },
    ),
    deferredCloudUserState: false,
  };
}


/** Non-restorable raw RetryQueue evidence with deliberately incomplete disk coverage. */
export function demoRetryQueueRawEvidence(
  ownerUserId: string,
  reason: RetryQueueRawInspectReason = 'retry-queue-disk-read-unavailable',
): RetryQueueRawEvidencePackage {
  const now = new Date().toISOString();
  return {
    schemaVersion: 2,
    exportKind: 'retry-queue-raw-evidence',
    restorable: false,
    selection: 'none',
    ownerUserId,
    exportedAt: now,
    reason,
    sources: {
      indexedDB: {
        source: 'indexedDB',
        readStatus: 'read-error',
        ownerStatus: 'unverified',
        items: [],
        itemCount: 0,
        ownerItemCount: 0,
        foreignItemCount: 0,
        unknownOwnerItemCount: 0,
        unsupportedItemCount: 0,
        rawTextIncluded: false,
      },
      localStorage: {
        source: 'localStorage',
        readStatus: 'parsed',
        ownerStatus: 'owner-proven',
        items: [],
        itemCount: 0,
        ownerItemCount: 0,
        foreignItemCount: 0,
        unknownOwnerItemCount: 0,
        unsupportedItemCount: 0,
        rawTextIncluded: false,
      },
      memory: {
        schemaVersion: 1,
        source: 'memory',
        readStatus: 'unavailable',
        ownerStatus: 'unverified',
        ownerUserId,
        restorable: false,
        selection: 'none',
        independentSource: true,
        encoding: 'lossless-tagged-json-v1',
        itemCount: null,
        ownerItemCount: null,
        foreignItemCount: null,
        unknownOwnerItemCount: null,
        byteLength: null,
        rawTextIncluded: false,
        rawJson: null,
        rawDigest: null,
        preservationFailure: null,
      },
    },
    fences: {
      localStorage: {
        source: 'localStorage',
        readStatus: 'missing',
        ownerStatus: 'unverified',
        fence: null,
        rawTextIncluded: false,
      },
      sessionStorage: {
        source: 'sessionStorage',
        readStatus: 'missing',
        ownerStatus: 'unverified',
        fence: null,
        rawTextIncluded: false,
      },
      coverage: {
        bothStoragesRead: true,
        ownerScoped: true,
        present: false,
        orphanStatus: 'matched',
        divergence: {
          state: 'none',
          localRecordedAt: null,
          sessionRecordedAt: null,
        },
        state: 'clear',
        foreignFenceCount: 0,
      },
    },
    coverage: {
      ownerScoped: true,
      bothSourcesRead: false,
      memory: {
        source: 'memory',
        status: 'unavailable',
        ownerScoped: false,
        complete: false,
        restorable: false,
        mergedIntoRestorableQueue: false,
        itemCount: null,
        ownerItemCount: null,
        memoryOnlyItemCount: null,
        conflictCount: null,
        unprovableItemCount: null,
        fullRecoveryEligible: false,
        preservationFailure: null,
      },
    },
  };
}

/** Complete non-restorable raw evidence shape with no storage or network reads. */
export function demoRawEvidenceRead(ownerUserId: string): RawEvidenceRead {
  const now = new Date().toISOString();
  return {
    source: { projects: [], tasks: [], connections: [], syncCursors: [], meta: null },
    localState: {
      offlineSnapshot: { localStorage: null, indexedDb: null, pendingWrites: [] },
      projectCursors: [],
      storeMeta: null,
      consistency: 'UNVERIFIED',
      readWindow: {
        startedAt: now,
        finishedAt: now,
        snapshotSource: 'none',
        cursorSource: 'none',
        note: 'Development preview fixture; no IndexedDB or localStorage was read.',
      },
      coverage: {
        localStorageSnapshot: false,
        indexedDbSnapshot: false,
        cursorStoreRead: false,
        storeMeta: false,
        pendingWrites: false,
        cursors: { expectedProjectIds: [], foundProjectIds: [], missingProjectIds: [] },
      },
      ownerUserId,
    },
  };
}

/** Mirrors the production anchor download while staying usable from preview specs. */
export function downloadDemoBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
