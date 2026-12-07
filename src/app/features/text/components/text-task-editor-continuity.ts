/**
 * Ephemeral, owner-fenced editing intent for a passive Text editor remount.
 *
 * This is intentionally memory-only: it bridges the destroy/recreate gap inside one render pass,
 * never restores across a reload, and expires quickly so stale intent cannot steal focus later.
 */
export type TextTaskEditorContinuityField = 'title' | 'content';

export interface TextTaskEditorContinuityTaskIdentity {
  userId: string | null;
  projectId: string | null;
  ownerGeneration: number;
  taskId: string;
}

export interface TextTaskEditorContinuitySession extends TextTaskEditorContinuityTaskIdentity {
  field: TextTaskEditorContinuityField;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: 'forward' | 'backward' | 'none';
  composing: boolean;
  capturedAt: number;
}

const CONTINUITY_TTL_MS = 3000;
let pendingSession: TextTaskEditorContinuitySession | null = null;

export function captureTextTaskEditorContinuity(
  session: Omit<TextTaskEditorContinuitySession, 'capturedAt'>,
  now = Date.now(),
): void {
  pendingSession = hasCompleteIdentity(session) ? { ...session, capturedAt: now } : null;
}

export function peekTextTaskEditorContinuity(
  identity: TextTaskEditorContinuityTaskIdentity,
  now = Date.now(),
): TextTaskEditorContinuitySession | null {
  if (!hasCompleteIdentity(identity) || !pendingSession) return null;
  if (now - pendingSession.capturedAt > CONTINUITY_TTL_MS) {
    pendingSession = null;
    return null;
  }
  // Other cards probe with their own task id; a mismatch is not ownership of this token.
  return matchesIdentity(pendingSession, identity) ? pendingSession : null;
}

export function consumeTextTaskEditorContinuity(
  identity: TextTaskEditorContinuityTaskIdentity,
  session: TextTaskEditorContinuitySession,
  now = Date.now(),
): boolean {
  if (!session || pendingSession !== session || !peekTextTaskEditorContinuity(identity, now)) return false;
  pendingSession = null;
  return true;
}

export function clearTextTaskEditorContinuity(): void {
  pendingSession = null;
}

function matchesIdentity(
  session: TextTaskEditorContinuityTaskIdentity,
  identity: TextTaskEditorContinuityTaskIdentity,
): boolean {
  return session.userId === identity.userId
    && session.projectId === identity.projectId
    && session.ownerGeneration === identity.ownerGeneration
    && session.taskId === identity.taskId;
}

function hasCompleteIdentity(identity: TextTaskEditorContinuityTaskIdentity): boolean {
  return typeof identity.userId === 'string' && identity.userId.length > 0
    && typeof identity.projectId === 'string' && identity.projectId.length > 0
    && Number.isInteger(identity.ownerGeneration)
    && typeof identity.taskId === 'string' && identity.taskId.length > 0;
}