import type { Project } from '../models';
import {
  areProjectConflictDigestsEquivalent,
  createProjectConflictRecordFingerprint,
  matchesProjectConflictRecordFingerprint,
  type ConflictRecord,
  type PersistProjectConflictLocalHandoffRequirementInput,
  type ProjectConflictLocalHandoffIdentity,
  type ReserveProjectConflictLocalHandoffInput,
  type VerifyProjectConflictLocalHandoffInput,
  type AdvanceProjectConflictLocalHandoffInput,
  type ProjectConflictLocalHandoffMutationResult,
  type ProjectConflictLocalHandoffReservationResult,
} from './conflict-storage.helpers';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { projectArchiveJsonValue, projectArchiveUndefinedPaths, restoreProjectArchiveUndefined } from './project-conflict-archive-json.helpers';
import { projectConflictResolutionEvidence, type ProjectConflictResolutionSettlementInput } from './project-conflict-resolution-settlement.helpers';
import { mergeResolvedProjectState } from './project-operation-conflict-project-state';

const V1_PREFIX = 'remote-project-selection:v1:';
const V2_PREFIX = 'remote-project-selection:v2:';
interface RemoteSelection extends ProjectConflictResolutionSettlementInput {
  schemaVersion: 1 | 2;
  choice: 'remote-project-selection';
  archiveGuard?: 'aligned-confirmation';
  selectedProject: Project;
  localProjectAtSelection: Project;
  conflictRecord: ConflictRecord;
  reservationConflictRecord: ConflictRecord;
  reservationConflictUndefinedPaths: string[][];
}
export interface RemoteProjectSelection extends ProjectConflictLocalHandoffIdentity {
  selection: RemoteSelection;
  requiresAlignedArchiveQueueProof?: boolean;
}
const signature = (value: unknown): string => canonicalizePersistedValue(projectArchiveJsonValue(value));

/** The existing durable conflict handoff carries a local decision, with no replayable remote action. */
export function createRemoteProjectSelection(
  ownerUserId: string, conflictRecord: ConflictRecord, selectedProject: Project, localProject: Project,
  originalConflict: ConflictRecord = conflictRecord,
  options: { requiresAlignedArchiveQueueProof?: boolean } = {},
): RemoteProjectSelection {
  const reservationConflict = { ...conflictRecord, ownerUserId };
  const original = { ...originalConflict, ownerUserId };
  delete original.localHandoff;
  const requiresAlignedArchiveQueueProof = options.requiresAlignedArchiveQueueProof === true;
  const prefix = requiresAlignedArchiveQueueProof ? V2_PREFIX : V1_PREFIX;
  const selection: RemoteSelection = {
    schemaVersion: requiresAlignedArchiveQueueProof ? 2 : 1,
    choice: 'remote-project-selection', ownerUserId, projectId: conflictRecord.projectId,
    ...(requiresAlignedArchiveQueueProof ? { archiveGuard: 'aligned-confirmation' as const } : {}),
    actionId: crypto.randomUUID(), operationId: crypto.randomUUID(), payloadDigest: prefix,
    conflictFingerprint: createProjectConflictRecordFingerprint(original),
    conflictRecord: projectArchiveJsonValue(original), conflictRecordUndefinedPaths: projectArchiveUndefinedPaths(original),
    reservationConflictRecord: projectArchiveJsonValue(reservationConflict),
    reservationConflictUndefinedPaths: projectArchiveUndefinedPaths(reservationConflict),
    selectedProject: projectArchiveJsonValue(selectedProject), localProjectAtSelection: projectArchiveJsonValue(localProject),
  };
  const payloadDigest = prefix + JSON.stringify(selection);
  return { ownerUserId, projectId: selection.projectId, actionId: selection.actionId,
    operationId: selection.operationId, conflictFingerprint: createProjectConflictRecordFingerprint(reservationConflict),
    requiresAlignedArchiveQueueProof, payloadDigest, selection };
}

function hasValidRemoteSelectionHeader(selection: RemoteSelection, version: 1 | 2): boolean {
  if (selection.schemaVersion !== version || selection.choice !== 'remote-project-selection') return false;
  return version === 1
    ? selection.archiveGuard === undefined
    : selection.archiveGuard === 'aligned-confirmation';
}

