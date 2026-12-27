import { serveWithSentry, withSentryFailure } from '../_shared/edge-sentry.ts';
import {
  buildWidgetClientCapabilitiesPatch,
  consumeWidgetRateLimit,
  createServiceRoleClient,
  evaluateWidgetCapabilities,
  extractWidgetPushSupport,
  extractWidgetClientVersion,
  getClientIp,
  getCorsHeaders,
  getBearerToken,
  hasServiceRoleConfig,
  isWidgetRequestBodyTooLargeError,
  jsonResponse,
  loadWidgetSummaryConfig,
  logWidgetEvent,
  mergeJsonObjects,
  normalizeWidgetPlatform,
  parseWidgetToken,
  readWidgetRequestText,
  redactId,
  serviceNotConfiguredPayload,
  sha256Hex,
  toPublicWidgetCapabilities,
  type WidgetPlatform,
  withPrivateNoStoreHeaders,
} from '../_shared/widget-common.ts';
import {
  buildSummaryVersion,
  buildSummaryVersionCursor,
  isSummaryVersionRegressed,
} from './summary-version.ts';

interface WidgetDeviceRow {
  id: string;
  installation_id: string;
  user_id: string;
  secret_hash: string;
  token_hash: string | null;
  push_token: string | null;
  capabilities: Record<string, unknown> | null;
  binding_generation: number;
  revoked_at: string | null;
  expires_at: string;
}

interface WidgetSummaryRequest {
  clientSchemaVersion?: number;
  clientVersion?: string;
  supportsPush?: boolean;
  pushToken?: string;
  lastKnownSummaryVersion?: string;
  focusSessionId?: string;
  focusSessionListAfter?: string | null;
  instanceId?: string;
  hostInstanceId?: string;
  platform?: WidgetPlatform;
}

interface FocusTaskSlotLike {
  taskId: string | null;
  sourceProjectId: string | null;
  inlineTitle: string | null;
  estimatedMinutes: number | null;
  waitMinutes?: number | null;
  waitStartedAt?: string | null;
  waitEndAt?: string | null;
  focusStatus?: string;
  // Internal provenance, never accepted from or serialized to the API.
  focusAuthorityAmbiguous?: boolean;
  isMaster?: boolean;
  isMain?: boolean;
}

interface FocusSessionStateLike {
  isActive?: boolean;
  commandCenterOrderIds?: string[];
  commandCenterTasks?: FocusTaskSlotLike[];
  comboSelectTasks?: FocusTaskSlotLike[];
  backupTasks?: FocusTaskSlotLike[];
}

interface DockEntryLike {
  taskId?: string | null;
  title?: string | null;
  sourceProjectId?: string | null;
  expectedMinutes?: number | null;
  waitMinutes?: number | null;
  waitStartedAt?: string | null;
  waitEndAt?: string | null;
  status?: string;
  isMain?: boolean;
  lane?: string;
  sourceKind?: string;
  dockedOrder?: number;
  manualOrder?: number | null;
}

interface DockSessionSnapshotLike {
  mainTaskId?: string | null;
  comboSelectIds?: string[];
  backupIds?: string[];
  focusSessionId?: string;
}

interface DockSnapshotLike {
  version?: number;
  focusMode?: boolean;
  session?: DockSessionSnapshotLike;
  entries?: DockEntryLike[];
  focusSessionState?: FocusSessionStateLike | null;
}

interface FocusSessionRow {
  id: string;
  updated_at: string;
  session_state: FocusSessionStateLike | null;
}

interface TaskRow {
  id: string;
  title: string | null;
  project_id: string;
  updated_at: string;
}

interface ProjectRow {
  id: string;
  title: string | null;
  updated_at: string | null;
}

interface ProjectIdRow {
  id: string;
}

interface WidgetSummaryRowsResult<Row> {
  data: Row[] | null;
  error: unknown | null;
}

interface BlackBoxRow {
  id: string;
  date: string | null;
  project_id: string | null;
  content: string | null;
  is_read: boolean | null;
  created_at: string | null;
  snooze_until: string | null;
  updated_at: string;
}

interface WidgetInstanceRow {
  id: string;
  binding_generation: number;
  uninstalled_at: string | null;
}

const WIDGET_DEVICE_SELECT = 'id,installation_id,user_id,secret_hash,token_hash,push_token,capabilities,binding_generation,revoked_at,expires_at';

type WidgetFreshnessState = 'fresh' | 'aging' | 'stale';
type WidgetTrustState = 'verified' | 'provisional' | 'untrusted' | 'auth-required';
type WidgetSourceState = 'cloud-confirmed' | 'cloud-pending-local-hint' | 'cache-only';

const UUID_LIKE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SUMMARY_SCHEMA_VERSION = 1;
const ENTRY_QUERY = 'entry=widget&intent=open-workspace';
const ENTRY_URL = `./#/projects?${ENTRY_QUERY}`;
const MAX_BLACK_BOX_PREVIEW_COUNT = 5;
const WIDGET_SUMMARY_POSTGREST_ID_CHUNK_SIZE = 100;
const GATE_READ_REAPPEAR_COOLDOWN_MS = 30 * 60 * 1000;

async function collectWidgetSummaryRowsById<Row>(
  ids: readonly string[],
  loadChunk: (chunk: string[]) => PromiseLike<WidgetSummaryRowsResult<Row>>,
): Promise<WidgetSummaryRowsResult<Row>> {
  const rows: Row[] = [];

  for (let offset = 0; offset < ids.length; offset += WIDGET_SUMMARY_POSTGREST_ID_CHUNK_SIZE) {
    const chunk = ids.slice(offset, offset + WIDGET_SUMMARY_POSTGREST_ID_CHUNK_SIZE);
    const result = await loadChunk(chunk);
    if (result.error) {
      return { data: null, error: result.error };
    }
    rows.push(...(result.data ?? []));
  }

  return { data: rows, error: null };
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isBlackBoxRowReadCoolingDown(row: BlackBoxRow, nowMs: number): boolean {
  if (row.is_read !== true) return false;
  const anchorMs = parseTimestampMs(row.updated_at) ?? parseTimestampMs(row.created_at);
  if (anchorMs === null) return false;
  return anchorMs > nowMs - GATE_READ_REAPPEAR_COOLDOWN_MS;
}

function isBlackBoxRowGateEligible(row: BlackBoxRow, todayIsoDate: string, nowMs: number): boolean {
  if (typeof row.date === 'string' && row.date >= todayIsoDate) return false;
  const snoozeDate = typeof row.snooze_until === 'string' ? row.snooze_until.slice(0, 10) : null;
  if (snoozeDate && snoozeDate > todayIsoDate) return false;
  return !isBlackBoxRowReadCoolingDown(row, nowMs);
}

function normalizeBlackBoxGateWave(input: {
  pendingBlackBoxCount: number;
  unreadBlackBoxCount: number;
  blackBoxPreviewRows: BlackBoxRow[];
  todayIsoDate: string;
  nowIso: string;
}): {
  pendingBlackBoxCount: number;
  unreadBlackBoxCount: number;
  blackBoxPreviewRows: BlackBoxRow[];
} {
  const nowMs = parseTimestampMs(input.nowIso);
  if (nowMs === null) {
    return {
      pendingBlackBoxCount: input.pendingBlackBoxCount,
      unreadBlackBoxCount: input.unreadBlackBoxCount,
      blackBoxPreviewRows: input.blackBoxPreviewRows,
    };
  }

  const eligibleRows = input.blackBoxPreviewRows.filter(row => (
    isBlackBoxRowGateEligible(row, input.todayIsoDate, nowMs)
  ));
  const hiddenCooldownCount = input.blackBoxPreviewRows.filter(row => (
    isBlackBoxRowReadCoolingDown(row, nowMs)
  )).length;
  const previewCoversPending = input.blackBoxPreviewRows.length >= input.pendingBlackBoxCount;
  const pendingBlackBoxCount = previewCoversPending
    ? eligibleRows.length
    : Math.max(0, input.pendingBlackBoxCount - hiddenCooldownCount);
  const unreadBlackBoxCount = previewCoversPending
    ? eligibleRows.filter(row => row.is_read !== true).length
    : Math.min(input.unreadBlackBoxCount, pendingBlackBoxCount);

  return {
    pendingBlackBoxCount,
    unreadBlackBoxCount,
    blackBoxPreviewRows: eligibleRows,
  };
}

async function loadWidgetDeviceByTokenHash(
  client: ReturnType<typeof createServiceRoleClient>,
  tokenHash: string,
): Promise<WidgetDeviceRow | null> {
  const { data, error } = await client
    .from('widget_devices')
    .select(WIDGET_DEVICE_SELECT)
    .eq('token_hash', tokenHash)
    .maybeSingle();

  if (error) {
    throw new Error(`load widget device by token hash failed: ${error.message}`);
  }

  return (data as WidgetDeviceRow | null) ?? null;
}

async function loadWidgetDeviceById(
  client: ReturnType<typeof createServiceRoleClient>,
  deviceId: string,
): Promise<WidgetDeviceRow | null> {
  const { data, error } = await client
    .from('widget_devices')
    .select(WIDGET_DEVICE_SELECT)
    .eq('id', deviceId)
    .maybeSingle();

  if (error) {
    throw new Error(`load widget device by id failed: ${error.message}`);
  }

  return (data as WidgetDeviceRow | null) ?? null;
}

interface WidgetBindingTouchResult {
  matched: boolean;
  errorMessage: string | null;
}

type WidgetBindingFinalizeResult =
  | { status: 'matched'; errorMessage: null }
  | { status: 'device_mismatch' | 'instance_mismatch'; errorMessage: null }
  | { status: 'error'; errorMessage: string };

async function touchWidgetDeviceBinding(
  client: ReturnType<typeof createServiceRoleClient>,
  input: {
    device: WidgetDeviceRow;
    tokenHash: string;
    parsedToken: ReturnType<typeof parseWidgetToken>;
    platform: WidgetPlatform;
    capabilities: unknown;
    nowIso: string;
  },
): Promise<WidgetBindingTouchResult> {
  // Active-lookup contract forbids expires_at query predicates; re-check the snapshot at touch time.
  const expiresAtMs = Date.parse(input.device.expires_at);
  // The disabled-response path has no summary data to release, so a device-only touch is sufficient.
  const nowMs = Date.parse(input.nowIso);
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(nowMs) || expiresAtMs <= nowMs) {
    return { matched: false, errorMessage: null };
  }
  let query = client
    .from('widget_devices')
    .update({
      last_seen_at: input.nowIso,
      updated_at: input.nowIso,
      capabilities: input.capabilities,
    })
    .eq('id', input.device.id)
    .eq('user_id', input.device.user_id)
    .eq('platform', input.platform)
    .eq('installation_id', input.device.installation_id)
    .eq('secret_hash', input.device.secret_hash)
    .eq('binding_generation', input.device.binding_generation)
    .is('revoked_at', null);
  query = input.parsedToken
    ? query.is('token_hash', null)
    : query.eq('token_hash', input.tokenHash);
  const { data, error } = await query.select('id').maybeSingle();
  return {
    matched: !error && Boolean(data),
    errorMessage: error?.message ?? null,
  };
}

