const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type WidgetNotifySource = 'committed-db-webhook' | 'direct-notify';
type FocusLifecycleState = 'start' | 'end';

interface SemanticEventPayload {
  type?: unknown;
  table?: unknown;
  record?: Record<string, unknown> | null;
  old_record?: Record<string, unknown> | null;
  widget_focus_changed?: unknown;
}

function canonicalUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return UUID_PATTERN.test(normalized) ? normalized : null;
}

function hasEndedAt(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function resolveFocusLifecycleState(
  source: WidgetNotifySource,
  payload: SemanticEventPayload,
): FocusLifecycleState | null {
  if (payload.table !== 'focus_sessions') return null;
  const record = payload.record ?? null;
  const previous = payload.old_record ?? null;

  if (source === 'direct-notify') {
    if (payload.type !== 'UPDATE' || !record) return null;
    if (record.ended_at === null) return 'start';
    return hasEndedAt(record.ended_at) ? 'end' : null;
  }

  if (payload.type === 'INSERT') {
    return record?.ended_at === null ? 'start' : null;
  }

  if (payload.type === 'UPDATE') {
    // Focus session-state edits while the same session remains open are semantic
    // revisions of their own. Keeping their transport ids unique prevents a later
    // edit from being collapsed into the start notification.
    if (payload.widget_focus_changed === true) return null;
    if (!record || !previous) return null;
    if (previous.ended_at === null && record.ended_at === null) return null;
    if (previous.ended_at === null && hasEndedAt(record.ended_at)) return 'end';
    return null;
  }

  if (payload.type === 'DELETE') {
    return previous?.ended_at === null ? 'end' : null;
  }

  return null;
}

/**
 * Canonical identity for the two externally visible Focus lifecycle transitions.
 *
 * The PWA direct request and the committed database trigger describe the same
 * transition with independent transport ids and different server clocks. Their
 * semantic id therefore uses stable entity identity and lifecycle state, not a
 * request uuid or the database-managed updated_at value. All other widget events
 * return null and retain their transport-id idempotency.
 */
export function buildFocusSemanticEventId(
  source: WidgetNotifySource,
  payloadValue: unknown,
): string | null {
  if (typeof payloadValue !== 'object' || payloadValue === null || Array.isArray(payloadValue)) {
    return null;
  }
  const payload = payloadValue as SemanticEventPayload;
  const lifecycleState = resolveFocusLifecycleState(source, payload);
  if (!lifecycleState) return null;

  const record = payload.record ?? null;
  const previous = payload.old_record ?? null;
  const ownerId = canonicalUuid(record?.user_id) ?? canonicalUuid(previous?.user_id);
  const sessionId = canonicalUuid(record?.id) ?? canonicalUuid(previous?.id);
  if (!ownerId || !sessionId) return null;

  // V1 is deliberately human-readable and stable across the browser and Edge
  // runtime. Android accepts event ids up to 256 characters and dedupes by this
  // exact value until enqueue completes.
  return `widget-focus-v1:${ownerId}:${sessionId}:${lifecycleState}`;
}
