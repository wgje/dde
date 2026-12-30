export interface FocusTaskSlotLike {
  slotId?: string;
  taskId?: string | null;
  sourceKind?: string | null;
  sourceProjectId?: string | null;
  sourceProjectIdExplicit?: boolean;
  inlineTitle?: string | null;
  estimatedMinutes?: number | null;
  waitMinutes?: number | null;
  waitStartedAt?: string | null;
  waitEndAt?: string | null;
  cognitiveLoad?: string | null;
  focusStatus?: string;
  zone?: string;
  zoneIndex?: number;
  isMaster?: boolean;
  [key: string]: unknown;
}

export interface DockEntryLike {
  taskId?: string | null;
  title?: string | null;
  sourceProjectId?: string | null;
  sourceProjectIdExplicit?: boolean;
  expectedMinutes?: number | null;
  waitMinutes?: number | null;
  waitStartedAt?: string | null;
  waitEndAt?: string | null;
  load?: string | null;
  status?: string;
  lane?: string;
  isMain?: boolean;
  dockedOrder?: number;
  manualOrder?: number | null;
  [key: string]: unknown;
}

export interface FocusSessionStateLike {
  schemaVersion?: number;
  sessionId?: string;
  sessionStartedAt?: number;
  isActive?: boolean;
  isFocusOverlayOn?: boolean;
  commandCenterOrderIds?: string[];
  commandCenterTasks?: FocusTaskSlotLike[];
  comboSelectTasks?: FocusTaskSlotLike[];
  backupTasks?: FocusTaskSlotLike[];
  [key: string]: unknown;
}

export interface DockSessionLike {
  mainTaskId?: string | null;
  comboSelectIds?: string[];
  backupIds?: string[];
  focusSessionId?: string;
  focusSessionStartedAt?: number;
  [key: string]: unknown;
}

export interface DockSnapshotLike {
  entries?: DockEntryLike[];
  focusMode?: boolean;
  session?: DockSessionLike;
  focusSessionState?: FocusSessionStateLike | null;
  savedAt?: string;
  [key: string]: unknown;
}

type FocusActionError = {
  ok: false;
  code: string;
  error: string;
};

export type PromoteSecondaryResult =
  | {
      ok: true;
      snapshot: DockSnapshotLike;
      mainTaskId: string | null;
      comboSelectIds: string[];
      backupIds: string[];
    }
  | FocusActionError;

export type FrontTaskActionResult =
  | {
      ok: true;
      snapshot: DockSnapshotLike;
      completedTaskId?: string;
      suspendedTaskId?: string;
      waitEndAt?: string;
      mainTaskId: string | null;
      comboSelectIds: string[];
      backupIds: string[];
    }
  | FocusActionError;

const COMBO_VISIBLE_LIMIT = 3;
const CONSOLE_VISIBLE_LIMIT = 4;
// Mirrors the tasks.wait_minutes constraint (1..14400) enforced by task sync RPCs.
export const FOCUS_WAIT_MINUTES_MIN = 1;
export const FOCUS_WAIT_MINUTES_MAX = 14_400;