export function readRemoteProjectSelection(record: ConflictRecord): RemoteProjectSelection | null {
  const handoff = record.localHandoff;
  const version = handoff?.payloadDigest.startsWith(V2_PREFIX) ? 2
    : handoff?.payloadDigest.startsWith(V1_PREFIX) ? 1 : null;
  if (!handoff || version === null) return null;
  const prefix = version === 2 ? V2_PREFIX : V1_PREFIX;
  try {
    const selection = JSON.parse(handoff.payloadDigest.slice(prefix.length)) as RemoteSelection;
    if (!hasValidRemoteSelectionHeader(selection, version)
      || selection.ownerUserId !== record.ownerUserId || selection.projectId !== record.projectId
      || selection.ownerUserId !== handoff.ownerUserId || selection.projectId !== handoff.projectId
      || selection.actionId !== handoff.actionId || selection.operationId !== handoff.operationId
      || !matchesProjectConflictRecordFingerprint(handoff.conflictFingerprint,
        restoreProjectArchiveUndefined(selection.reservationConflictRecord,
          selection.reservationConflictUndefinedPaths))
      || selection.selectedProject?.id !== record.projectId || selection.localProjectAtSelection?.id !== record.projectId
      || !Array.isArray(selection.selectedProject.tasks) || !Array.isArray(selection.selectedProject.connections)
      || !projectConflictResolutionEvidence({ ...selection, payloadDigest: handoff.payloadDigest })
      || createProjectConflictRecordFingerprint(projectArchiveJsonValue(record))
        !== createProjectConflictRecordFingerprint(selection.reservationConflictRecord)) return null;
    return { ownerUserId: handoff.ownerUserId, projectId: handoff.projectId, actionId: handoff.actionId,
      operationId: handoff.operationId, payloadDigest: handoff.payloadDigest,
      conflictFingerprint: handoff.conflictFingerprint,
      requiresAlignedArchiveQueueProof: version === 2, selection };
  } catch {
    // eslint-disable-next-line no-restricted-syntax -- Invalid durable decisions stay inspectable; never replace their evidence.
    return null;
  }
}

export type RemoteSettlementQueueState = 'clear' | 'pending' | 'unknown';

export interface RemoteProjectSettlementDeps {
  isCurrent: () => boolean;
  getCurrentProjects: () => Project[];
  hasPendingProjectActions: () => boolean;
  /** Confirmed owner-store knowledge for every remote settlement, including legacy selections. */
  getRemoteSettlementQueueState?: () => RemoteSettlementQueueState;
  /** Supersede project mutations after the remote choice is durably reserved. */
  supersedePendingProjectActions: () => boolean;
  getConflict: () => Promise<ConflictRecord | null>;
  persistRequirement: (input: PersistProjectConflictLocalHandoffRequirementInput) => Promise<ProjectConflictLocalHandoffMutationResult>;
  reserve: (input: ReserveProjectConflictLocalHandoffInput) => Promise<ProjectConflictLocalHandoffReservationResult>;
  verify: (input: VerifyProjectConflictLocalHandoffInput) => Promise<ProjectConflictLocalHandoffMutationResult>;
  advance: (input: AdvanceProjectConflictLocalHandoffInput) => Promise<ProjectConflictLocalHandoffMutationResult>;
  clearCompleted: (input: VerifyProjectConflictLocalHandoffInput) => Promise<ProjectConflictLocalHandoffMutationResult>;
  persistProjects: (projects: Project[], owner: string) => Promise<void>;
  publishProjects: (projects: Project[], owner: string) => void;
  settleDeadLetters: (input: ProjectConflictResolutionSettlementInput, isCurrent: () => boolean) => Promise<boolean>;
}

/** Await snapshot and archive commits before clearing this exact local decision. */
function requiresAlignedArchiveProof(
  input: RemoteProjectSelection,
  selection: RemoteSelection,
): boolean {
  return input.requiresAlignedArchiveQueueProof === true
    || selection.archiveGuard === 'aligned-confirmation';
}

function readRemoteSettlementQueueState(
  deps: RemoteProjectSettlementDeps,
): RemoteSettlementQueueState {
  try {
    const state = deps.getRemoteSettlementQueueState?.();
    return state === 'clear' || state === 'pending' ? state : 'unknown';
  } catch {
    return 'unknown';
  }
}

function queueKnowledgeAllowsSettlement(
  state: RemoteSettlementQueueState,
  requiresAlignedProof: boolean,
): boolean {
  return state !== 'unknown' && (!requiresAlignedProof || state === 'clear');
}

function canSupersedePendingActions(
  requiresProof: boolean,
  deps: RemoteProjectSettlementDeps,
): boolean {
  return !requiresProof && deps.supersedePendingProjectActions();
}

