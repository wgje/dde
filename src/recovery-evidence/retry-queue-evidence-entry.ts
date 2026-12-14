import { environment } from '../environments/environment';
import {
  readRetryQueueRawEvidence,
  type RetryQueueRawEvidencePackage,
  type RetryQueueRawSourceEvidence,
} from '../services/retry-queue-raw-evidence';
import { verifyRecoveryOwner, type RecoveryAuthResult } from './retry-queue-evidence-auth';
import { dispatchRecoveryEvidenceDownload } from './retry-queue-evidence-download';

export const RECOVERY_EVIDENCE_READ_TIMEOUT_MS = 10_000;
const RECOVERY_READ_TIMEOUT_ERROR_NAME = 'RecoveryEvidenceReadTimeoutError';

export interface RecoveryEvidenceDeps {
  readonly verifyOwner: () => Promise<RecoveryAuthResult>;
  readonly readEvidence: (ownerUserId: string) => Promise<RetryQueueRawEvidencePackage>;
  readonly download: (evidence: RetryQueueRawEvidencePackage) => void;
}

export type RecoveryEvidencePreviewState = 'before' | 'result';

export interface RecoveryEvidenceOptions {
  readonly preview?: boolean;
  readonly previewState?: RecoveryEvidencePreviewState;
  readonly root?: HTMLElement;
  readonly deps?: Partial<RecoveryEvidenceDeps>;
  readonly search?: string;
  readonly readTimeoutMs?: number;
}

interface RecoveryEvidenceUi {
  readonly status: HTMLElement;
  readonly authValue: HTMLElement;
  readonly idbValue: HTMLElement;
  readonly localStorageValue: HTMLElement;
  readonly coverageValue: HTMLElement;
  readonly notice: HTMLElement;
  readonly previewBadge: HTMLElement;
  readonly exportButton: HTMLButtonElement;
}

const STYLE_ID = 'nanoflow-recovery-evidence-style';

const STYLE_TEXT = `
:root { color-scheme: light; }
html, body { min-height: 100%; }
body {
  margin: 0;
  background: #f4eee3;
  color: #2d2822;
  font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}
.recovery-evidence {
  box-sizing: border-box;
  width: 100%;
  max-width: 720px;
  margin: 0 auto;
  padding: 48px 24px 64px;
}

.recovery-evidence h1 {
  margin: 0;
  font-family: "Songti SC", "Noto Serif SC", Georgia, serif;
  font-size: clamp(30px, 6vw, 42px);
  font-weight: 600;
  letter-spacing: 0.04em;
}

.recovery-evidence__rule {
  height: 1px;
  margin: 28px 0 24px;
  background: #d8cdbc;
  border: 0;
}
.recovery-evidence__status {
  min-height: 24px;
  margin: 0 0 20px;
  color: #6d6257;
  font-size: 14px;
  line-height: 1.6;
}
.recovery-evidence__status[data-tone="ok"] { color: #4d5f45; }
.recovery-evidence__status[data-tone="warn"] { color: #8a5a2b; }
.recovery-evidence__status[data-tone="error"] { color: #8a3f35; }
.recovery-evidence__badge {
  display: inline-block;
  margin-left: 8px;
  padding: 2px 8px;
  border: 1px solid #c9bca9;
  border-radius: 999px;
  color: #7b6a57;
  font-size: 11px;
  letter-spacing: 0.06em;
}
.recovery-evidence__badge[hidden] { display: none; }
.recovery-evidence__metrics {
  display: grid;
  gap: 0;
  margin: 0;
  border-top: 1px solid #d8cdbc;
}
.recovery-evidence__row {
  display: grid;
  grid-template-columns: minmax(96px, 132px) 1fr;
  gap: 16px;
  padding: 14px 0;
  border-bottom: 1px solid #ded4c5;
}
.recovery-evidence__row dt {
  color: #8a7560;
  font-size: 12px;
  letter-spacing: 0.08em;
}
.recovery-evidence__row dd {
  margin: 0;
  color: #3a332b;
  font-size: 14px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.recovery-evidence__notice {
  margin: 20px 0 0;
  padding: 12px 14px;
  border-left: 2px solid #a46a3f;
  background: #efe5d6;
  color: #5a4635;
  font-size: 13px;
  line-height: 1.7;
}
.recovery-evidence__actions {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-top: 28px;
}
.recovery-evidence__button {
  appearance: none;
  border: 1px solid #7a4d33;
  border-radius: 999px;
  background: #7a4d33;
  color: #fffaf3;
  padding: 11px 22px;
  font: inherit;
  font-size: 14px;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition: background-color 160ms ease, opacity 160ms ease;
}
.recovery-evidence__button:hover:not(:disabled) { background: #67402b; }
.recovery-evidence__button:focus-visible { outline: 2px solid #b98863; outline-offset: 3px; }
.recovery-evidence__button:disabled { cursor: default; opacity: 0.42; }
.recovery-evidence__footnote {
  margin: 26px 0 0;
  color: #8a7d6d;
  font-size: 12px;
  line-height: 1.7;
}
@media (max-width: 480px) {
  .recovery-evidence { padding: 32px 18px 48px; }
  .recovery-evidence__row { grid-template-columns: 1fr; gap: 4px; }
  .recovery-evidence__actions { align-items: flex-start; flex-direction: column; }
}
`;

