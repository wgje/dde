
import { ExportConnectionIdentityVersionError } from '../../services/disaster-backup.service';
import type { RawEvidenceRead } from '../../services/data-safety-export-evidence';

/** Owner/fence used only by isolated development previews; never a real account identity. */
export const DEMO_EXPORT_OWNER = 'preview-owner';
export const DEMO_EXPORT_FENCE = 'preview-fence';

export const DEMO_RAW_EVIDENCE_WARNING = '原始证据已导出；不可直接恢复';
export const DEMO_RAW_EVIDENCE_WARNING_BODY = '连接 identityVersion 无法校验，已保留原始项目、任务、连接与本地队列证据。';
export const DEMO_EXPORT_FAILURE_TEXT = '完整恢复包导出失败';
export const DEMO_EXPORT_FAILURE_BODY = '本地队列与核对记录仍保留，请重试并检查浏览器存储。';
export const DEMO_DEVICE_ORIGINAL_CONFIRM = '设备原件可能含其他账号数据，仅供检查，不能直接恢复。是否导出？';
export const DEMO_DEVICE_ORIGINAL_NONE = '没有可导出的异常原件';

/**
 * The four adapter outcomes a preview can drive:
 * - safe: strict export succeeds with an in-memory blob.
 * - identity: strict throws the typed identity error, raw evidence is readable.
 * - failure: strict throws a non-identity error; the adapter rethrows before any evidence read.
 * - evidence-failure: typed identity error, then the raw evidence read itself fails.
 */
export type DemoRawExportMode = 'safe' | 'identity' | 'failure' | 'evidence-failure';
export type DemoDeviceOriginalMode = 'original' | 'none' | 'fence-change' | 'failure' | 'busy';

/** Result-state links append `-result`; the timing of the failure is unchanged. */
const RESULT_SUFFIX = '-result';

export function isDemoRawExportResultState(state: string): boolean {
  return state.endsWith(RESULT_SUFFIX);
}

export function demoRawExportMode(state: string): DemoRawExportMode {
  const base = state.endsWith(RESULT_SUFFIX) ? state.slice(0, -RESULT_SUFFIX.length) : state;
  if (base.startsWith('device-original')) return 'safe';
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