export function isValidFocusWaitMinutes(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= FOCUS_WAIT_MINUTES_MIN
    && value <= FOCUS_WAIT_MINUTES_MAX;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCompletedEntry(entry: DockEntryLike): boolean {
  return entry.status === 'completed';
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function uniqueIds(ids: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (!isNonEmptyText(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function normalizeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeIsoText(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : value;
}

function hasExplicitSourceProjectId(source: {
  sourceProjectId?: string | null;
  sourceProjectIdExplicit?: boolean;
}): boolean {
  const validValue = source.sourceProjectId === null || typeof source.sourceProjectId === 'string';
  if (typeof source.sourceProjectIdExplicit === 'boolean') {
    return source.sourceProjectIdExplicit && validValue;
  }
  return Object.prototype.hasOwnProperty.call(source, 'sourceProjectId') && validValue;
}

function entryOrder(entry: DockEntryLike): number {
  return normalizeNumber(entry.manualOrder) ?? normalizeNumber(entry.dockedOrder) ?? Number.MAX_SAFE_INTEGER;
}

function sortEntriesByOrder(entries: DockEntryLike[]): DockEntryLike[] {
  return [...entries].sort((left, right) => {
    if (isCompletedEntry(left) && !isCompletedEntry(right)) return 1;
    if (isCompletedEntry(right) && !isCompletedEntry(left)) return -1;
    const orderDelta = entryOrder(left) - entryOrder(right);
    if (orderDelta !== 0) return orderDelta;
    return (taskIdOfEntry(left) ?? '').localeCompare(taskIdOfEntry(right) ?? '');
  });
}

function taskIdOfEntry(entry: DockEntryLike | undefined): string | null {
  return isNonEmptyText(entry?.taskId) ? entry.taskId : null;
}

type DockEntryScan = {
  ok: true;
  entries: DockEntryLike[];
  active: DockEntryLike[];
  activeIds: Set<string>;
  explicitMainTaskId: string | null;
  focusingTaskId: string | null;
};

function scanDockEntries(rawEntries: unknown): DockEntryScan | FocusActionError {
  if (!Array.isArray(rawEntries)) {
    return {
      ok: true,
      entries: [],
      active: [],
      activeIds: new Set<string>(),
      explicitMainTaskId: null,
      focusingTaskId: null,
    };
  }

  const entries: DockEntryLike[] = [];
  const active: DockEntryLike[] = [];
  const seenTaskIds = new Set<string>();
  const activeIds = new Set<string>();
  let explicitMainTaskId: string | null = null;
  let focusingTaskId: string | null = null;

  for (const rawEntry of rawEntries) {
    if (!isPlainObject(rawEntry)) {
      return {
        ok: false,
        code: 'INVALID_SESSION_STATE',
        error: 'dock entries must contain only objects',
      };
    }

    const entry = rawEntry as DockEntryLike;
    const taskId = taskIdOfEntry(entry);
    if (taskId) {
      if (seenTaskIds.has(taskId)) {
        return {
          ok: false,
          code: 'INVALID_SESSION_STATE',
          error: 'dock entries contain duplicate taskId values',
        };
      }
      seenTaskIds.add(taskId);
    }

    entries.push(entry);
    if (isCompletedEntry(entry)) continue;

    if (taskId) activeIds.add(taskId);
    active.push(entry);

    if (entry.isMain === true && taskId) {
      if (explicitMainTaskId !== null) {
        return {
          ok: false,
          code: 'INVALID_SESSION_STATE',
          error: 'focus snapshot has ambiguous main entries',
        };
      }
      explicitMainTaskId = taskId;
    }
    if (entry.status === 'focusing' && taskId && focusingTaskId === null) {
      focusingTaskId = taskId;
    }
  }

  return { ok: true, entries, active, activeIds, explicitMainTaskId, focusingTaskId };
}

function mapDockStatusToFocusStatus(status: string | undefined): string | undefined {
  switch (status) {
    case 'focusing': return 'focusing';
    case 'suspended_waiting': return 'suspend-waiting';
    case 'wait_finished': return 'wait-ended';
    case 'stalled': return 'stalled';
    case 'completed': return 'completed';
    case 'pending_start': return 'pending';
    default: return status;
  }
}

function addMinutesIso(baseIso: string, minutes: number): string {
  return new Date(new Date(baseIso).getTime() + minutes * 60_000).toISOString();
}

function slotTaskIds(slots: FocusTaskSlotLike[] | undefined): string[] {
  if (!Array.isArray(slots)) return [];
  return uniqueIds(slots.map(slot => slot.taskId));
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return uniqueIds(value.filter((item): item is string => typeof item === 'string'));
}

function isConsoleVisibleCandidate(entry: DockEntryLike): boolean {
  return entry.isMain === true
    || entry.status === 'focusing'
    || entry.lane === 'combo-select';
}

function resolveStableActiveOrder(snapshot: DockSnapshotLike, active: DockEntryLike[]): string[] {
  const activeIds = new Set<string>();
  for (const entry of active) {
    const taskId = taskIdOfEntry(entry);
    if (taskId) activeIds.add(taskId);
  }
  const existingState = isPlainObject(snapshot.focusSessionState) ? snapshot.focusSessionState : null;
  const orderedCandidates = uniqueIds([
    ...slotTaskIds(existingState?.comboSelectTasks),
    ...slotTaskIds(existingState?.backupTasks),
    ...stringArray(snapshot.session?.comboSelectIds),
    ...stringArray(snapshot.session?.backupIds),
    ...active
      .slice()
      .sort((left, right) => {
        const orderDelta = entryOrder(left) - entryOrder(right);
        if (orderDelta !== 0) return orderDelta;
        return (taskIdOfEntry(left) ?? '').localeCompare(taskIdOfEntry(right) ?? '');
      })
      .map(entry => taskIdOfEntry(entry)),
  ]);
  return orderedCandidates.filter(taskId => activeIds.has(taskId));
}

function resolveVisibleOrder(
  snapshot: DockSnapshotLike,
  active: DockEntryLike[],
  activeIds: Set<string>,
): string[] {
  const fromState = isPlainObject(snapshot.focusSessionState)
    ? stringArray(snapshot.focusSessionState.commandCenterOrderIds)
    : [];
  if (fromState.length > 0) {
    const visible = fromState
      .filter(taskId => activeIds.has(taskId))
      .slice(0, CONSOLE_VISIBLE_LIMIT);
    if (visible.length > 0) return visible;
    return resolveStableActiveOrder(snapshot, active).slice(0, CONSOLE_VISIBLE_LIMIT);
  }

  return active
    .filter(isConsoleVisibleCandidate)
    .slice()
    .sort((left, right) => {
      if (left.status === 'focusing' && right.status !== 'focusing') return -1;
      if (right.status === 'focusing' && left.status !== 'focusing') return 1;
      const orderDelta = entryOrder(left) - entryOrder(right);
      if (orderDelta !== 0) return orderDelta;
      return (taskIdOfEntry(left) ?? '').localeCompare(taskIdOfEntry(right) ?? '');
    })
    .map(entry => taskIdOfEntry(entry))
    .filter((taskId): taskId is string => taskId !== null)
    .slice(0, CONSOLE_VISIBLE_LIMIT);
}

function resolveMainTaskId(
  snapshot: DockSnapshotLike,
  activeIds: Set<string>,
  explicitMainTaskId: string | null,
  focusingTaskId: string | null,
): string | null {
  if (explicitMainTaskId) {
    return explicitMainTaskId;
  }

  const sessionMainTaskId = snapshot.session?.mainTaskId;
  if (isNonEmptyText(sessionMainTaskId) && activeIds.has(sessionMainTaskId)) {
    return sessionMainTaskId;
  }

  return focusingTaskId;
}

function resolveSecondaryOrder(snapshot: DockSnapshotLike, activeSecondary: DockEntryLike[]): string[] {
  return resolveStableActiveOrder(snapshot, activeSecondary);
}

function collectExistingSlots(state: FocusSessionStateLike | null): Map<string, FocusTaskSlotLike> {
  const slots = [
    ...(state?.commandCenterTasks ?? []),
    ...(state?.comboSelectTasks ?? []),
    ...(state?.backupTasks ?? []),
  ];
  const result = new Map<string, FocusTaskSlotLike>();
  for (const slot of slots) {
    const taskId = isNonEmptyText(slot.taskId) ? slot.taskId : null;
    if (taskId && !result.has(taskId)) {
      result.set(taskId, slot);
    }
  }
  return result;
}

function buildSlot(
  taskId: string,
  zone: 'command' | 'combo-select' | 'backup',
  zoneIndex: number,
  isMaster: boolean,
  slotByTaskId: Map<string, FocusTaskSlotLike>,
  entryByTaskId: Map<string, DockEntryLike>,
): FocusTaskSlotLike {
  const base = slotByTaskId.get(taskId) ?? {};
  const entry = entryByTaskId.get(taskId);
  const entryHasSourceProjectId = entry !== undefined && hasExplicitSourceProjectId(entry);
  const baseHasSourceProjectId = hasExplicitSourceProjectId(base);
  const sourceProjectIdExplicit = entry !== undefined
    ? entryHasSourceProjectId
    : baseHasSourceProjectId;
  const rawSourceProjectId = entry !== undefined ? entry.sourceProjectId : base.sourceProjectId;
  const sourceProjectId = sourceProjectIdExplicit && typeof rawSourceProjectId === 'string'
    ? rawSourceProjectId
    : null;
  const sourceKind = entry !== undefined
    ? (typeof entry.sourceKind === 'string' ? entry.sourceKind : null)
    : (typeof base.sourceKind === 'string' ? base.sourceKind : null);
  const hasEntryWaitMinutes = entry !== undefined
    && Object.prototype.hasOwnProperty.call(entry, 'waitMinutes');
  const hasEntryWaitStartedAt = entry !== undefined
    && Object.prototype.hasOwnProperty.call(entry, 'waitStartedAt');
  const hasEntryWaitEndAt = entry !== undefined
    && Object.prototype.hasOwnProperty.call(entry, 'waitEndAt');
  return {
    ...base,
    slotId: isNonEmptyText(base.slotId) ? base.slotId : taskId,
    taskId,
    sourceKind: sourceKind ?? undefined,
    sourceProjectId,
    sourceProjectIdExplicit,
    inlineTitle: base.inlineTitle ?? entry?.title ?? null,
    estimatedMinutes: base.estimatedMinutes ?? entry?.expectedMinutes ?? null,
    waitMinutes: hasEntryWaitMinutes
      ? normalizeNumber(entry?.waitMinutes)
      : normalizeNumber(base.waitMinutes),
    waitStartedAt: hasEntryWaitStartedAt
      ? normalizeIsoText(entry?.waitStartedAt)
      : normalizeIsoText(base.waitStartedAt),
    waitEndAt: hasEntryWaitEndAt
      ? normalizeIsoText(entry?.waitEndAt)
      : normalizeIsoText(base.waitEndAt),
    cognitiveLoad: base.cognitiveLoad ?? entry?.load ?? null,
    focusStatus: mapDockStatusToFocusStatus(entry?.status) ?? base.focusStatus,
    zone,
    zoneIndex,
    isMaster,
  };
}

function inactiveError(): FocusActionError {
  return { ok: false, code: 'FOCUS_INACTIVE', error: 'focus session is not active' };
}

function ensureMainVisibleInOrder(
  order: string[],
  mainTaskId: string | null,
  activeIds: Set<string>,
): string[] {
  const visible: string[] = [];
  const seen = new Set<string>();
  for (const taskId of uniqueIds(order)) {
    if (!activeIds.has(taskId) || seen.has(taskId)) continue;
    seen.add(taskId);
    visible.push(taskId);
    if (visible.length >= CONSOLE_VISIBLE_LIMIT) break;
  }
  if (!mainTaskId || !activeIds.has(mainTaskId) || seen.has(mainTaskId)) {
    return visible;
  }
  if (visible.length < CONSOLE_VISIBLE_LIMIT) {
    return [...visible, mainTaskId];
  }
  return [...visible.slice(0, CONSOLE_VISIBLE_LIMIT - 1), mainTaskId];
}

function normalizeFrontActionInput(snapshot: unknown): {
  ok: true;
  dockSnapshot: DockSnapshotLike;
  existingFocusState: FocusSessionStateLike | null;
  entries: DockEntryLike[];
  active: DockEntryLike[];
  activeIds: Set<string>;
  visibleOrder: string[];
  mainTaskId: string | null;
} | FocusActionError {
  if (!isPlainObject(snapshot)) {
    return { ok: false, code: 'INVALID_SESSION_STATE', error: 'focus session snapshot must be an object' };
  }

  const dockSnapshot = snapshot as DockSnapshotLike;
  const entryScan = scanDockEntries(dockSnapshot.entries);
  if (!entryScan.ok) return entryScan;

  const existingFocusState = isPlainObject(dockSnapshot.focusSessionState)
    ? dockSnapshot.focusSessionState
    : null;
  if (dockSnapshot.focusMode !== true && existingFocusState?.isActive !== true) {
    return inactiveError();
  }

  const visibleOrder = resolveVisibleOrder(dockSnapshot, entryScan.active, entryScan.activeIds);
  const mainTaskId = resolveMainTaskId(
    dockSnapshot,
    entryScan.activeIds,
    entryScan.explicitMainTaskId,
    entryScan.focusingTaskId,
  );
  return {
    ok: true,
    dockSnapshot,
    existingFocusState,
    entries: entryScan.entries,
    active: entryScan.active,
    activeIds: entryScan.activeIds,
    visibleOrder,
    mainTaskId,
  };
}

function buildFocusActionSnapshot(
  dockSnapshot: DockSnapshotLike,
  existingFocusState: FocusSessionStateLike | null,
  nextEntries: DockEntryLike[],
  nextVisibleOrder: string[],
  mainTaskId: string | null,
  savedAtIso: string,
): {
  snapshot: DockSnapshotLike;
  comboSelectIds: string[];
  backupIds: string[];
  mainTaskId: string | null;
} {
  const active = nextEntries.filter(entry => !isCompletedEntry(entry));
  if (active.length === 0) {
    return {
      snapshot: {
        ...dockSnapshot,
        entries: sortEntriesByOrder(nextEntries),
        focusMode: false,
        session: {
          ...(dockSnapshot.session ?? {}),
          mainTaskId: null,
          comboSelectIds: [],
          backupIds: [],
        },
        focusSessionState: null,
        savedAt: savedAtIso,
      },
      comboSelectIds: [],
      backupIds: [],
      mainTaskId: null,
    };
  }

  const activeTaskIds = new Set<string>();
  for (const entry of active) {
    const taskId = taskIdOfEntry(entry);
    if (taskId) activeTaskIds.add(taskId);
  }
  let normalizedVisibleOrder = uniqueIds(nextVisibleOrder)
    .filter(taskId => activeTaskIds.has(taskId))
    .slice(0, CONSOLE_VISIBLE_LIMIT);
  if (normalizedVisibleOrder.length === 0 && active.length > 0) {
    const fallbackFront = resolveStableActiveOrder(dockSnapshot, active)[0] ?? null;
    if (fallbackFront) normalizedVisibleOrder = [fallbackFront];
  }
  normalizedVisibleOrder = ensureMainVisibleInOrder(normalizedVisibleOrder, mainTaskId, activeTaskIds);

  const activeSecondary = active.filter(entry => {
    const taskId = taskIdOfEntry(entry);
    return taskId !== null && taskId !== mainTaskId && entry.isMain !== true;
  });
  const previousSecondaryOrder = resolveSecondaryOrder(dockSnapshot, activeSecondary);
  const visibleSecondaryIds = normalizedVisibleOrder.filter(taskId => taskId !== mainTaskId);
  const comboSelectIds = visibleSecondaryIds.slice(0, COMBO_VISIBLE_LIMIT);
  const comboSelectIdSet = new Set(comboSelectIds);
  const backupIds = uniqueIds(previousSecondaryOrder)
    .filter(taskId => taskId !== mainTaskId && !comboSelectIdSet.has(taskId));
  const visibleOrderIndex = new Map(normalizedVisibleOrder.map((taskId, index) => [taskId, index]));
  const backupOrder = new Map(backupIds.map((taskId, index) => [taskId, index]));

  const normalizedEntries = nextEntries.map(entry => {
    const taskId = taskIdOfEntry(entry);
    if (!taskId || isCompletedEntry(entry)) {
      return entry;
    }
    if (visibleOrderIndex.has(taskId)) {
      const visibleIndex = visibleOrderIndex.get(taskId)!;
      return {
        ...entry,
        lane: 'combo-select',
        isMain: taskId === mainTaskId,
        dockedOrder: visibleIndex,
        manualOrder: visibleIndex,
      };
    }
    if (backupOrder.has(taskId)) {
      const index = backupOrder.get(taskId)!;
      return {
        ...entry,
        lane: 'backup',
        isMain: false,
        dockedOrder: normalizedVisibleOrder.length + index,
        manualOrder: normalizedVisibleOrder.length + index,
        status: entry.status === 'focusing' ? 'stalled' : entry.status,
      };
    }
    return entry.isMain === true ? { ...entry, isMain: false } : entry;
  });
  const orderedEntries = sortEntriesByOrder(normalizedEntries);

  const entryByTaskId = new Map<string, DockEntryLike>();
  for (const entry of orderedEntries) {
    const taskId = taskIdOfEntry(entry);
    if (taskId) entryByTaskId.set(taskId, entry);
  }

  const slotByTaskId = collectExistingSlots(existingFocusState);
  const commandCenterTasks = mainTaskId
    ? [buildSlot(mainTaskId, 'command', 0, true, slotByTaskId, entryByTaskId)]
    : [];
  const comboSelectTasks = comboSelectIds.map((taskId, index) =>
    buildSlot(taskId, 'combo-select', index, false, slotByTaskId, entryByTaskId),
  );
  const backupTasks = backupIds.map((taskId, index) =>
    buildSlot(taskId, 'backup', index, false, slotByTaskId, entryByTaskId),
  );
  const sessionId = existingFocusState?.sessionId ?? dockSnapshot.session?.focusSessionId;
  const sessionStartedAt = existingFocusState?.sessionStartedAt ?? dockSnapshot.session?.focusSessionStartedAt;

  return {
    snapshot: {
      ...dockSnapshot,
      entries: orderedEntries,
      focusMode: true,
      session: {
        ...(dockSnapshot.session ?? {}),
        mainTaskId,
        comboSelectIds,
        backupIds,
        ...(sessionId ? { focusSessionId: sessionId } : {}),
        ...(typeof sessionStartedAt === 'number' ? { focusSessionStartedAt: sessionStartedAt } : {}),
      },
      focusSessionState: {
        ...(existingFocusState ?? {}),
        schemaVersion: 2,
        ...(sessionId ? { sessionId } : {}),
        ...(typeof sessionStartedAt === 'number' ? { sessionStartedAt } : {}),
        isActive: true,
        isFocusOverlayOn: existingFocusState?.isFocusOverlayOn ?? true,
        commandCenterOrderIds: normalizedVisibleOrder,
        commandCenterTasks,
        comboSelectTasks,
        backupTasks,
      },
      savedAt: savedAtIso,
    },
    comboSelectIds,
    backupIds,
    mainTaskId,
  };
}

function selectAutomaticSuccessor(
  visibleOrder: string[],
  activeEntries: DockEntryLike[],
): { nextFocusTaskId: string | null; visibleOrder: string[] } {
  const readyIds = new Set<string>();
  for (const entry of activeEntries) {
    const taskId = taskIdOfEntry(entry);
    if (taskId && (entry.status === 'pending_start' || entry.status === 'stalled' || entry.status === 'focusing')) {
      readyIds.add(taskId);
    }
  }

  const nextFocusTaskId = visibleOrder.find(taskId => readyIds.has(taskId)) ?? null;
  if (!nextFocusTaskId || visibleOrder[0] === nextFocusTaskId) {
    return { nextFocusTaskId, visibleOrder };
  }
  return {
    nextFocusTaskId,
    visibleOrder: [nextFocusTaskId, ...visibleOrder.filter(taskId => taskId !== nextFocusTaskId)],
  };
}

export function completeFrontTask(
  snapshot: unknown,
  expectedTaskId: string | null | undefined,
  savedAtIso: string,
): FrontTaskActionResult {
  const input = normalizeFrontActionInput(snapshot);
  if (!input.ok) return input;

  const currentFrontTaskId = input.visibleOrder[0] ?? null;
  if (!currentFrontTaskId) {
    return { ok: false, code: 'FOCUS_TARGET_NOT_FOUND', error: 'no front task in the command center' };
  }
  if (expectedTaskId && expectedTaskId !== currentFrontTaskId) {
    return { ok: false, code: 'FOCUS_TARGET_CHANGED', error: 'front task changed before action was applied' };
  }

  const activeByTaskId = new Map<string, DockEntryLike>();
  for (const entry of input.active) {
    const taskId = taskIdOfEntry(entry);
    if (taskId) activeByTaskId.set(taskId, entry);
  }
  const targetEntry = activeByTaskId.get(currentFrontTaskId) ?? null;
  if (!targetEntry) {
    return { ok: false, code: 'FOCUS_TARGET_NOT_FOUND', error: 'front task is not in the active dock' };
  }

  const targetWasMain = targetEntry.isMain === true || currentFrontTaskId === input.mainTaskId;
  const successor = selectAutomaticSuccessor(
    input.visibleOrder.filter(taskId => taskId !== currentFrontTaskId),
    input.active,
  );
  const nextMainTaskId = targetWasMain ? successor.nextFocusTaskId : input.mainTaskId;

  const nextEntries = input.entries.map(entry => {
    const taskId = taskIdOfEntry(entry);
    if (taskId === currentFrontTaskId) {
      return {
        ...entry,
        status: 'completed',
        isMain: false,
        waitMinutes: null,
        waitStartedAt: null,
        waitEndAt: null,
      };
    }
    if (!successor.nextFocusTaskId || !taskId || isCompletedEntry(entry)) return entry;
    if (taskId === successor.nextFocusTaskId) {
      return {
        ...entry,
        status: 'focusing',
        isMain: taskId === nextMainTaskId,
        waitMinutes: null,
        waitStartedAt: null,
        waitEndAt: null,
      };
    }
    return {
      ...entry,
      isMain: taskId === nextMainTaskId,
      status: entry.status === 'focusing' ? 'stalled' : entry.status,
    };
  });

  const rebuilt = buildFocusActionSnapshot(
    input.dockSnapshot,
    input.existingFocusState,
    nextEntries,
    successor.visibleOrder,
    nextMainTaskId,
    savedAtIso,
  );

  return {
    ok: true,
    snapshot: rebuilt.snapshot,
    completedTaskId: currentFrontTaskId,
    mainTaskId: rebuilt.mainTaskId,
    comboSelectIds: rebuilt.comboSelectIds,
    backupIds: rebuilt.backupIds,
  };
}

export function suspendFrontTask(
  snapshot: unknown,
  expectedTaskId: string | null | undefined,
  waitMinutes: number,
  savedAtIso: string,
  requestedWaitStartedAt?: string,
): FrontTaskActionResult {
  if (!isValidFocusWaitMinutes(waitMinutes)) {
    return {
      ok: false,
      code: 'INVALID_WAIT_MINUTES',
      error: 'waitMinutes must be a safe integer between 1 and 14400',
    };
  }
  const normalizedWaitMinutes = waitMinutes;

  const input = normalizeFrontActionInput(snapshot);
  if (!input.ok) return input;

  const currentFrontTaskId = input.visibleOrder[0] ?? null;
  if (!currentFrontTaskId) {
    return { ok: false, code: 'FOCUS_TARGET_NOT_FOUND', error: 'no front task in the command center' };
  }
  if (expectedTaskId && expectedTaskId !== currentFrontTaskId) {
    return { ok: false, code: 'FOCUS_TARGET_CHANGED', error: 'front task changed before action was applied' };
  }

  const targetEntry = input.active.find(entry => taskIdOfEntry(entry) === currentFrontTaskId) ?? null;
  if (!targetEntry) {
    return { ok: false, code: 'FOCUS_TARGET_NOT_FOUND', error: 'front task is not in the active dock' };
  }

  const waitStartedAt = requestedWaitStartedAt ?? savedAtIso;
  const waitEndAt = addMinutesIso(waitStartedAt, normalizedWaitMinutes);
  const successor = selectAutomaticSuccessor(
    input.visibleOrder.filter(taskId => taskId !== currentFrontTaskId),
    input.active,
  );
  const nextVisibleOrder = [...successor.visibleOrder, currentFrontTaskId].slice(0, CONSOLE_VISIBLE_LIMIT);

  const nextEntries = input.entries.map(entry => {
    const taskId = taskIdOfEntry(entry);
    if (taskId === currentFrontTaskId) {
      return {
        ...entry,
        status: 'suspended_waiting',
        waitMinutes: normalizedWaitMinutes,
        waitStartedAt,
        waitEndAt,
        isMain: entry.isMain === true,
        systemSelected: false,
      };
    }
    if (!taskId || isCompletedEntry(entry)) return entry;
    if (taskId === successor.nextFocusTaskId) {
      return {
        ...entry,
        status: 'focusing',
        waitMinutes: null,
        waitStartedAt: null,
        waitEndAt: null,
      };
    }
    return {
      ...entry,
      status: entry.status === 'focusing' ? 'stalled' : entry.status,
    };
  });

  const rebuilt = buildFocusActionSnapshot(
    input.dockSnapshot,
    input.existingFocusState,
    nextEntries,
    nextVisibleOrder,
    input.mainTaskId,
    savedAtIso,
  );

  return {
    ok: true,
    snapshot: rebuilt.snapshot,
    suspendedTaskId: currentFrontTaskId,
    waitEndAt,
    mainTaskId: rebuilt.mainTaskId,
    comboSelectIds: rebuilt.comboSelectIds,
    backupIds: rebuilt.backupIds,
  };
}

export function promoteSecondaryTaskToC2(
  snapshot: unknown,
  targetTaskId: string,
  savedAtIso: string,
): PromoteSecondaryResult {
  const input = normalizeFrontActionInput(snapshot);
  if (!input.ok) return input;

  const { dockSnapshot, existingFocusState, active, activeIds, visibleOrder, mainTaskId } = input;
  const activeByTaskId = new Map<string, DockEntryLike>();
  for (const entry of active) {
    const taskId = taskIdOfEntry(entry);
    if (taskId) activeByTaskId.set(taskId, entry);
  }
  const targetEntry = activeByTaskId.get(targetTaskId) ?? null;
  const currentFrontTaskId = visibleOrder[0] ?? null;
  if (currentFrontTaskId === targetTaskId) {
    return { ok: false, code: 'ALREADY_FRONT', error: 'task is already at the front of the command center' };
  }

  // 允许把备选区任务直接提入 C 位 #1。只要任务仍处于活跃停泊状态，就应参与换位。
  if (!targetEntry) {
    return { ok: false, code: 'SECONDARY_TASK_NOT_FOUND', error: 'task is not in the active dock' };
  }

  const activeSecondary = active.filter(entry => {
    const taskId = taskIdOfEntry(entry);
    return taskId !== null && taskId !== mainTaskId && entry.isMain !== true;
  });

  const previousOrder = resolveSecondaryOrder(dockSnapshot, activeSecondary);
  const nextVisibleOrder = ensureMainVisibleInOrder(
    uniqueIds([
      targetTaskId,
      ...visibleOrder.filter(taskId => taskId !== targetTaskId),
    ]),
    mainTaskId,
    activeIds,
  );
  const visibleSecondaryIds = nextVisibleOrder.filter(taskId => taskId !== mainTaskId);
  const comboSelectIds = visibleSecondaryIds.slice(0, COMBO_VISIBLE_LIMIT);
  const comboSelectIdSet = new Set(comboSelectIds);
  const backupIds = uniqueIds(previousOrder.filter(taskId => !comboSelectIdSet.has(taskId)));
  const backupOrder = new Map(backupIds.map((taskId, index) => [taskId, index]));
  const visibleOrderIndex = new Map(nextVisibleOrder.map((taskId, index) => [taskId, index]));

  const nextEntries = input.entries.map(entry => {
    const taskId = taskIdOfEntry(entry);
    if (!taskId || isCompletedEntry(entry)) return entry;
    if (visibleOrderIndex.has(taskId)) {
      const visibleIndex = visibleOrderIndex.get(taskId)!;
      if (taskId === targetTaskId) {
        return {
          ...entry,
          lane: 'combo-select',
          isMain: taskId === mainTaskId,
          dockedOrder: visibleIndex,
          manualOrder: visibleIndex,
          status: 'focusing',
          waitMinutes: null,
          waitStartedAt: null,
          waitEndAt: null,
        };
      }
      return {
        ...entry,
        lane: 'combo-select',
        isMain: taskId === mainTaskId,
        dockedOrder: visibleIndex,
        manualOrder: visibleIndex,
        status: entry.status === 'focusing' ? 'stalled' : entry.status,
      };
    }
    if (!backupOrder.has(taskId)) {
      return entry.isMain === true ? { ...entry, isMain: false } : entry;
    }
    const index = backupOrder.get(taskId)!;
    return {
      ...entry,
      lane: 'backup',
      isMain: false,
      dockedOrder: nextVisibleOrder.length + index,
      manualOrder: nextVisibleOrder.length + index,
      status: entry.status === 'focusing' ? 'stalled' : entry.status,
    };
  });
  const orderedEntries = sortEntriesByOrder(nextEntries);

  const entryByTaskId = new Map<string, DockEntryLike>();
  for (const entry of orderedEntries) {
    const taskId = taskIdOfEntry(entry);
    if (taskId) entryByTaskId.set(taskId, entry);
  }

  const slotByTaskId = collectExistingSlots(existingFocusState);
  const commandCenterTasks = mainTaskId
    ? [buildSlot(mainTaskId, 'command', 0, true, slotByTaskId, entryByTaskId)]
    : [];
  const comboSelectTasks = comboSelectIds.map((taskId, index) =>
    buildSlot(taskId, 'combo-select', index, false, slotByTaskId, entryByTaskId),
  );
  const backupTasks = backupIds.map((taskId, index) =>
    buildSlot(taskId, 'backup', index, false, slotByTaskId, entryByTaskId),
  );

  const sessionId = existingFocusState?.sessionId ?? dockSnapshot.session?.focusSessionId;
  const sessionStartedAt = existingFocusState?.sessionStartedAt ?? dockSnapshot.session?.focusSessionStartedAt;

  return {
    ok: true,
    snapshot: {
      ...dockSnapshot,
      entries: orderedEntries,
      focusMode: true,
      session: {
        ...(dockSnapshot.session ?? {}),
        mainTaskId,
        comboSelectIds,
        backupIds,
        ...(sessionId ? { focusSessionId: sessionId } : {}),
        ...(typeof sessionStartedAt === 'number' ? { focusSessionStartedAt: sessionStartedAt } : {}),
      },
      focusSessionState: {
        ...(existingFocusState ?? {}),
        schemaVersion: 2,
        ...(sessionId ? { sessionId } : {}),
        ...(typeof sessionStartedAt === 'number' ? { sessionStartedAt } : {}),
        isActive: true,
        isFocusOverlayOn: existingFocusState?.isFocusOverlayOn ?? true,
        commandCenterOrderIds: nextVisibleOrder,
        commandCenterTasks,
        comboSelectTasks,
        backupTasks,
      },
      savedAt: savedAtIso,
    },
    mainTaskId,
    comboSelectIds,
    backupIds,
  };
}