export async function settleRemoteProjectSelection(
  input: RemoteProjectSelection, deps: RemoteProjectSettlementDeps,
): Promise<boolean> {
  const { selection, requiresAlignedArchiveQueueProof: _suppliedProof, ...identity } = input;
  const requiresAlignedQueueProof = requiresAlignedArchiveProof(input, selection);
  const chosen = mergeResolvedProjectState(selection.selectedProject, selection.selectedProject, { pendingSync: false });
  const currentProjectMatches = (): boolean => {
    const current = deps.getCurrentProjects().find(project => project.id === input.projectId);
    return !current || signature(current) === signature(selection.localProjectAtSelection)
      || signature(current) === signature(chosen);
  };
  let allowedProjectViews: Set<string> | null = null;
  // A pending project mutation is allowed until the remote choice has been
  // durably reserved. Only then may that explicit choice supersede it.
  let requirePendingActionsClear = false;
  const isCurrent = (): boolean => {
    if (!deps.isCurrent()) return false;
    const queueState = readRemoteSettlementQueueState(deps);
    return queueKnowledgeAllowsSettlement(queueState, requiresAlignedQueueProof)
      && currentProjectMatches()
      && (!requirePendingActionsClear || queueState === 'clear')
      && (!allowedProjectViews || allowedProjectViews.has(signature(deps.getCurrentProjects())));
  };
  try {
    if (!isCurrent()) return false;
    let stored = await deps.getConflict();
    if (!isCurrent()) return false;
    if (!stored?.localHandoff) {
      const reservedConflict = restoreProjectArchiveUndefined(selection.reservationConflictRecord, selection.reservationConflictUndefinedPaths);
      const saved = await deps.persistRequirement({ ...identity, conflictRecord: reservedConflict });
      if (!isCurrent() || saved.status !== 'committed') return false;
    } else if (!sameSelection(stored, identity)) return false;
    const reserved = await deps.reserve({ ...identity, reservationId: crypto.randomUUID(), reservedAt: new Date().toISOString() });
    if (!isCurrent() || reserved.status !== 'committed') return false;
    const bound = { ...identity, reservationId: reserved.reservationId,
      expectedStoredConflictFingerprint: createProjectConflictRecordFingerprint(selection.reservationConflictRecord) };
    stored = await deps.getConflict();
    if (!isCurrent() || !stored || !sameSelection(stored, identity)) return false;
    if (stored.localHandoff?.state !== 'complete'
      && ((await deps.verify(bound)).status !== 'committed' || !isCurrent())) return false;
    if (deps.hasPendingProjectActions()) {
      if (!canSupersedePendingActions(requiresAlignedQueueProof, deps)) return false;
      requirePendingActionsClear = true;
      if (!isCurrent()) return false;
    }
    const projects = deps.getCurrentProjects();
    const nextProjects = projects.some(project => project.id === input.projectId)
      ? projects.map(project => project.id === input.projectId ? chosen : project)
      : [...projects, chosen];
    allowedProjectViews = new Set([signature(projects), signature(nextProjects)]);
    await deps.persistProjects(nextProjects, input.ownerUserId);
    if (!isCurrent()) return false;
    const afterSnapshot = await deps.getConflict();
    if (!isCurrent() || !afterSnapshot || !sameSelection(afterSnapshot, identity)) return false;
    if (!await deps.settleDeadLetters({ ...selection, payloadDigest: input.payloadDigest }, isCurrent) || !isCurrent()) return false;
    for (const [expectedState, nextState] of [['reserved', 'effects-applied'], ['effects-applied', 'complete']] as const) {
      if ((await deps.advance({ ...bound, expectedState, nextState, transitionedAt: new Date().toISOString() })).status !== 'committed'
        || !isCurrent()) return false;
    }
    deps.publishProjects(nextProjects, input.ownerUserId);
    if (!isCurrent()) return false;
    return (await deps.clearCompleted(bound)).status === 'committed' && isCurrent();
  } catch { return false; }
}

function sameSelection(record: ConflictRecord, identity: ProjectConflictLocalHandoffIdentity): boolean {
  const parsed = readRemoteProjectSelection(record);
  return !!parsed && parsed.actionId === identity.actionId && parsed.operationId === identity.operationId
    && areProjectConflictDigestsEquivalent(parsed.payloadDigest, identity.payloadDigest)
    && areProjectConflictDigestsEquivalent(parsed.conflictFingerprint, identity.conflictFingerprint);
}