export function isRecoveryEvidencePreview(search: string): boolean {
  const value = new URLSearchParams(search).get('preview');
  return value === 'fixture' || value === 'fixture-before' || value === 'fixture-result';
}

export function resolveRecoveryEvidencePreviewState(search: string): RecoveryEvidencePreviewState {
  const params = new URLSearchParams(search);
  return params.get('state') === 'result' || params.get('preview') === 'fixture-result'
    ? 'result'
    : 'before';
}

function ensureStyle(documentRef: Document): void {
  if (documentRef.getElementById(STYLE_ID)) return;
  const style = documentRef.createElement('style');
  style.id = STYLE_ID;
  style.textContent = STYLE_TEXT;
  (documentRef.head ?? documentRef.documentElement).appendChild(style);
}

function createTextElement<K extends keyof HTMLElementTagNameMap>(
  documentRef: Document,
  tag: K,
  className: string,
  text: string,
): HTMLElementTagNameMap[K] {
  const element = documentRef.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function createMetricRow(documentRef: Document, label: string): { row: HTMLElement; value: HTMLElement } {
  const row = documentRef.createElement('div');
  row.className = 'recovery-evidence__row';
  const term = createTextElement(documentRef, 'dt', '', label);
  const value = createTextElement(documentRef, 'dd', '', '');
  row.append(term, value);
  return { row, value };
}

function createUi(root: HTMLElement): RecoveryEvidenceUi {
  const documentRef = root.ownerDocument;
  ensureStyle(documentRef);

  const container = documentRef.createElement('section');
  container.className = 'recovery-evidence';
  container.dataset['testid'] = 'recovery-evidence';

  const title = createTextElement(documentRef, 'h1', '', '恢复证据');
  const rule = documentRef.createElement('hr');
  rule.className = 'recovery-evidence__rule';

  const statusLine = documentRef.createElement('p');
  statusLine.className = 'recovery-evidence__status';
  statusLine.dataset['testid'] = 'recovery-evidence-status';
  statusLine.dataset['tone'] = 'pending';
  statusLine.setAttribute('role', 'status');
  statusLine.setAttribute('aria-live', 'polite');

  const previewBadge = createTextElement(documentRef, 'span', 'recovery-evidence__badge', '示例');
  previewBadge.dataset['testid'] = 'recovery-evidence-preview-badge';
  previewBadge.hidden = true;

  const metrics = documentRef.createElement('dl');
  metrics.className = 'recovery-evidence__metrics';
  const authRow = createMetricRow(documentRef, '认证');
  const idbRow = createMetricRow(documentRef, 'IndexedDB');
  const localStorageRow = createMetricRow(documentRef, 'localStorage');
  const coverageRow = createMetricRow(documentRef, '覆盖');
  authRow.value.dataset['testid'] = 'recovery-evidence-auth';
  idbRow.value.dataset['testid'] = 'recovery-evidence-idb';
  localStorageRow.value.dataset['testid'] = 'recovery-evidence-localstorage';
  coverageRow.value.dataset['testid'] = 'recovery-evidence-coverage';
  metrics.append(authRow.row, idbRow.row, localStorageRow.row, coverageRow.row);

  const notice = createTextElement(documentRef, 'p', 'recovery-evidence__notice', '');
  notice.dataset['testid'] = 'recovery-evidence-notice';
  notice.hidden = true;

  const actions = documentRef.createElement('div');
  actions.className = 'recovery-evidence__actions';
  const exportButton = createTextElement(documentRef, 'button', 'recovery-evidence__button', '导出原始证据');
  exportButton.type = 'button';
  exportButton.disabled = true;
  exportButton.dataset['testid'] = 'recovery-evidence-export';
  actions.appendChild(exportButton);

  const footnote = createTextElement(
    documentRef,
    'p',
    'recovery-evidence__footnote',
    '仅供检查，不能直接恢复。文件包含本地队列内容，请妥善保存。',
  );

  statusLine.append(documentRef.createTextNode('正在准备…'));
  statusLine.append(previewBadge);
  container.append(title, rule, statusLine, metrics, notice, actions, footnote);
  root.replaceChildren(container);

  return {
    status: statusLine,
    authValue: authRow.value,
    idbValue: idbRow.value,
    localStorageValue: localStorageRow.value,
    coverageValue: coverageRow.value,
    notice,
    previewBadge,
    exportButton,
  };
}

function setStatus(ui: RecoveryEvidenceUi, text: string, tone: 'pending' | 'ok' | 'warn' | 'error'): void {
  const badge = ui.previewBadge;
  ui.status.textContent = text;
  ui.status.dataset['tone'] = tone;
  ui.status.append(badge);
}

function setNotice(ui: RecoveryEvidenceUi, text: string | null): void {
  ui.notice.textContent = text ?? '';
  ui.notice.hidden = !text;
}

function sourceSummary(source: RetryQueueRawSourceEvidence): string {
  const readLabels: Record<RetryQueueRawSourceEvidence['readStatus'], string> = {
    parsed: '已解析',
    partial: '部分',
    missing: '缺失',
    malformed: '格式错误',
    'read-error': '读取失败',
    'store-missing': '存储缺失',
  };
  const ownerLabels: Record<RetryQueueRawSourceEvidence['ownerStatus'], string> = {
    'owner-proven': '归属已确认',
    mixed: '混合归属',
    unverified: '归属未验证',
  };
  return `${readLabels[source.readStatus]} · ${ownerLabels[source.ownerStatus]} · ${source.itemCount} 条（本账号 ${source.ownerItemCount}）`;
}

export function isEvidenceIncomplete(evidence: RetryQueueRawEvidencePackage): boolean {
  return !evidence.coverage.bothSourcesRead
    || !evidence.coverage.ownerScoped
    || Object.values(evidence.sources).some(source => source.readStatus !== 'parsed'
      || source.ownerStatus !== 'owner-proven');
}

function coverageSummary(evidence: RetryQueueRawEvidencePackage): string {
  return isEvidenceIncomplete(evidence) ? '不完整 · 仅检查' : '完整';
}

function noticeFor(evidence: RetryQueueRawEvidencePackage): string | null {
  if (!isEvidenceIncomplete(evidence)) return null;
  return '读取不完整：部分条目无法归属或解析。导出件已标注 partial，不会自动选择任何一侧。';
}

function renderEvidence(ui: RecoveryEvidenceUi, evidence: RetryQueueRawEvidencePackage): boolean {
  ui.idbValue.textContent = sourceSummary(evidence.sources.indexedDB);
  ui.localStorageValue.textContent = sourceSummary(evidence.sources.localStorage);
  ui.coverageValue.textContent = coverageSummary(evidence);
  setNotice(ui, noticeFor(evidence));
  return isEvidenceIncomplete(evidence);
}

function previewEvidence(): RetryQueueRawEvidencePackage {
  const source = (
    name: RetryQueueRawSourceEvidence['source'],
    readStatus: RetryQueueRawSourceEvidence['readStatus'],
    ownerStatus: RetryQueueRawSourceEvidence['ownerStatus'],
    itemCount: number,
    ownerItemCount: number,
  ): RetryQueueRawSourceEvidence => ({
    source: name,
    readStatus,
    ownerStatus,
    items: [],
    itemCount,
    ownerItemCount,
    foreignItemCount: 0,
    unknownOwnerItemCount: 0,
    unsupportedItemCount: 0,
    rawTextIncluded: false,
  });
  return {
    schemaVersion: 1,
    exportKind: 'retry-queue-raw-evidence',
    restorable: false,
    selection: 'none',
    ownerUserId: 'preview-owner',
    exportedAt: '2026-01-01T00:00:00.000Z',
    reason: 'retry-queue-export-divergence',
    sources: {
      indexedDB: source('indexedDB', 'partial', 'mixed', 2, 1),
      localStorage: source('localStorage', 'parsed', 'owner-proven', 1, 1),
    },
    coverage: { ownerScoped: false, bothSourcesRead: false },
  };
}

function createDefaultDeps(): RecoveryEvidenceDeps {
  return {
    verifyOwner: () => verifyRecoveryOwner({
      supabaseUrl: environment.supabaseUrl,
      expectedSupabaseUrl: environment.supabaseUrl,
      supabaseAnonKey: environment.supabaseAnonKey,
    }),
    readEvidence: ownerUserId => readRetryQueueRawEvidence({ ownerUserId }),
    download: evidence => dispatchRecoveryEvidenceDownload(evidence),
  };
}

function createReadTimeoutError(): Error {
  const error = new Error('Recovery evidence read timed out');
  error.name = RECOVERY_READ_TIMEOUT_ERROR_NAME;
  return error;
}

async function raceReadTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(createReadTimeoutError()), Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function isReadTimeout(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === RECOVERY_READ_TIMEOUT_ERROR_NAME;
}
function renderPreviewState(ui: RecoveryEvidenceUi, state: RecoveryEvidencePreviewState): void {
  ui.previewBadge.hidden = false;
  ui.exportButton.textContent = '示例模式不导出';
  ui.exportButton.disabled = true;

  if (state === 'result') {
    const evidence = previewEvidence();
    ui.authValue.textContent = '已确认';
    renderEvidence(ui, evidence);
    setStatus(ui, '示例模式 · 结果态', 'warn');
    const partial = noticeFor(evidence);
    setNotice(ui, `示例模式：结果仅展示，不下载。${partial ? ` ${partial}` : ''}`);
    return;
  }

  ui.authValue.textContent = '未读取';
  ui.idbValue.textContent = '未读取';
  ui.localStorageValue.textContent = '未读取';
  ui.coverageValue.textContent = '未读取';
  setStatus(ui, '示例模式 · 读取前', 'pending');
  setNotice(ui, '示例模式：纯合成数据；不会读取真实会话、本地队列或网络。');
}

async function runRealRecovery(
  ui: RecoveryEvidenceUi,
  deps: RecoveryEvidenceDeps,
  readTimeoutMs: number,
): Promise<void> {
  setStatus(ui, '正在确认登录…', 'pending');
  let auth: RecoveryAuthResult;
  try {
    auth = await deps.verifyOwner();
  } catch {
    auth = { ok: false, code: 'network', message: '账号校验失败，未读取本地队列。' };
  }
  if (!auth.ok) {
    ui.authValue.textContent = '未确认';
    setStatus(ui, auth.message, 'error');
    return;
  }
  if (!auth.isCurrent()) {
    ui.authValue.textContent = '未确认';
    setStatus(ui, '登录会话在读取前已变化，已停止读取。', 'error');
    return;
  }

  ui.authValue.textContent = '已确认';
  setStatus(ui, '正在读取两处本地队列…', 'pending');

  let evidence: RetryQueueRawEvidencePackage;
  try {
    evidence = await raceReadTimeout(
      Promise.resolve().then(() => deps.readEvidence(auth.ownerUserId)),
      readTimeoutMs,
    );
  } catch (error) {
    setStatus(
      ui,
      isReadTimeout(error)
        ? '读取超时：未生成导出文件。'
        : '读取失败：本地存储不可用或超时。未生成导出文件。',
      'error',
    );
    return;
  }
  if (!auth.isCurrent()) {
    setStatus(ui, '登录会话在读取期间已变化，已停止读取与导出。', 'error');
    return;
  }

  const incomplete = renderEvidence(ui, evidence);
  let exported = false;
  ui.exportButton.disabled = false;
  ui.exportButton.textContent = '导出原始证据';
  ui.exportButton.addEventListener('click', () => {
    if (!auth.isCurrent()) {
      setStatus(ui, '登录会话已变化，已停止导出。', 'error');
      ui.exportButton.disabled = true;
      return;
    }
    try {
      deps.download(evidence);
      exported = true;
      setStatus(ui, '已发起下载；文件仅用于检查，不能直接恢复。', 'ok');
    } catch {
      setStatus(ui, '导出失败：浏览器未能创建下载文件。', 'error');
    }
    ui.exportButton.disabled = exported;
    if (exported) ui.exportButton.textContent = '已发起下载';
  });
  setStatus(
    ui,
    incomplete ? '读取完成；覆盖不完整，等待显式导出。' : '读取完成，等待显式导出。',
    'ok',
  );
}

export async function runRecoveryEvidenceEntry(options: RecoveryEvidenceOptions = {}): Promise<void> {
  const documentRef = options.root?.ownerDocument
    ?? (typeof document !== 'undefined' ? document : null);
  if (!documentRef) throw new Error('Recovery evidence requires a document');

  const root = options.root
    ?? documentRef.getElementById('recovery-evidence-root')
    ?? documentRef.body;
  const preview = options.preview
    ?? isRecoveryEvidencePreview(options.search ?? globalThis.location?.search ?? '');
  const deps: RecoveryEvidenceDeps = { ...createDefaultDeps(), ...options.deps };
  const ui = createUi(root);

  if (preview) {
    renderPreviewState(ui, options.previewState ?? 'before');
    return;
  }
  await runRealRecovery(ui, deps, options.readTimeoutMs ?? RECOVERY_EVIDENCE_READ_TIMEOUT_MS);
}
export function startRecoveryEvidenceEntry(): void {
  if (typeof document === 'undefined') return;
  const root = document.getElementById('recovery-evidence-root') ?? document.body;
  const search = typeof globalThis.location !== 'undefined' ? globalThis.location.search : '';
  void runRecoveryEvidenceEntry({
    root,
    preview: isRecoveryEvidencePreview(search),
    previewState: resolveRecoveryEvidencePreviewState(search),
  }).catch(() => {
    root.textContent = '恢复证据加载失败。';
  });
}