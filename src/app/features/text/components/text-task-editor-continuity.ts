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
  pendingSession = { ...session, capturedAt: now };
}

export function peekTextTaskEditorContinuity(
  identity: TextTaskEditorContinuityTaskIdentity,
  now = Date.now(),
): TextTaskEditorContinuitySession | null {
  if (!pendingSession) return null;
  if (now - pendingSession.capturedAt > CONTINUITY_TTL_MS
    || !matchesIdentity(pendingSession, identity)) {
    pendingSession = null;
    return null;
  }
  return pendingSession;
}

export function consumeTextTaskEditorContinuity(
  identity: TextTaskEditorContinuityTaskIdentity,
  session: TextTaskEditorContinuitySession,
  now = Date.now(),
): boolean {
  if (pendingSession !== session || !peekTextTaskEditorContinuity(identity, now)) return false;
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