function interpretWidgetBindingFinalizeResult(
  data: unknown,
  errorMessage: string | null,
): WidgetBindingFinalizeResult {
  if (errorMessage) {
    return { status: 'error', errorMessage };
  }

  const row = (Array.isArray(data) ? data[0] : data) as { status?: unknown } | null;
  const status = row?.status;
  if (status === 'matched' || status === 'device_mismatch' || status === 'instance_mismatch') {
    return { status, errorMessage: null };
  }
  return {
    status: 'error',
    errorMessage: 'finalize_widget_summary_binding returned an invalid status',
  };
}

function isUuidLike(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_LIKE_PATTERN.test(value);
}

function normalizeOptionalText(value: unknown, maxLength = 256): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
}

function encodeRouteSegment(value: string): string {
  return encodeURIComponent(value);
}

function buildProjectEntryUrl(projectId: string): string {
  return `./#/projects/${encodeRouteSegment(projectId)}?${ENTRY_QUERY}`;
}

function buildTaskEntryUrl(projectId: string, taskId: string): string {
  return `./#/projects/${encodeRouteSegment(projectId)}/task/${encodeRouteSegment(taskId)}?${ENTRY_QUERY}`;
}

function buildEntryUrlFromContext(input: {
  forceWorkspaceFallback: boolean;
  focusValid: boolean;
  focusTaskId: string | null;
  focusProjectId: string | null;
  dockItems: Array<{ taskId: string | null; projectId: string | null; valid: boolean }>;
}): string {
  if (input.forceWorkspaceFallback) {
    return ENTRY_URL;
  }

  if (input.focusValid && input.focusProjectId && input.focusTaskId) {
    return buildTaskEntryUrl(input.focusProjectId, input.focusTaskId);
  }

  if (input.focusValid && input.focusProjectId) {
    return buildProjectEntryUrl(input.focusProjectId);
  }

  const dockTask = input.dockItems.find(item => item.valid && item.projectId && item.taskId);
  if (dockTask?.projectId && dockTask.taskId) {
    return buildTaskEntryUrl(dockTask.projectId, dockTask.taskId);
  }

  const dockProject = input.dockItems.find(item => item.valid && item.projectId);
  if (dockProject?.projectId) {
    return buildProjectEntryUrl(dockProject.projectId);
  }

  return ENTRY_URL;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toSlotList(value: unknown): FocusTaskSlotLike[] {
  if (!Array.isArray(value)) return [];

  return value
    .filter(isPlainObject)
    .map(item => ({
      taskId: typeof item.taskId === 'string' ? item.taskId : null,
      sourceProjectId: typeof item.sourceProjectId === 'string' ? item.sourceProjectId : null,
      inlineTitle: typeof item.inlineTitle === 'string' && item.inlineTitle.trim().length > 0
        ? item.inlineTitle.trim()
        : null,
      estimatedMinutes: typeof item.estimatedMinutes === 'number' && Number.isFinite(item.estimatedMinutes)
        ? item.estimatedMinutes
        : null,
      waitMinutes: typeof item.waitMinutes === 'number' && Number.isFinite(item.waitMinutes)
        ? item.waitMinutes
        : null,
      waitStartedAt: typeof item.waitStartedAt === 'string' ? normalizeIsoTimestamp(item.waitStartedAt) : null,
      waitEndAt: typeof item.waitEndAt === 'string' ? normalizeIsoTimestamp(item.waitEndAt) : null,
      focusStatus: typeof item.focusStatus === 'string' ? item.focusStatus : undefined,
      isMaster: item.isMaster === true || item.isMain === true,
      isMain: item.isMain === true,
    }));
}

function isMasterSlot(slot: FocusTaskSlotLike | null | undefined): boolean {
  return slot?.focusAuthorityAmbiguous !== true
    && (slot?.isMaster === true || slot?.isMain === true);
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function toDockEntryList(value: unknown): DockEntryLike[] {
  if (!Array.isArray(value)) return [];

  return value
    .filter(isPlainObject)
    .map(item => ({
      taskId: typeof item.taskId === 'string' ? item.taskId : null,
      title: typeof item.title === 'string' && item.title.trim().length > 0 ? item.title.trim() : null,
      sourceProjectId: typeof item.sourceProjectId === 'string' ? item.sourceProjectId : null,
      expectedMinutes: typeof item.expectedMinutes === 'number' && Number.isFinite(item.expectedMinutes)
        ? item.expectedMinutes
        : null,
      waitMinutes: typeof item.waitMinutes === 'number' && Number.isFinite(item.waitMinutes)
        ? item.waitMinutes
        : null,
      waitStartedAt: typeof item.waitStartedAt === 'string' ? normalizeIsoTimestamp(item.waitStartedAt) : null,
      waitEndAt: typeof item.waitEndAt === 'string' ? normalizeIsoTimestamp(item.waitEndAt) : null,
      status: typeof item.status === 'string' ? item.status : undefined,
      isMain: item.isMain === true,
      lane: typeof item.lane === 'string' ? item.lane : undefined,
      sourceKind: typeof item.sourceKind === 'string' ? item.sourceKind : undefined,
      dockedOrder: typeof item.dockedOrder === 'number' && Number.isFinite(item.dockedOrder)
        ? item.dockedOrder
        : undefined,
      manualOrder: typeof item.manualOrder === 'number' && Number.isFinite(item.manualOrder)
        ? item.manualOrder
        : null,
    }));
}

function mapDockEntryToFocusSlot(entry: DockEntryLike, forceMaster = false): FocusTaskSlotLike {
  const isMaster = forceMaster || entry.isMain === true;
  return {
    taskId: entry.taskId ?? null,
    sourceProjectId: entry.sourceProjectId ?? null,
    inlineTitle: entry.sourceKind === 'dock-created' ? entry.title ?? null : entry.title ?? null,
    estimatedMinutes: entry.expectedMinutes ?? null,
    waitMinutes: entry.waitMinutes ?? null,
    waitStartedAt: entry.waitStartedAt ?? null,
    waitEndAt: resolveWaitEndAt({
      waitEndAt: entry.waitEndAt, waitStartedAt: entry.waitStartedAt, waitMinutes: entry.waitMinutes,
    }),
    focusStatus: entry.status,
    isMaster,
    isMain: isMaster,
  };
}

function applyMainTaskHint(slots: FocusTaskSlotLike[], mainTaskId: string | null): FocusTaskSlotLike[] {
  if (!mainTaskId) return slots;
  return slots.map(slot => {
    if (slot.taskId === mainTaskId) {
      return { ...slot, isMaster: true, isMain: true };
    }
    if (isMasterSlot(slot)) {
      return { ...slot, isMaster: false, isMain: false };
    }
    return slot;
  });
}

interface EntryStatusAuthority {
  kind: 'active' | 'completed' | 'ambiguous';
  status?: string;
  entry?: DockEntryLike;
  statusAmbiguous?: boolean;
  waitMetadataAmbiguous?: boolean;
  mainAmbiguous?: boolean;
  estimateAmbiguous?: boolean;
}

function hasSameEntryWaitMetadata(left: DockEntryLike, right: DockEntryLike): boolean {
  return (left.waitMinutes ?? null) === (right.waitMinutes ?? null)
    && (left.waitStartedAt ?? null) === (right.waitStartedAt ?? null)
    && (left.waitEndAt ?? null) === (right.waitEndAt ?? null);
}

function buildEntryStatusAuthority(entries: DockEntryLike[]): Map<string, EntryStatusAuthority> {
  const authority = new Map<string, EntryStatusAuthority>();
  for (const entry of entries) {
    if (typeof entry.taskId !== 'string' || entry.taskId.length === 0) continue;
    const next: EntryStatusAuthority = entry.status === 'completed'
      ? { kind: 'completed' }
      : { kind: 'active', status: entry.status, entry };
    const previous = authority.get(entry.taskId);
    if (!previous) {
      authority.set(entry.taskId, next);
      continue;
    }
    if (previous.kind !== next.kind) {
      authority.set(entry.taskId, { kind: 'ambiguous' });
      continue;
    }
    if (previous.kind === 'completed') continue;
    // A status conflict is terminal for this task: later duplicates must not
    // resurrect a first-entry status, main flag, or wait window.
    if (previous.statusAmbiguous) continue;
    if (previous.status !== next.status) {
      // Status conflict makes every duplicate field non-authoritative for this
      // task. Keep it visible, but never retain a first-entry main or wait.
      authority.set(entry.taskId, {
        kind: 'active',
        statusAmbiguous: true,
        waitMetadataAmbiguous: true,
        mainAmbiguous: true,
        estimateAmbiguous: true,
      });
      continue;
    }
    if (!previous.entry) continue;
    // Ambiguity is monotonic across every duplicate. Comparing each new entry
    // with the first retained entry detects any disagreement without letting a
    // later entry clear an earlier conflict.
    const waitMetadataAmbiguous = previous.waitMetadataAmbiguous === true
      || !hasSameEntryWaitMetadata(previous.entry, entry);
    const mainAmbiguous = previous.mainAmbiguous === true
      || ((previous.entry.isMain === true) !== (entry.isMain === true));
    const estimateAmbiguous = previous.estimateAmbiguous === true
      || (previous.entry.expectedMinutes ?? null) !== (entry.expectedMinutes ?? null);
    if (waitMetadataAmbiguous || mainAmbiguous || estimateAmbiguous) {
      authority.set(entry.taskId, {
        kind: 'active',
        status: previous.status,
        entry: previous.entry,
        waitMetadataAmbiguous: waitMetadataAmbiguous || undefined,
        mainAmbiguous: mainAmbiguous || undefined,
        estimateAmbiguous: estimateAmbiguous || undefined,
      });
    }
  }
  return authority;
}

function reconcileSlotWithEntryAuthority(
  slot: FocusTaskSlotLike,
  authority: Map<string, EntryStatusAuthority>,
): FocusTaskSlotLike | null {
  if (typeof slot.taskId !== 'string' || slot.taskId.length === 0) return slot;
  const entryAuthority = authority.get(slot.taskId);
  if (!entryAuthority) return slot;
  // Completed and ambiguous duplicate IDs stay hidden. Only an explicitly
  // active entry may revive a stale completed slot.
  if (entryAuthority.kind !== 'active') return null;

  const entry = entryAuthority.entry;
  const revivedStatus = entryAuthority.statusAmbiguous
    ? undefined
    : entryAuthority.status
      ?? (slot.focusStatus === 'completed' ? undefined : slot.focusStatus);
  const mainOverride = entryAuthority.mainAmbiguous || entryAuthority.statusAmbiguous
    ? { isMaster: false, isMain: false }
    : {};
  const base = {
    ...slot, ...mainOverride, focusStatus: revivedStatus,
    focusAuthorityAmbiguous: entryAuthority.statusAmbiguous === true,
  };
  if (entryAuthority.waitMetadataAmbiguous) {
    // A status conflict makes every duplicate field non-authoritative; clear
    // stale wait fields before any slot-level fallback can retain them.
    return {
      ...base,
      waitMinutes: null,
      waitStartedAt: null,
      waitEndAt: null,
    };
  }
  if (!entry) return base;

  const waitStartedAt = entry.waitStartedAt ?? null;
  const waitMinutes = entry.waitMinutes ?? null;
  const waitEndAt = resolveWaitEndAt({
    waitEndAt: entry.waitEndAt,
    waitStartedAt,
    waitMinutes,
  });
  return {
    ...base,
    // Planning estimate is independent from wait authority. If duplicate
    // entries disagree, retain the slot estimate rather than choosing one.
    estimatedMinutes: entryAuthority.estimateAmbiguous
      ? slot.estimatedMinutes
      : entry.expectedMinutes ?? null,
    waitMinutes,
    waitStartedAt,
    waitEndAt,
  };
}
function isCommandCenterEntry(entry: DockEntryLike): boolean {
  return entry.status !== 'completed' && (
    entry.isMain === true
    || entry.status === 'focusing'
    || entry.lane === 'combo-select'
  );
}

function toLegacyFocusStateFromDockSnapshot(snapshot: DockSnapshotLike): FocusSessionStateLike {
  const session = isPlainObject(snapshot.session) ? snapshot.session : {};
  const entries = toDockEntryList(snapshot.entries);
  const entryMap = new Map<string, DockEntryLike>();

  for (const entry of entries) {
    if (entry.taskId) {
      entryMap.set(entry.taskId, entry);
    }
  }

  const explicitMainEntry = entries.find(entry => entry.isMain === true && entry.status !== 'completed') ?? null;
  const sessionMainTaskId = typeof session.mainTaskId === 'string' ? session.mainTaskId : null;
  const mainTaskId = explicitMainEntry?.taskId ?? sessionMainTaskId;
  const comboSelectIds = toStringArray(session.comboSelectIds);
  const backupIds = toStringArray(session.backupIds);

  const commandCenterTasks = explicitMainEntry
    ? [mapDockEntryToFocusSlot(explicitMainEntry, true)]
    : (
        mainTaskId && entryMap.has(mainTaskId) && entryMap.get(mainTaskId)!.status !== 'completed'
          ? [mapDockEntryToFocusSlot(entryMap.get(mainTaskId)!, true)]
          : entries.filter(entry => entry.isMain === true && entry.status !== 'completed').slice(0, 1).map(entry => mapDockEntryToFocusSlot(entry))
      );

  const comboSelectTasks = comboSelectIds.length > 0
    ? comboSelectIds
        .filter(taskId => taskId !== mainTaskId)
        .map(taskId => entryMap.get(taskId))
        .filter((entry): entry is DockEntryLike => !!entry && entry.isMain !== true && entry.status !== 'completed')
      .map(entry => mapDockEntryToFocusSlot(entry))
    : entries
        .filter(entry => entry.taskId !== mainTaskId && entry.isMain !== true && entry.lane === 'combo-select')
        .filter(entry => entry.status !== 'completed')
      .map(entry => mapDockEntryToFocusSlot(entry));

  const backupTasks = backupIds.length > 0
    ? backupIds
        .filter(taskId => taskId !== mainTaskId)
        .map(taskId => entryMap.get(taskId))
        .filter((entry): entry is DockEntryLike => !!entry && entry.isMain !== true && entry.status !== 'completed')
      .map(entry => mapDockEntryToFocusSlot(entry))
    : entries
        .filter(entry => entry.taskId !== mainTaskId && entry.isMain !== true && entry.lane === 'backup')
        .filter(entry => entry.status !== 'completed')
      .map(entry => mapDockEntryToFocusSlot(entry));

  return {
    // 权威判定：只信任 focusMode 布尔值。
    // session.focusSessionId 在 exitFocusMode() 中不会被清除（作为历史轨迹保留），
    // 若以此作为 fallback 会导致"关闭专注后 widget 仍显示 focus active"。
    isActive: snapshot.focusMode === true,
    commandCenterOrderIds: entries
      .filter(isCommandCenterEntry)
      .sort((left, right) => {
        if (left.status === 'focusing' && right.status !== 'focusing') return -1;
        if (right.status === 'focusing' && left.status !== 'focusing') return 1;
        const leftOrder = left.manualOrder ?? left.dockedOrder ?? Number.MAX_SAFE_INTEGER;
        const rightOrder = right.manualOrder ?? right.dockedOrder ?? Number.MAX_SAFE_INTEGER;
        if (leftOrder !== rightOrder) return leftOrder - rightOrder;
        return (left.taskId ?? '').localeCompare(right.taskId ?? '');
      })
      .map(entry => entry.taskId)
      .filter((taskId): taskId is string => typeof taskId === 'string' && taskId.length > 0)
      .slice(0, 4),
    commandCenterTasks,
    comboSelectTasks,
    backupTasks,
  };
}

function toFocusSessionState(value: unknown): FocusSessionStateLike {
  if (!isPlainObject(value)) {
    return {};
  }

  const dockSnapshot = value as DockSnapshotLike;
  if (dockSnapshot.focusSessionState && isPlainObject(dockSnapshot.focusSessionState)) {
    const state = toFocusSessionState(dockSnapshot.focusSessionState);
    const entryDerivedState = toLegacyFocusStateFromDockSnapshot(dockSnapshot);
    const entryAuthority = buildEntryStatusAuthority(toDockEntryList(dockSnapshot.entries));
    const reconcileSlots = (slots: FocusTaskSlotLike[]): FocusTaskSlotLike[] => slots
      .map(slot => reconcileSlotWithEntryAuthority(slot, entryAuthority))
      .filter((slot): slot is FocusTaskSlotLike => slot !== null);
    const commandCenterOrderIds = (state.commandCenterOrderIds?.length ?? 0) > 0
      ? state.commandCenterOrderIds
      : entryDerivedState.commandCenterOrderIds;
    const activeCommandCenterOrderIds = (commandCenterOrderIds ?? [])
      .filter(taskId => entryAuthority.get(taskId)?.kind !== 'completed'
        && entryAuthority.get(taskId)?.kind !== 'ambiguous');

    const commandCenterTasks: FocusTaskSlotLike[] = reconcileSlots(
      (state.commandCenterTasks?.length ?? 0) > 0
        ? (state.commandCenterTasks ?? [])
        : (entryDerivedState.commandCenterTasks ?? []),
    );
    const comboSelectTasks: FocusTaskSlotLike[] = reconcileSlots(
      (state.comboSelectTasks?.length ?? 0) > 0
        ? (state.comboSelectTasks ?? [])
        : (entryDerivedState.comboSelectTasks ?? []),
    );
    const backupTasks: FocusTaskSlotLike[] = reconcileSlots(
      (state.backupTasks?.length ?? 0) > 0
        ? (state.backupTasks ?? [])
        : (entryDerivedState.backupTasks ?? []),
    );
    const derivedMainSlot = entryDerivedState.commandCenterTasks?.find(isMasterSlot)
      ?? [...commandCenterTasks, ...comboSelectTasks, ...backupTasks].find(isMasterSlot)
      ?? null;
    const reconciledDerivedMainSlot = derivedMainSlot
      ? reconcileSlotWithEntryAuthority(derivedMainSlot, entryAuthority)
      : null;
    const hintedMainTaskId = reconciledDerivedMainSlot && isMasterSlot(reconciledDerivedMainSlot)
      ? reconciledDerivedMainSlot.taskId ?? null
      : null;
    const hasMainSlot = hintedMainTaskId
      ? [...commandCenterTasks, ...comboSelectTasks].some(slot => slot.taskId === hintedMainTaskId)
      : true;
    const reconciledMainSlot = reconciledDerivedMainSlot;
    const commandCenterTasksWithMain = !hasMainSlot && reconciledMainSlot
      ? [reconciledMainSlot, ...commandCenterTasks]
      : commandCenterTasks;

    return {
      ...state,
      isActive: dockSnapshot.focusMode === true,
      commandCenterOrderIds: activeCommandCenterOrderIds,
      commandCenterTasks: applyMainTaskHint(commandCenterTasksWithMain, hintedMainTaskId),
      comboSelectTasks: applyMainTaskHint(comboSelectTasks, hintedMainTaskId),
      backupTasks: applyMainTaskHint(backupTasks, hintedMainTaskId),
    };
  }

  if (typeof dockSnapshot.version === 'number' && dockSnapshot.version >= 2 && dockSnapshot.version <= 7) {
    const legacyState = toLegacyFocusStateFromDockSnapshot(dockSnapshot);
    const entryAuthority = buildEntryStatusAuthority(toDockEntryList(dockSnapshot.entries));
    const reconcileSlots = (slots: FocusTaskSlotLike[] | undefined): FocusTaskSlotLike[] => (slots ?? [])
      .map(slot => reconcileSlotWithEntryAuthority(slot, entryAuthority))
      .filter((slot): slot is FocusTaskSlotLike => slot !== null);
    return {
      ...legacyState,
      commandCenterTasks: reconcileSlots(legacyState.commandCenterTasks),
      comboSelectTasks: reconcileSlots(legacyState.comboSelectTasks),
      backupTasks: reconcileSlots(legacyState.backupTasks),
      commandCenterOrderIds: (legacyState.commandCenterOrderIds ?? []).filter(taskId => {
        const status = entryAuthority.get(taskId)?.kind;
        return status === undefined || status === 'active';
      }),
    };
  }

  return {
    isActive: value.isActive === true,
    commandCenterOrderIds: toStringArray(value.commandCenterOrderIds),
    commandCenterTasks: toSlotList(value.commandCenterTasks),
    comboSelectTasks: toSlotList(value.comboSelectTasks),
    backupTasks: toSlotList(value.backupTasks),
  };
}

function resolveCommandCenterSlots(state: FocusSessionStateLike): FocusTaskSlotLike[] {
  const allSlots = [
    ...(state.commandCenterTasks ?? []),
    ...(state.comboSelectTasks ?? []),
    ...(state.backupTasks ?? []),
  ];
  const slotByTaskId = new Map<string, FocusTaskSlotLike>();
  for (const slot of allSlots) {
    if (typeof slot.taskId === 'string' && slot.taskId.length > 0 && !slotByTaskId.has(slot.taskId)) {
      slotByTaskId.set(slot.taskId, slot);
    }
  }

  const orderedFromState = toStringArray(state.commandCenterOrderIds)
    .map(taskId => slotByTaskId.get(taskId))
    .filter((slot): slot is FocusTaskSlotLike => isRenderableFocusSlot(slot));
  const commandCenter = (state.commandCenterTasks ?? []).filter(isRenderableFocusSlot);
  const comboSelect = (state.comboSelectTasks ?? []).filter(isRenderableFocusSlot);
  const fallbackOrdered: FocusTaskSlotLike[] = [];
  const fallbackSeen = new Set<FocusTaskSlotLike>();
  const pushFirstSeen = (slot: FocusTaskSlotLike | null) => {
    if (!slot || fallbackSeen.has(slot)) return;
    fallbackSeen.add(slot);
    fallbackOrdered.push(slot);
  };
  // Explicit ordering is presentation authority, not proof of focus status.
  // Retain neutral conflicted slots, behind eligible slots, in stable order.
  const visibleOrder = (slots: FocusTaskSlotLike[]): FocusTaskSlotLike[] => [
    ...slots.filter(slot => slot.focusAuthorityAmbiguous !== true),
    ...slots.filter(slot => slot.focusAuthorityAmbiguous === true),
  ].slice(0, 4);
  const focusingSlot = [
    ...commandCenter,
    ...comboSelect,
  ].find(slot => slot.focusAuthorityAmbiguous !== true && slot.focusStatus === 'focusing') ?? null;
  const masterSlot = [
    ...commandCenter,
    ...comboSelect,
  ].find(isMasterSlot) ?? null;

  pushFirstSeen(focusingSlot);
  pushFirstSeen(masterSlot);
  for (const slot of comboSelect) pushFirstSeen(slot);
  for (const slot of commandCenter) pushFirstSeen(slot);
  if (orderedFromState.length > 0) {
    const masterTaskId = masterSlot?.taskId ?? null;
    const focusingTaskId = focusingSlot?.taskId ?? null;
    const hasMasterSlot = !masterTaskId || orderedFromState.some(slot => slot.taskId === masterTaskId);
    const hasFocusingSlot = !focusingTaskId || orderedFromState.some(slot => slot.taskId === focusingTaskId);
    if (hasMasterSlot && hasFocusingSlot) {
      return visibleOrder(orderedFromState);
    }

    const orderedWithPriority = [...fallbackOrdered];
    const seenSlotKeys = new Set(orderedWithPriority.map(slot => `${slot.taskId ?? ''}::${slot.inlineTitle ?? ''}`));
    for (const slot of orderedFromState) {
      const slotKey = `${slot.taskId ?? ''}::${slot.inlineTitle ?? ''}`;
      if (!seenSlotKeys.has(slotKey)) {
        orderedWithPriority.push(slot);
        seenSlotKeys.add(slotKey);
      }
    }
    return visibleOrder(orderedWithPriority);
  }
  return visibleOrder(fallbackOrdered);
}

function pickPrimaryFocusSlot(slots: FocusTaskSlotLike[]): FocusTaskSlotLike | null {
  return slots.find(slot => slot.focusAuthorityAmbiguous !== true) ?? null;
}

function isRenderableFocusSlot(slot: FocusTaskSlotLike | null | undefined): slot is FocusTaskSlotLike {
  if (!slot || slot.focusStatus === 'completed') {
    return false;
  }

  return typeof slot.taskId === 'string' && slot.taskId.length > 0
    || typeof slot.inlineTitle === 'string' && slot.inlineTitle.trim().length > 0;
}

function resolveWaitEndAt(slot: Pick<FocusTaskSlotLike, 'waitEndAt' | 'waitStartedAt' | 'waitMinutes'>): string | null {
  const explicit = normalizeIsoTimestamp(slot.waitEndAt ?? null);
  if (explicit) return explicit;
  const startedAt = normalizeIsoTimestamp(slot.waitStartedAt ?? null);
  if (!startedAt || typeof slot.waitMinutes !== 'number' || !Number.isFinite(slot.waitMinutes) || slot.waitMinutes <= 0) {
    return null;
  }
  const deadline = new Date(new Date(startedAt).getTime() + slot.waitMinutes * 60_000);
  return Number.isFinite(deadline.getTime()) ? deadline.toISOString() : null;
}

function isWaitExpiredSlot(slot: FocusTaskSlotLike, nowMs = Date.now()): boolean {
  if (slot.focusStatus === 'wait-ended' || slot.focusStatus === 'wait_finished') return true;
  const waitEndAt = resolveWaitEndAt(slot);
  return waitEndAt !== null && new Date(waitEndAt).getTime() <= nowMs;
}

function uniqueIds(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string' && value.length > 0))];
}

type OpenFocusPickerRow = { id: string; user_id: string; started_at: string; updated_at: string };

function isOpenFocusPickerPage(
  rows: unknown,
  owner: string,
  after: string | null,
  limit: number,
): rows is OpenFocusPickerRow[] {
  if (!Array.isArray(rows) || rows.length > limit) return false;
  let previousId = after ?? '';
  for (const row of rows) {
    if (!isPlainObject(row) || row.user_id !== owner || typeof row.id !== 'string' ||
      !isUuidLike(row.id) || typeof row.started_at !== 'string' || normalizeIsoTimestamp(row.started_at) === null ||
      typeof row.updated_at !== 'string' || normalizeIsoTimestamp(row.updated_at) === null) {
      return false;
    }
    const id = row.id.toLowerCase();
    if (id <= previousId) return false;
    previousId = id;
  }
  return true;
}

function normalizeIsoTimestamp(value: string | null | undefined): string | null {
  if (!value) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

async function readSummaryRequest(req: Request): Promise<WidgetSummaryRequest> {
  const text = await readWidgetRequestText(req);
  if (text.trim().length === 0) {
    return {};
  }

  const parsed = JSON.parse(text) as unknown;
  if (!isPlainObject(parsed)) {
    throw new Error('INVALID_JSON');
  }

  const focusSessionId = parsed.focusSessionId;
  if (focusSessionId != null && (typeof focusSessionId !== 'string' || !isUuidLike(focusSessionId))) {
    throw new Error('INVALID_FOCUS_SESSION_ID');
  }
  const focusSessionListAfter = parsed.focusSessionListAfter;
  if (focusSessionListAfter !== undefined && (focusSessionId != null ||
    (focusSessionListAfter !== null && (typeof focusSessionListAfter !== 'string' || !isUuidLike(focusSessionListAfter))))) {
    throw new Error('INVALID_FOCUS_SESSION_LIST_CURSOR');
  }
  const pushToken = parsed.pushToken;
  if (pushToken !== undefined && (typeof pushToken !== 'string'
    || pushToken.length < 1 || pushToken.length > 4_096 || pushToken.trim() !== pushToken)) {
    throw new Error('INVALID_PUSH_TOKEN');
  }

  return {
    focusSessionId: typeof focusSessionId === 'string' ? focusSessionId.toLowerCase() : undefined,
    focusSessionListAfter: typeof focusSessionListAfter === 'string' ? focusSessionListAfter.toLowerCase() : focusSessionListAfter,
    clientSchemaVersion: typeof parsed.clientSchemaVersion === 'number' && Number.isFinite(parsed.clientSchemaVersion)
      ? Math.trunc(parsed.clientSchemaVersion)
      : undefined,
    clientVersion: normalizeOptionalText(parsed.clientVersion, 256) ?? undefined,
    supportsPush: typeof parsed.supportsPush === 'boolean' ? parsed.supportsPush : undefined,
    pushToken: typeof pushToken === 'string' ? pushToken : undefined,
    lastKnownSummaryVersion: typeof parsed.lastKnownSummaryVersion === 'string' && parsed.lastKnownSummaryVersion.trim().length > 0
      ? parsed.lastKnownSummaryVersion.trim()
      : undefined,
    instanceId: typeof parsed.instanceId === 'string' && parsed.instanceId.trim().length > 0
      ? parsed.instanceId.trim()
      : undefined,
    hostInstanceId: normalizeOptionalText(parsed.hostInstanceId, 128) ?? undefined,
    platform: typeof parsed.platform === 'string' && parsed.platform.trim().length > 0
      ? normalizeWidgetPlatform(parsed.platform.trim()) ?? undefined
      : undefined,
  };
}

function buildSummaryEnvelope(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    summaryVersion: 'none|empty',
    cloudUpdatedAt: null,
    freshnessState: 'stale' as WidgetFreshnessState,
    trustState: 'untrusted' as WidgetTrustState,
    sourceState: 'cache-only' as WidgetSourceState,
    consistencyState: 'unavailable',
    degradedReasons: [] as string[],
    schemaMinClient: SUMMARY_SCHEMA_VERSION,
    schemaMaxClient: SUMMARY_SCHEMA_VERSION,
    entryUrl: ENTRY_URL,
    focus: {
      active: false,
      taskId: null,
      projectId: null,
      projectTitle: null,
      title: null,
      remainingMinutes: null,
      isMaster: false,
      valid: false,
    },
    dock: {
      count: 0,
      countFromTasks: 0,
      items: [],
    },
    commandCenter: {
      slots: [],
      mainTaskId: null,
      focusedTaskId: null,
      backupCount: 0,
    },
    blackBox: {
      pendingCount: 0,
      unreadCount: 0,
      nextReviewAt: null,
      previews: [],
      gatePreview: {
        entryId: null,
        projectId: null,
        projectTitle: null,
        content: null,
        createdAt: null,
        valid: false,
      },
    },
    warnings: [] as string[],
    ...overrides,
  };
}

function summaryResponse(
  responseHeaders: Record<string, string>,
  status: number,
  overrides: Record<string, unknown>,
): Response {
  if (status >= 400) {
    const code = typeof overrides.code === 'string' ? overrides.code : null;
    // 仅发射一次 failure 事件，schema_mismatch / killswitch_applied 之类上游已显式发射的
    // 特殊事件通过 code 去重即可；此处补的是通用失败遥测，避免每个 400+ 分支手工插。
    if (code !== 'SCHEMA_MISMATCH' && code !== 'WIDGET_REFRESH_DISABLED') {
      const reasons = Array.isArray(overrides.degradedReasons)
        ? (overrides.degradedReasons as string[])
        : null;
      logWidgetEvent('widget_summary_fetch_failure', {
        code,
        status,
        degradedReasons: reasons,
      });
    }
  }
  return jsonResponse(buildSummaryEnvelope(overrides), responseHeaders, status);
}

function summaryBindingMismatchResponse(
  responseHeaders: Record<string, string>,
  capabilities: ReturnType<typeof toPublicWidgetCapabilities>,
  scope: 'device' | 'instance',
): Response {
  const device = scope === 'device';
  return summaryResponse(responseHeaders, 401, {
    error: device ? 'Widget binding changed during summary request' : 'Widget instance changed during summary request',
    code: device ? 'BINDING_MISMATCH' : 'INSTANCE_BINDING_MISMATCH',
    trustState: 'auth-required' as WidgetTrustState,
    degradedReasons: [device ? 'binding-changed' : 'instance-binding-changed'],
    capabilities,
    warnings: ['open-app-to-finish-setup'],
  });
}

function summaryTouchFailedResponse(
  responseHeaders: Record<string, string>,
  capabilities: ReturnType<typeof toPublicWidgetCapabilities>,
): Response {
  return summaryResponse(responseHeaders, 503, {
    error: 'Failed to finalize widget summary request',
    code: 'SUMMARY_TOUCH_FAILED',
    trustState: 'provisional' as WidgetTrustState,
    degradedReasons: ['summary-touch-failed'],
    capabilities,
    warnings: ['open-app-to-finish-setup'],
  });
}

serveWithSentry('widget-summary', async (req: Request) => {
  const origin = req.headers.get('Origin');
  const corsHeaders = getCorsHeaders(origin, 'POST, OPTIONS');
  const responseHeaders = withPrivateNoStoreHeaders(corsHeaders);

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: responseHeaders });
  }

  if (req.method !== 'POST') {
    return summaryResponse(responseHeaders, 405, {
      error: 'Method not allowed',
      code: 'METHOD_NOT_ALLOWED',
      degradedReasons: ['method-not-allowed'],
      warnings: ['open-app-to-finish-setup'],
    });
  }

  let body: WidgetSummaryRequest;
  try {
    body = await readSummaryRequest(req);
  } catch (error) {
    if (isWidgetRequestBodyTooLargeError(error)) {
      return summaryResponse(responseHeaders, 413, {
        error: 'Request body too large',
        code: 'REQUEST_BODY_TOO_LARGE',
        degradedReasons: ['request-body-too-large'],
        warnings: ['open-app-to-finish-setup'],
      });
    }

    if (error instanceof Error && error.message === 'INVALID_PUSH_TOKEN') {
      return summaryResponse(responseHeaders, 400, {
        error: 'Invalid push token',
        code: 'INVALID_PUSH_TOKEN',
        degradedReasons: ['invalid-push-token'],
        warnings: ['open-app-to-restore-push'],
      });
    }

    if (error instanceof Error && (error.message === 'INVALID_FOCUS_SESSION_ID' ||
      error.message === 'INVALID_FOCUS_SESSION_LIST_CURSOR')) {
      return summaryResponse(responseHeaders, 400, {
        error: 'Invalid Focus session selector',
        code: error.message,
        degradedReasons: [error.message === 'INVALID_FOCUS_SESSION_ID'
          ? 'invalid-focus-session-id'
          : 'invalid-focus-session-list-cursor'],
      });
    }
    return summaryResponse(responseHeaders, 400, {
      error: 'Invalid JSON body',
      code: 'INVALID_JSON',
      degradedReasons: ['invalid-json'],
      warnings: ['open-app-to-finish-setup'],
    });
  }

  if (body.clientSchemaVersion !== undefined && body.clientSchemaVersion !== SUMMARY_SCHEMA_VERSION) {
    logWidgetEvent('widget_summary_schema_mismatch', {
      platform: body.platform ?? null,
      instanceId: body.instanceId ?? null,
      schemaVersion: body.clientSchemaVersion,
      code: 'SCHEMA_MISMATCH',
      status: 409,
    });
    logWidgetEvent('widget_summary_fetch_failure', {
      platform: body.platform ?? null,
      instanceId: body.instanceId ?? null,
      code: 'SCHEMA_MISMATCH',
      status: 409,
    });
    return summaryResponse(responseHeaders, 409, {
      error: 'Widget summary schema is incompatible with this client',
      code: 'SCHEMA_MISMATCH',
      degradedReasons: ['schema-mismatch'],
      warnings: ['open-app-to-finish-setup'],
    });
  }

  if (!body.instanceId || !body.hostInstanceId || !body.platform) {
    return summaryResponse(responseHeaders, 400, {
      error: 'instanceId, hostInstanceId, and platform are required',
      code: 'INSTANCE_CONTEXT_REQUIRED',
      degradedReasons: ['instance-context-required'],
      warnings: ['open-app-to-finish-setup'],
    });
  }

  if (!isUuidLike(body.instanceId)) {
    return summaryResponse(responseHeaders, 400, {
      error: 'instanceId must be a UUID',
      code: 'INSTANCE_CONTEXT_INVALID',
      degradedReasons: ['instance-context-invalid'],
      warnings: ['open-app-to-finish-setup'],
    });
  }

  if (!hasServiceRoleConfig()) {
    return summaryResponse(responseHeaders, 503, {
      ...serviceNotConfiguredPayload(),
      degradedReasons: ['service-not-configured'],
      warnings: ['open-app-to-finish-setup'],
    });
  }

  const configStart = performance.now();
  const client = createServiceRoleClient();
  const { capabilities, limits } = await loadWidgetSummaryConfig(client);
  const admissionStart = performance.now();
  const baseCapabilities = toPublicWidgetCapabilities(capabilities);

  const preAuthIpScopeKey = await sha256Hex(`widget-summary-ip:${getClientIp(req)}`);
  const preAuthIpRate = await consumeWidgetRateLimit(
    client,
    'ip',
    preAuthIpScopeKey,
    limits.summaryIpPerMinute,
    limits.blockSeconds,
  );

  if (!preAuthIpRate.allowed) {
    return summaryResponse(responseHeaders, 429, {
      error: 'Widget summary is rate limited',
      code: 'RATE_LIMITED',
      retryAfterSeconds: preAuthIpRate.retryAfterSeconds,
      trustState: 'provisional' as WidgetTrustState,
      degradedReasons: ['rate-limited'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  const token = getBearerToken(req);
  if (!token) {
    return summaryResponse(responseHeaders, 401, {
      error: 'Widget token is required',
      code: 'WIDGET_TOKEN_REQUIRED',
      trustState: 'auth-required' as WidgetTrustState,
      degradedReasons: ['invalid-token'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  const tokenHash = await sha256Hex(token);
  let parsedToken: ReturnType<typeof parseWidgetToken> = null;
  let device: WidgetDeviceRow | null = null;

  try {
    device = await loadWidgetDeviceByTokenHash(client, tokenHash);
  } catch (error) {
    console.error('[WidgetSummary] load device by token hash failed', {
      tokenHash: redactId(tokenHash),
      message: error instanceof Error ? error.message : 'unknown',
    });
    return withSentryFailure(summaryResponse(responseHeaders, 500, {
      error: 'Failed to load widget binding',
      code: 'DEVICE_LOOKUP_FAILED',
      degradedReasons: ['device-lookup-failed'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    }), error);
  }

  if (!device) {
    parsedToken = parseWidgetToken(token);
    if (!parsedToken) {
      return summaryResponse(responseHeaders, 401, {
        error: 'Widget token is required',
        code: 'WIDGET_TOKEN_REQUIRED',
        trustState: 'auth-required' as WidgetTrustState,
        degradedReasons: ['invalid-token'],
        capabilities: baseCapabilities,
        warnings: ['open-app-to-finish-setup'],
      });
    }

    try {
      device = await loadWidgetDeviceById(client, parsedToken.deviceId);
    } catch (error) {
      console.error('[WidgetSummary] load legacy device failed', {
        deviceId: redactId(parsedToken.deviceId),
        message: error instanceof Error ? error.message : 'unknown',
      });
      return withSentryFailure(summaryResponse(responseHeaders, 500, {
        error: 'Failed to load widget binding',
        code: 'DEVICE_LOOKUP_FAILED',
        degradedReasons: ['device-lookup-failed'],
        capabilities: baseCapabilities,
        warnings: ['open-app-to-finish-setup'],
      }), error);
    }
  }

  if (!device) {
    return summaryResponse(responseHeaders, 401, {
      error: 'Widget binding not found',
      code: 'DEVICE_NOT_FOUND',
      trustState: 'auth-required' as WidgetTrustState,
      degradedReasons: ['device-missing'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  if (device.revoked_at) {
    return summaryResponse(responseHeaders, 401, {
      error: 'Widget binding has been revoked',
      code: 'DEVICE_REVOKED',
      trustState: 'auth-required' as WidgetTrustState,
      degradedReasons: ['token-revoked'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  const pushTokenMissing = typeof device.push_token !== 'string' || device.push_token.trim().length === 0;

  if (parsedToken && device.token_hash) {
    return summaryResponse(responseHeaders, 401, {
      error: 'Widget token is invalid',
      code: 'TOKEN_INVALID',
      trustState: 'auth-required' as WidgetTrustState,
      degradedReasons: ['token-mismatch'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  if (parsedToken && device.binding_generation !== parsedToken.bindingGeneration) {
    return summaryResponse(responseHeaders, 401, {
      error: 'Widget binding generation mismatch',
      code: 'BINDING_MISMATCH',
      trustState: 'auth-required' as WidgetTrustState,
      degradedReasons: ['binding-mismatch'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  if (new Date(device.expires_at).getTime() <= Date.now()) {
    return summaryResponse(responseHeaders, 401, {
      error: 'Widget token has expired',
      code: 'TOKEN_EXPIRED',
      trustState: 'auth-required' as WidgetTrustState,
      degradedReasons: ['token-expired'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  if (parsedToken) {
    const secretHash = await sha256Hex(parsedToken.secret);
    if (secretHash !== device.secret_hash) {
      return summaryResponse(responseHeaders, 401, {
        error: 'Widget token is invalid',
        code: 'TOKEN_INVALID',
        trustState: 'auth-required' as WidgetTrustState,
        degradedReasons: ['token-mismatch'],
        capabilities: baseCapabilities,
        warnings: ['open-app-to-finish-setup'],
      });
    }
  }

  for (const [scopeType, scopeKeySeed, maxCalls] of [
    ['device', `widget-summary-device:${device.id}`, limits.summaryDevicePerMinute],
    ['user', `widget-summary-user:${device.user_id}`, limits.summaryUserPerMinute],
  ] as const) {
    const scopeKey = await sha256Hex(scopeKeySeed);
    const rate = await consumeWidgetRateLimit(client, scopeType, scopeKey, maxCalls, limits.blockSeconds);
    if (!rate.allowed) {
      return summaryResponse(responseHeaders, 429, {
        error: 'Widget summary is rate limited',
        code: 'RATE_LIMITED',
        retryAfterSeconds: rate.retryAfterSeconds,
        trustState: 'provisional' as WidgetTrustState,
        degradedReasons: ['rate-limited'],
        capabilities: baseCapabilities,
        warnings: ['open-app-to-finish-setup'],
      });
    }
  }

  const { data: instanceData, error: instanceError } = await client
    .from('widget_instances')
    .select('id,binding_generation,uninstalled_at')
    .eq('id', body.instanceId)
    .eq('host_instance_id', body.hostInstanceId)
    .eq('device_id', device.id)
    .eq('user_id', device.user_id)
    .eq('platform', body.platform)
    .maybeSingle();

  if (instanceError) {
    return summaryResponse(responseHeaders, 500, {
      error: 'Failed to validate widget instance',
      code: 'INSTANCE_LOOKUP_FAILED',
      degradedReasons: ['instance-lookup-failed'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  const instance = instanceData as WidgetInstanceRow | null;
  if (!instance || instance.uninstalled_at) {
    return summaryResponse(responseHeaders, 401, {
      error: 'Widget instance is not active',
      code: 'INSTANCE_NOT_ACTIVE',
      trustState: 'auth-required' as WidgetTrustState,
      degradedReasons: ['instance-not-active'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  if (instance.binding_generation !== device.binding_generation) {
    return summaryResponse(responseHeaders, 401, {
      error: 'Widget instance binding is out of date',
      code: 'INSTANCE_BINDING_MISMATCH',
      trustState: 'auth-required' as WidgetTrustState,
      degradedReasons: ['instance-binding-mismatch'],
      capabilities: baseCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  const nowIso = new Date().toISOString();
  const todayIsoDate = nowIso.slice(0, 10);
  const nextDeviceCapabilities = mergeJsonObjects(
    device.capabilities as Parameters<typeof mergeJsonObjects>[0],
    buildWidgetClientCapabilitiesPatch({
      platform: body.platform,
      clientVersion: body.clientVersion,
      supportsPush: body.supportsPush,
      observedAt: nowIso,
    }) as Parameters<typeof mergeJsonObjects>[1],
  );
  const capabilityDecision = evaluateWidgetCapabilities(capabilities, {
    platform: body.platform,
    installationId: device.installation_id,
    deviceId: device.id,
    clientVersion: body.clientVersion ?? extractWidgetClientVersion(nextDeviceCapabilities),
  });
  const clientSupportsPush = body.supportsPush
    ?? extractWidgetPushSupport(nextDeviceCapabilities)
    ?? false;
  let shouldRepairPushToken = capabilityDecision.pushAllowed && clientSupportsPush && pushTokenMissing;
  const publicCapabilities = toPublicWidgetCapabilities(capabilityDecision);
  if (!capabilityDecision.widgetEnabled || !capabilityDecision.refreshAllowed) {
    const disabledTouchNowIso = new Date().toISOString();
    const disabledTouch = await touchWidgetDeviceBinding(client, {
      device,
      tokenHash,
      parsedToken,
      platform: body.platform,
      capabilities: nextDeviceCapabilities,
      nowIso: disabledTouchNowIso,
    });

    if (disabledTouch.errorMessage) {
      console.warn('[WidgetSummary] failed to persist disabled client context', {
        deviceId: redactId(device.id),
        message: disabledTouch.errorMessage,
      });
    }

    if (!disabledTouch.errorMessage && !disabledTouch.matched) {
      return summaryBindingMismatchResponse(responseHeaders, publicCapabilities, 'device');
    }

    logWidgetEvent('widget_killswitch_applied', {
      userId: device.user_id,
      deviceId: device.id,
      instanceId: body.instanceId ?? null,
      platform: body.platform ?? null,
      code: 'WIDGET_REFRESH_DISABLED',
      reason: capabilityDecision.reason ?? 'refresh-disabled',
      status: 503,
      extra: {
        clientVersion: capabilityDecision.clientVersion,
        matchedRuleIds: capabilityDecision.matchedRuleIds.join(','),
        rolloutBucket: capabilityDecision.rolloutBucket,
      },
    });
    logWidgetEvent('widget_summary_fetch_failure', {
      userId: device.user_id,
      deviceId: device.id,
      instanceId: body.instanceId ?? null,
      platform: body.platform ?? null,
      code: 'WIDGET_REFRESH_DISABLED',
      status: 503,
    });
    return summaryResponse(responseHeaders, 503, {
      error: 'Widget refresh is disabled',
      code: 'WIDGET_REFRESH_DISABLED',
      degradedReasons: ['refresh-disabled'],
      capabilities: publicCapabilities,
      warnings: ['open-app-to-finish-setup'],
      ...(body.pushToken !== undefined
        ? { pushTokenStatus: 'rejected', pushTokenRetryable: false }
        : {}),
    });
  }

  let pushTokenStatus: 'registered' | 'retryable-failure' | 'rejected' | null = null;
  let pushTokenRetryable = false;
  let pushTokenAcceptedAt: string | null = null;
  const pushTokenRegistrationRequested = body.pushToken !== undefined;
  const pushTokenRegistrationAllowed = pushTokenRegistrationRequested
    && capabilityDecision.pushAllowed
    && clientSupportsPush;
  if (pushTokenRegistrationRequested && !pushTokenRegistrationAllowed) {
    pushTokenStatus = 'rejected';
    pushTokenRetryable = false;
    shouldRepairPushToken = false;
  } else if (pushTokenRegistrationAllowed) {
    // The response carries the explicit pending-token registration state, so
    // the older missing-token warning would contradict a successful result.
    shouldRepairPushToken = false;
  }

  const finalizeBinding = async (): Promise<Response | null> => {
    // Lock and revalidate device -> instance, and commit an optional push-token
    // preimage CAS in the same transaction. A failed finalizer can therefore
    // never leave a token write behind that authorization did not accept.
    const finalizeArgs: Record<string, unknown> = {
      p_device_id: device.id,
      p_user_id: device.user_id,
      p_platform: body.platform,
      p_installation_id: device.installation_id,
      p_secret_hash: device.secret_hash,
      p_token_hash: parsedToken ? null : tokenHash,
      p_require_null_token_hash: Boolean(parsedToken),
      p_binding_generation: device.binding_generation,
      p_capabilities: nextDeviceCapabilities,
      p_instance_id: instance.id,
      p_host_instance_id: body.hostInstanceId,
    };
    if (pushTokenRegistrationAllowed) {
      finalizeArgs.p_push_token = body.pushToken;
      finalizeArgs.p_expected_push_token = device.push_token ?? null;
    }
    const finalizePromise = pushTokenRegistrationAllowed
      ? client.rpc('finalize_widget_summary_binding_v2', finalizeArgs)
      : client.rpc('finalize_widget_summary_binding', finalizeArgs);
    const { data: finalizeData, error: finalizeError } = await finalizePromise;
    const bindingFinalize = interpretWidgetBindingFinalizeResult(
      finalizeData,
      finalizeError?.message ?? null,
    );

    if (bindingFinalize.status === 'error') {
      console.warn('[WidgetSummary] failed to finalize binding touch', {
        deviceId: redactId(device.id),
        instanceId: redactId(instance.id),
        message: bindingFinalize.errorMessage,
      });
      return summaryTouchFailedResponse(responseHeaders, publicCapabilities);
    }

    if (bindingFinalize.status !== 'matched') {
      return summaryBindingMismatchResponse(
        responseHeaders,
        publicCapabilities,
        bindingFinalize.status === 'device_mismatch' ? 'device' : 'instance',
      );
    }

    if (pushTokenRegistrationAllowed) {
      const finalizePayload = isPlainObject(finalizeData) ? finalizeData : {};
      if (finalizePayload.push_token_status === 'registered') {
        pushTokenStatus = 'registered';
        pushTokenRetryable = false;
        shouldRepairPushToken = false;
        pushTokenAcceptedAt = typeof finalizePayload.push_token_accepted_at === 'string'
          ? finalizePayload.push_token_accepted_at
          : nowIso;
      } else if (finalizePayload.push_token_status === 'rejected') {
        pushTokenStatus = 'rejected';
        pushTokenRetryable = false;
        shouldRepairPushToken = false;
      } else {
        pushTokenStatus = 'retryable-failure';
        pushTokenRetryable = true;
      }
    }
    return null;
  };

  if (body.focusSessionListAfter !== undefined) {
    const pageSize = 20;
    const openSessions = client.from('focus_sessions')
      .select('id,started_at,updated_at,user_id')
      .eq('user_id', device.user_id)
      .is('ended_at', null)
      .order('id', { ascending: true })
      .limit(pageSize + 1);
    const { data, error } = await (body.focusSessionListAfter === null
      ? openSessions
      : openSessions.gt('id', body.focusSessionListAfter));
    if (error || !isOpenFocusPickerPage(data, device.user_id, body.focusSessionListAfter, pageSize + 1)) {
      return summaryResponse(responseHeaders, 500, {
        error: 'Failed to list open Focus sessions',
        code: 'FOCUS_SESSION_LIST_FAILED',
        degradedReasons: ['focus-session-list-failed'],
      });
    }
    const sessions = data.slice(0, pageSize).map(row => ({
      id: row.id,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
    }));
    const bindingFailure = await finalizeBinding();
    if (bindingFailure) return bindingFailure;

    return jsonResponse({
      focusSessionList: { sessions, nextAfter: data.length > pageSize ? sessions.at(-1)?.id : null },
      ...(pushTokenStatus !== null
        ? { pushTokenStatus, pushTokenRetryable, ...(pushTokenAcceptedAt ? { pushTokenAcceptedAt } : {}) }
        : {}),
    }, responseHeaders, 200);
  }

  const hydrationStart = performance.now();
  // Gate and Dock aggregates do not select a Focus session. Resolve the
  // owner-scoped session independently and in parallel with those aggregates.
  const openSessions = client.from('focus_sessions')
    .select('id,updated_at,session_state')
    .eq('user_id', device.user_id)
    .is('ended_at', null);
  const [wave1RpcResult, activeFocusSessionsResult] = await Promise.all([
    client.rpc('widget_summary_wave1', {
      p_user_id: device.user_id,
      p_today: todayIsoDate,
      p_preview_limit: MAX_BLACK_BOX_PREVIEW_COUNT,
    }),
    body.focusSessionId ? openSessions.eq('id', body.focusSessionId).limit(1) : openSessions.limit(2),
  ]);

  if (wave1RpcResult.error) {
    console.error('[WidgetSummary] widget_summary_wave1 rpc failed', {
      userId: redactId(device.user_id),
      message: wave1RpcResult.error.message,
    });
    return summaryResponse(responseHeaders, 500, {
      error: 'Failed to load widget summary',
      code: 'SUMMARY_LOAD_FAILED',
      degradedReasons: ['summary-load-failed'],
      capabilities: publicCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  interface Wave1Payload {
    accessibleProjectIds: string[];
    pendingBlackBoxCount: number;
    unreadBlackBoxCount: number;
    nextGateReviewAt: string | null;
    blackBoxPreview: BlackBoxRow[];
    blackBoxWatermark: string | null;
    focusSessionsWatermark: string | null;
    focusSession: { id?: string } | null;
    dockCount: number;
    dockWatermark: string | null;
  }
  const wave1 = (wave1RpcResult.data ?? {}) as Partial<Wave1Payload>;
  if (activeFocusSessionsResult.error || !Array.isArray(activeFocusSessionsResult.data)) {
    return summaryResponse(responseHeaders, 500, {
      error: 'Failed to load open Focus sessions',
      code: 'FOCUS_SESSION_LOOKUP_FAILED',
      degradedReasons: ['focus-session-lookup-failed'],
    });
  }
  const openFocusRows = activeFocusSessionsResult.data as FocusSessionRow[];
  const onlyOpenSession = openFocusRows.length === 1 ? openFocusRows[0] : null;
  const latestLifecycleId = wave1.focusSession?.id;
  // Only the lifecycle-aware RPC orders by generation, including ended rows.
  // An unscoped refresh must not promote an older leftover session automatically.
  const lifecycleMismatch = !body.focusSessionId && onlyOpenSession !== null
    && normalizeIsoTimestamp(wave1.focusSessionsWatermark) !== null
    && typeof latestLifecycleId === 'string' && isUuidLike(latestLifecycleId)
    && latestLifecycleId !== onlyOpenSession.id;
  const latestSession = lifecycleMismatch ? null : onlyOpenSession;
  const focusSelectionReason = openFocusRows.length > 1
    ? 'ambiguous-active-session'
    : lifecycleMismatch
      ? 'focus-lifecycle-mismatch'
      : body.focusSessionId && !latestSession
        ? 'selected-focus-session-unavailable'
        : null;
  const focusSessionId = latestSession?.id ?? null;
  const focusSessionUpdatedAt = normalizeIsoTimestamp(latestSession?.updated_at ?? null);
  const accessibleProjectIds: string[] = Array.isArray(wave1.accessibleProjectIds) ? wave1.accessibleProjectIds : [];
  const rawPendingBlackBoxCount = typeof wave1.pendingBlackBoxCount === 'number' ? wave1.pendingBlackBoxCount : 0;
  const rawUnreadBlackBoxCount = typeof wave1.unreadBlackBoxCount === 'number' ? wave1.unreadBlackBoxCount : rawPendingBlackBoxCount;
  const nextGateReviewAt = normalizeIsoTimestamp(wave1.nextGateReviewAt ?? null);
  const rawBlackBoxPreviewRows: BlackBoxRow[] = Array.isArray(wave1.blackBoxPreview) ? wave1.blackBoxPreview : [];
  const normalizedBlackBoxGate = normalizeBlackBoxGateWave({
    pendingBlackBoxCount: rawPendingBlackBoxCount,
    unreadBlackBoxCount: rawUnreadBlackBoxCount,
    blackBoxPreviewRows: rawBlackBoxPreviewRows,
    todayIsoDate,
    nowIso,
  });
  const pendingBlackBoxCount = normalizedBlackBoxGate.pendingBlackBoxCount;
  const unreadBlackBoxCount = normalizedBlackBoxGate.unreadBlackBoxCount;
  const blackBoxPreviewRows = normalizedBlackBoxGate.blackBoxPreviewRows;
  const blackBoxWatermark = normalizeIsoTimestamp(wave1.blackBoxWatermark ?? null);
  const dockCountFromTasks: number = typeof wave1.dockCount === 'number' ? wave1.dockCount : 0;
  const dockTasksWatermark = normalizeIsoTimestamp(wave1.dockWatermark ?? null);
  const state = toFocusSessionState(latestSession?.session_state ?? null);
  const commandCenterSlots = resolveCommandCenterSlots(state);
  const primarySlot = pickPrimaryFocusSlot(commandCenterSlots);
  const visibleDockSlots = commandCenterSlots.filter(slot => slot !== primarySlot);
  const seenDockTaskIds = new Set<string>();
  const allDockSlots = [
    ...visibleDockSlots,
    ...(state.comboSelectTasks ?? []),
    ...(state.backupTasks ?? []),
  ].filter(slot => slot.focusStatus !== 'completed').filter(slot => {
    if (slot.taskId && slot.taskId === primarySlot?.taskId) {
      return false;
    }
    const taskId = slot.taskId;
    if (typeof taskId !== 'string' || taskId.length === 0) {
      return true;
    }
    if (seenDockTaskIds.has(taskId)) return false;
    seenDockTaskIds.add(taskId);
    return true;
  });
  const taskIds = uniqueIds([
    primarySlot?.taskId ?? null,
    ...allDockSlots.map(slot => slot.taskId),
  ]);
  const accessibleProjectIdSet = new Set(accessibleProjectIds);
  const projectIds = uniqueIds([
    primarySlot?.sourceProjectId ?? null,
    ...allDockSlots.map(slot => slot.sourceProjectId),
    ...blackBoxPreviewRows.map(row => row.project_id),
  ]).filter(id => accessibleProjectIdSet.has(id));
  const plannedProjectIds = new Set(projectIds);
  const lookupProjects = (ids: string[]) => collectWidgetSummaryRowsById<ProjectRow>(
    ids,
    chunk => client
      .from('projects')
      .select<ProjectRow[]>('id,title,updated_at')
      .in('id', chunk)
      .eq('owner_id', device.user_id)
      .is('deleted_at', null),
  );

  // Resolve known project references for Focus and Gate alongside the live task lookup.
  const needsTaskLookup = taskIds.length > 0 && accessibleProjectIdSet.size > 0;
  const [
    taskLookupResult,
    projectLookupResult,
  ] = await Promise.all([
    needsTaskLookup
      ? collectWidgetSummaryRowsById<TaskRow>(
          taskIds,
          chunk => client
            .from('tasks')
            .select<TaskRow[]>('id,title,project_id,updated_at')
            .in('id', chunk)
            .is('deleted_at', null),
        )
      : Promise.resolve({ data: [], error: null } as const),
    lookupProjects(projectIds),
  ]);

  if (taskLookupResult.error) {
    return summaryResponse(responseHeaders, 500, {
      error: 'Failed to validate task references',
      code: 'TASK_LOOKUP_FAILED',
      degradedReasons: ['task-lookup-failed'],
      capabilities: publicCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }
  const taskMap = new Map<string, TaskRow>();
  const additionalProjectIds = new Set<string>();
  for (const row of taskLookupResult.data ?? []) {
    if (!accessibleProjectIdSet.has(row.project_id)) continue;
    taskMap.set(row.id, row);
    // A task can move after its Focus snapshot or omit the source project.
    if (!plannedProjectIds.has(row.project_id)) additionalProjectIds.add(row.project_id);
  }

  const additionalProjectLookup = !projectLookupResult.error && additionalProjectIds.size > 0
    ? await lookupProjects([...additionalProjectIds])
    : { data: [], error: null } as const;
  if (projectLookupResult.error || additionalProjectLookup.error) {
    return summaryResponse(responseHeaders, 500, {
      error: 'Failed to validate project references',
      code: 'PROJECT_LOOKUP_FAILED',
      degradedReasons: ['project-lookup-failed'],
      capabilities: publicCapabilities,
      warnings: ['open-app-to-finish-setup'],
    });
  }

  const projectMap = new Map<string, ProjectRow>();
  for (const row of [...(projectLookupResult.data ?? []), ...(additionalProjectLookup.data ?? [])]) {
    if (accessibleProjectIdSet.has(row.id)) projectMap.set(row.id, row);
  }

  const toDockItem = (slot: FocusTaskSlotLike) => {
    const task = slot.taskId ? taskMap.get(slot.taskId) : null;
    const projectId = task?.project_id ?? slot.sourceProjectId ?? null;
    const project = projectId ? projectMap.get(projectId) ?? null : null;
    // 2026-04-19 inline 任务兼容：见上方 focusValid 同款说明，允许 inlineTitle 回退
    const hasInlineFallback = typeof slot.inlineTitle === 'string' && slot.inlineTitle.trim().length > 0;
    const validTask = slot.taskId ? (Boolean(task) || hasInlineFallback) : true;
    const validProject = projectId ? Boolean(project) : true;
    const valid = validTask && validProject;

    return {
      taskId: slot.taskId,
      projectId,
      title: task?.title ?? slot.inlineTitle ?? '未命名任务',
      projectTitle: project?.title ?? null,
      estimatedMinutes: slot.estimatedMinutes,
      isMaster: isMasterSlot(slot),
      valid,
      taskUpdatedAt: task?.updated_at ?? null,
      projectUpdatedAt: project?.updated_at ?? null,
    };
  };

  const toCommandCenterItem = (slot: FocusTaskSlotLike, position: number) => {
    const task = slot.taskId ? taskMap.get(slot.taskId) : null;
    const projectId = task?.project_id ?? slot.sourceProjectId ?? null;
    const project = projectId ? projectMap.get(projectId) ?? null : null;
    const hasInlineFallback = typeof slot.inlineTitle === 'string' && slot.inlineTitle.trim().length > 0;
    const validTask = slot.taskId ? (Boolean(task) || hasInlineFallback) : true;
    const validProject = projectId ? Boolean(project) : true;
    const waitEndAt = resolveWaitEndAt(slot);

    return {
      position,
      taskId: slot.taskId,
      projectId,
      title: task?.title ?? slot.inlineTitle ?? '未命名任务',
      projectTitle: project?.title ?? null,
      estimatedMinutes: slot.estimatedMinutes,
      waitMinutes: slot.waitMinutes ?? null,
      waitStartedAt: normalizeIsoTimestamp(slot.waitStartedAt ?? null),
      waitEndAt,
      waitExpired: isWaitExpiredSlot(slot),
      focusStatus: slot.focusStatus ?? null,
      isMain: isMasterSlot(slot),
      isFocused: slot.focusAuthorityAmbiguous !== true
        && (slot === primarySlot || slot.focusStatus === 'focusing'),
      valid: validTask && validProject,
    };
  };

  const dockItems = visibleDockSlots.map(toDockItem);
  const allDockItems = allDockSlots.map(toDockItem);
  const commandCenterItems = commandCenterSlots.map((slot, index) => toCommandCenterItem(slot, index + 1));

  const dockCount = allDockItems.length;
  const taskBackedDockCount = allDockItems.filter(item => item.taskId !== null).length;
  const backupCount = Math.max(dockCount - visibleDockSlots.length, 0);

  const focusTask = primarySlot?.taskId ? taskMap.get(primarySlot.taskId) ?? null : null;
  const focusProjectId = focusTask?.project_id ?? primarySlot?.sourceProjectId ?? null;
  const focusProject = focusProjectId ? projectMap.get(focusProjectId) ?? null : null;
  const hasRenderableFocusTarget = isRenderableFocusSlot(primarySlot);
  const blackBoxPreviews = blackBoxPreviewRows.map(row => {
    const content = typeof row.content === 'string' && row.content.trim().length > 0
      ? row.content.trim()
      : null;
    const projectId = row.project_id ?? null;
    return {
      entryId: row.id,
      projectId,
      projectTitle: projectId ? projectMap.get(projectId)?.title ?? null : null,
      content,
      isRead: row.is_read === true,
      createdAt: normalizeIsoTimestamp(row.created_at ?? null),
      updatedAt: normalizeIsoTimestamp(row.updated_at ?? null),
      valid: content !== null,
    };
  });
  const gatePreview = blackBoxPreviews[0] ?? {
    entryId: null,
    projectId: null,
    projectTitle: null,
    content: null,
    isRead: false,
    createdAt: null,
    updatedAt: null,
    valid: false,
  };
  // 2026-04-19 inline 任务兼容：dock 里的 inline/dock-created 任务（sourceBlockType=text、
  // sourceProjectId=null、有 inlineTitle）的 taskId 是客户端生成的 UUID，不会在 tasks 表里命中。
  // 过去这种情况被当作 soft-delete 导致 focus.active=false，widget 错误降级到 gate/dock 视图。
  // 这里允许 inlineTitle 作为 fallback 把它当作有效的 focus target。
  const focusHasInlineFallback = hasRenderableFocusTarget
    && typeof primarySlot?.inlineTitle === 'string'
    && primarySlot.inlineTitle.trim().length > 0;
  const focusTaskMissing = Boolean(primarySlot?.taskId) && !focusTask;
  const focusTaskIsInline = focusTaskMissing && focusHasInlineFallback;
  const focusValid = hasRenderableFocusTarget
    ? (
        (primarySlot.taskId ? (Boolean(focusTask) || focusTaskIsInline) : true)
        && (focusProjectId ? Boolean(focusProject) : true)
      )
    : false;
  const hasSoftDeleteTarget = dockItems.some(item => !item.valid)
    || (focusTaskMissing && !focusTaskIsInline)
    || Boolean(focusProjectId && !focusProject);
  const entryUrl = buildEntryUrlFromContext({
    forceWorkspaceFallback: hasSoftDeleteTarget,
    focusValid,
    focusTaskId: primarySlot?.taskId ?? null,
    focusProjectId,
    dockItems,
  });

  const degradedReasons = [
    ...(hasSoftDeleteTarget ? ['soft-delete-target'] : []),
    ...(focusSelectionReason ? [focusSelectionReason] : []),
  ];

  if (shouldRepairPushToken) {
    degradedReasons.push('push-token-missing');
  }

  const consistencyState = dockCountFromTasks === taskBackedDockCount ? 'aligned' : 'drifted';
  if (consistencyState === 'drifted') {
    degradedReasons.push('dock-count-drift');
  }

  const summaryVersionCursor = buildSummaryVersionCursor({
    latestSessionUpdatedAt: latestSession?.updated_at ?? null,
    focusSessionsWatermark: wave1.focusSessionsWatermark,
    dockTasksWatermark,
    blackBoxWatermark,
    focusTaskUpdatedAt: focusTask?.updated_at ?? null,
    focusProjectUpdatedAt: focusProject?.updated_at ?? null,
    dockTaskUpdatedAts: allDockItems.map(item => item.taskUpdatedAt),
    dockProjectUpdatedAts: allDockItems.map(item => item.projectUpdatedAt),
  });

  const cloudUpdatedAt = summaryVersionCursor;
  const ageMinutes = cloudUpdatedAt
    ? Math.max(0, Math.floor((Date.now() - new Date(cloudUpdatedAt).getTime()) / 60000))
    : Number.POSITIVE_INFINITY;
  const freshnessState: WidgetFreshnessState = ageMinutes <= limits.freshThresholdMinutes
    ? 'fresh'
    : ageMinutes <= limits.agingThresholdMinutes
      ? 'aging'
      : 'stale';

  const summarySignature = await sha256Hex(JSON.stringify({
    focus: {
      focusSessionId,
      focusSessionUpdatedAt,
      active: state.isActive === true && focusValid,
      taskId: primarySlot?.taskId ?? null,
      projectId: focusProjectId,
      projectTitle: focusProject?.title ?? null,
      title: focusTask?.title ?? primarySlot?.inlineTitle ?? null,
      remainingMinutes: primarySlot?.estimatedMinutes ?? null,
      isMaster: isMasterSlot(primarySlot),
      valid: focusValid,
    },
    dock: {
      count: dockCount,
      countFromTasks: dockCountFromTasks,
      items: dockItems.map(item => ({
        taskId: item.taskId,
        projectId: item.projectId,
        title: item.title,
        projectTitle: item.projectTitle,
        estimatedMinutes: item.estimatedMinutes,
        isMaster: item.isMaster,
        valid: item.valid,
      })),
    },
    commandCenter: {
      slots: commandCenterItems,
      mainTaskId: commandCenterItems.find(item => item.isMain)?.taskId ?? null,
      focusedTaskId: primarySlot?.taskId ?? null,
      backupCount,
    },
    blackBox: {
      pendingCount: pendingBlackBoxCount ?? 0,
      unreadCount: unreadBlackBoxCount ?? 0,
      nextReviewAt: nextGateReviewAt,
      previews: blackBoxPreviews,
      gatePreview,
    },
    degradedReasons,
    consistencyState,
  }));

  const summaryVersion = buildSummaryVersion(summaryVersionCursor, summarySignature);
  const summaryVersionRegressed = isSummaryVersionRegressed(body.lastKnownSummaryVersion, summaryVersion);

  if (summaryVersionRegressed) {
    degradedReasons.push('summary-version-regressed');
  }

  const trustState: WidgetTrustState = summaryVersionRegressed
    ? 'untrusted'
    : degradedReasons.length === 0
      ? 'verified'
      : 'provisional';

  const summary = buildSummaryEnvelope({
    summaryVersion,
    cloudUpdatedAt,
    freshnessState,
    trustState,
    sourceState: 'cloud-confirmed' as WidgetSourceState,
    consistencyState,
    degradedReasons,
    capabilities: publicCapabilities,
    entryUrl,
    focus: {
      focusSessionId,
      focusSessionUpdatedAt,
      active: state.isActive === true && focusValid,
      taskId: primarySlot?.taskId ?? null,
      projectId: focusProjectId,
      projectTitle: focusProject?.title ?? null,
      title: focusTask?.title ?? primarySlot?.inlineTitle ?? null,
      remainingMinutes: primarySlot?.estimatedMinutes ?? null,
      isMaster: isMasterSlot(primarySlot),
      valid: focusValid,
    },
    dock: {
      count: dockCount,
      countFromTasks: dockCountFromTasks,
      items: dockItems.map(({ taskUpdatedAt: _taskUpdatedAt, projectUpdatedAt: _projectUpdatedAt, ...item }) => item),
    },
    commandCenter: {
      slots: commandCenterItems,
      mainTaskId: commandCenterItems.find(item => item.isMain)?.taskId ?? null,
      focusedTaskId: primarySlot?.taskId ?? null,
      backupCount,
    },
    blackBox: {
      pendingCount: pendingBlackBoxCount ?? 0,
      unreadCount: unreadBlackBoxCount ?? 0,
      nextReviewAt: nextGateReviewAt,
      previews: blackBoxPreviews,
      gatePreview,
    },
    warnings: [
      'cloud-state-only',
      ...(shouldRepairPushToken ? ['open-app-to-restore-push'] : []),
      ...(focusSelectionReason === 'ambiguous-active-session' ? [focusSelectionReason] : []),
      ...(!latestSession && focusSelectionReason !== 'ambiguous-active-session' ? ['no-focus-session'] : []),
      ...(body.lastKnownSummaryVersion && body.lastKnownSummaryVersion === summaryVersion ? ['client-already-current'] : []),
      ...(summaryVersionRegressed ? ['summary-version-regressed'] : []),
    ],
  });

  const finalizeStart = performance.now();
  const bindingFailure = await finalizeBinding();
  if (bindingFailure) return bindingFailure;
  const completedAt = performance.now();
  const elapsedMs = (start: number, end: number) => Math.min(600_000, Math.max(0, Math.round(end - start)));

  logWidgetEvent('widget_summary_fetch_success', {
    userId: device.user_id,
    deviceId: device.id,
    instanceId: instance.id,
    platform: body.platform ?? null,
    bindingGeneration: device.binding_generation,
    trustState,
    freshnessState,
    sourceState: 'cloud-confirmed',
    degradedReasons: degradedReasons.length > 0 ? degradedReasons : null,
    summaryVersion,
    extra: {
      configMs: elapsedMs(configStart, admissionStart),
      admissionMs: elapsedMs(admissionStart, hydrationStart),
      hydrationMs: elapsedMs(hydrationStart, finalizeStart),
      finalizeMs: elapsedMs(finalizeStart, completedAt),
    },
  });
  if (freshnessState !== 'fresh') {
    logWidgetEvent('widget_stale_render', {
      userId: device.user_id,
      deviceId: device.id,
      instanceId: instance.id,
      platform: body.platform ?? null,
      freshnessState,
      trustState,
    });
  }
  if (trustState !== 'verified') {
    logWidgetEvent('widget_untrusted_render', {
      userId: device.user_id,
      deviceId: device.id,
      instanceId: instance.id,
      platform: body.platform ?? null,
      trustState,
      degradedReasons: degradedReasons.length > 0 ? degradedReasons : null,
    });
  }

  return jsonResponse({
    ...summary,
    ...(pushTokenStatus !== null
      ? { pushTokenStatus, pushTokenRetryable, ...(pushTokenAcceptedAt ? { pushTokenAcceptedAt } : {}) }
      : {}),
  }, responseHeaders, 200);
});
