import { buildDurableLocalWriteFailureTelemetry } from './durable-local-write-failure-telemetry';
import { buildRecoveryExportFailureTelemetry } from './recovery-export-failure-telemetry';
import { buildSyncReconciliationTelemetry } from './sync-reconciliation-telemetry';

const REDACTED_VALUE = '[REDACTED]';
const MAX_TELEMETRY_REDACTION_DEPTH = 6;
const SENSITIVE_TELEMETRY_STRING_KEY_PATTERN =
  '(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token[_-]?hash|auth[_-]?token|api[_-]?key|apikey|code|password|passcode|secret|email)';
const NON_ACTIONABLE_EVENT_PATTERN = /chunkloaderror|failed to fetch.*chunk|loading chunk.*failed|failed to fetch dynamically imported module|jit compiler unavailable|needs to be compiled using the jit compiler|\bng0750\b|cannot read properties of undefined \(reading ['\u2018\u2019](?:factory|ondestroy)['\u2018\u2019]\)/i;
const EXPLICIT_OFFLINE_EVENT_PATTERN = /^(?:networkerror|(?:type)?error)\n(?:networkerror:\s*)?device is offline[.!]?$/i;
const OFFLINE_FETCH_EVENT_PATTERN = /^(?:(?:type)?error|typeerror)\n(?:failed to fetch|networkerror|load failed|network request failed)[.!]?$/i;
const CANCELLATION_EVENT_PATTERN = /^(?:(?:error|aborterror)\n)?(?:the (?:user )?operation was aborted|the user aborted a request|signal is aborted without reason|\u8bf7\u6c42\u88ab\u53d6\u6d88)[.!\u3002]?$/i;
const LOCAL_DEVELOPMENT_URL_PATTERN = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i;

type SentryEventFrameLike = {
  filename?: string | null;
  absPath?: string | null;
};

type SentryEventExceptionLike = {
  type?: string | null;
  value?: string | null;
  stacktrace?: {
    frames?: SentryEventFrameLike[];
  } | null;
};

export type SentryBeforeSendEventLike = {
  level?: string | null;
  message?: string | null;
  fingerprint?: string[];
  release?: string | null;
  environment?: string | null;
  tags?: unknown;
  extra?: Record<string, unknown> | null;
  contexts?: Record<string, unknown> | null;
  user?: unknown;
  breadcrumbs?: SentryBreadcrumbLike[];
  request?: {
    url?: string | null;
  } | null;
  exception?: {
    values?: SentryEventExceptionLike[];
  } | null;
};

/** Bounded-cardinality key; operation identity and customer text are never sent as tags. */
export function sentryEventBudgetKey(event: SentryBeforeSendEventLike): string {
  const exception = event.exception?.values?.[0];
  const frame = exception?.stacktrace?.frames?.at(-1);
  const tags = event.tags && typeof event.tags === 'object' ? event.tags as Record<string, unknown> : {};
  const localKey = tags.eventType === 'local_persistence_failure'
    ? ['local_persistence_failure', tags.operation, tags.stage, tags.reason, tags.entityType].join('|')
    : null;
  const text = localKey ?? event.fingerprint?.join('|')
    ?? [exception?.type, exception?.value ?? event.message, frame?.filename, frame?.absPath].join('|');
  return sanitizeTelemetryString(text)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .slice(0, 1024);
}

export type SentryBreadcrumbLike = {
  category?: string;
  message?: string;
  data?: Record<string, unknown>;
};

/** Only deliberate operational metadata enters Logs; never forward arbitrary console payloads. */
export function sanitizeBeforeSendLog<T extends { message: string; attributes?: Record<string, unknown> }>(log: T): T | null {
  const attrs = log.attributes;
  if (attrs?.eventType === 'expected_state') {
    const operation = normalizeExpectedStateOperation(attrs.operation);
    const status = normalizeExpectedStateStatus(attrs.status);
    if (!operation || !status) return null;
    return {
      ...log,
      message: `Expected state: ${status}`,
      attributes: { eventType: 'expected_state', operation, status },
    };
  }
  if (attrs?.eventType === 'performance_warning') {
    const vital = normalizePerformanceVital(attrs['web-vital']);
    const rating = normalizePerformanceRating(attrs.rating);
    const networkQuality = normalizePerformanceNetwork(attrs['network-quality']);
    if (!vital || rating !== 'poor' || !networkQuality) return null;
    return {
      ...log,
      message: `Performance warning: ${vital} exceeded threshold`,
      attributes: {
        eventType: 'performance_warning',
        'web-vital': vital,
        rating,
        'network-quality': networkQuality,
      },
    };
  }
  if (attrs?.eventType !== 'local_persistence_failure' && attrs?.eventType !== 'sync_reconciliation_pending' && attrs?.eventType !== 'recovery_export_failure') return null;
  const normalized = attrs.eventType === 'recovery_export_failure'
    ? buildRecoveryExportFailureTelemetry(attrs)
    : attrs.eventType === 'sync_reconciliation_pending'
    ? buildSyncReconciliationTelemetry({ version: 1, phase: attrs.phase, reason: attrs.reason, receipt: attrs.receipt })
    : buildDurableLocalWriteFailureTelemetry({
    operation: String(attrs.operation ?? ''), stage: String(attrs.stage ?? ''),
    reason: String(attrs.reason ?? ''), entityType: String(attrs.entityType ?? ''), status: 'failed',
    failurePath: String(attrs.failurePath ?? ''),
  });
  const attributes: Record<string, unknown> = { ...normalized.options.tags };
  // SDK-assigned attribution only; no arbitrary attributes or user data.
  for (const key of ['sentry.release', 'sentry.environment', 'sentry.sdk.name', 'sentry.sdk.version', 'sentry.origin']) {
    if (typeof attrs[key] === 'string') attributes[key] = sanitizeTelemetryString(attrs[key] as string);
  }
  return { ...log, message: normalized.message, attributes };
}

export function sanitizeBeforeSendEvent<T extends SentryBeforeSendEventLike>(event: T): T | null {
  if (shouldDropNonActionableSentryEvent(event)) {
    return null;
  }
  if (event.request?.url) {
    event.request.url = sanitizeUrlForTelemetry(event.request.url);
  }
  if (event.message) {
    event.message = sanitizeTelemetryString(event.message);
  }
  sanitizeEventExceptions(event);
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(breadcrumb => sanitizeBreadcrumb(breadcrumb));
  const tags = event.tags && typeof event.tags === 'object' ? event.tags as Record<string, unknown> : null;
  if (tags?.eventType === 'local_persistence_failure') {
    const normalized = buildDurableLocalWriteFailureTelemetry({ operation: String(tags.operation ?? ''),
      stage: String(tags.stage ?? ''), reason: String(tags.reason ?? ''), entityType: String(tags.entityType ?? ''), status: 'failed',
      failurePath: String(tags.failurePath ?? '') });
    event.message = normalized.message;
    event.tags = normalized.options.tags;
    event.fingerprint = normalized.options.fingerprint;
    event.contexts = undefined;
    event.extra = undefined;
    const eventWithBreadcrumbs = event as T & { breadcrumbs?: unknown };
    eventWithBreadcrumbs.breadcrumbs = undefined;
  }
  if (tags?.eventType === 'sync_reconciliation_pending') {
    const normalized = buildSyncReconciliationTelemetry({ version: 1, phase: tags.phase, reason: tags.reason, receipt: tags.receipt });
    event.message = normalized.message;
    event.tags = normalized.options.tags;
    event.fingerprint = normalized.options.fingerprint;
    event.contexts = undefined;
    event.extra = undefined;
    event.breadcrumbs = undefined;
    event.exception = undefined;
  }
  if (tags?.eventType === 'recovery_export_failure') {
    const normalized = buildRecoveryExportFailureTelemetry(tags);
    event.message = normalized.message;
    event.tags = normalized.options.tags;
    event.fingerprint = normalized.options.fingerprint;
    event.contexts = undefined;
    event.extra = undefined;
    event.breadcrumbs = undefined;
    event.exception = undefined;
    event.request = undefined;
  }
  event.user = sanitizeSentryEventUser(event.user);
  if (event.tags && typeof event.tags === 'object') {
    event.tags = redactTelemetryRecord(event.tags as Record<string, unknown>);
  }
  event.extra = redactTelemetryRecord(event.extra);
  event.contexts = redactTelemetryRecord(event.contexts);
  ensureStableSentryFingerprint(event);
  return event;
}

export function ensureStableSentryFingerprint(event: SentryBeforeSendEventLike): void {
  if (event.fingerprint && event.fingerprint.length > 0) return;
  const exceptions = event.exception?.values ?? [];
  if (exceptions.length === 0) return;
  const tags = event.tags && typeof event.tags === 'object'
    ? event.tags as Record<string, unknown>
    : {};
  const surface = normalizeTelemetryLabel(tags.surface ?? tags.component ?? tags.eventType) || 'app';
  const operation = normalizeTelemetryLabel(tags.operation ?? tags.eventType) || 'unknown';
  const errorType = normalizeTelemetryLabel(exceptions[0]?.type) || 'Error';
  const errorCode = normalizeTelemetryLabel(tags.errorCode ?? tags['nanoflow.error_code']);
  const releaseFamily = normalizeTelemetryLabel(event.release) || 'unknown-release';
  event.fingerprint = [
    'nanoflow',
    surface,
    operation,
    errorCode ? `${errorType}:${errorCode}` : errorType,
    releaseFamily,
  ];
}

function normalizeTelemetryLabel(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const normalized = sanitizeTelemetryString(String(value)).trim().toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!normalized || normalized.length > 64 || /^(?:object-object|undefined|null)$/.test(normalized)) return '';
  return normalized;
}

function normalizePerformanceVital(value: unknown): string {
  const allowed = ['LCP', 'FCP', 'INP', 'CLS', 'TTFB'];
  return typeof value === 'string' && allowed.includes(value) ? value : '';
}

function normalizePerformanceRating(value: unknown): string {
  return value === 'poor' ? 'poor' : '';
}

function normalizePerformanceNetwork(value: unknown): string {
  const allowed = ['fast', 'moderate', 'slow', 'offline', 'unknown'];
  return typeof value === 'string' && allowed.includes(value) ? value : '';
}

function normalizeExpectedStateOperation(value: unknown): string {
  const allowed = [
    'pushConnection', 'pushProject', 'pushTask', 'deleteTasks', 'deleteProjectFromCloud', 'sync.retry_queue',
    'sync.pulse', 'network.request', 'startup.recovery', 'pushBlackBoxEntry',
    'smartMerge', 'mergeTaskFields', 'task-replay',
  ];
  return typeof value === 'string' && allowed.includes(value) ? value : '';
}

function normalizeExpectedStateStatus(value: unknown): string {
  const allowed = ['conflict', 'rate-limited', 'offline', 'aborted', 'retrying', 'stale', 'superseded'];
  return typeof value === 'string' && allowed.includes(value) ? value : '';
}

export function sanitizeEventExceptions(event: SentryBeforeSendEventLike): void {
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) {
      exception.value = sanitizeTelemetryString(exception.value);
    }
  }
}

export function sanitizeBreadcrumb<T extends SentryBreadcrumbLike>(breadcrumb: T): T {
  if (breadcrumb.message) {
    breadcrumb.message = sanitizeTelemetryString(breadcrumb.message);
  }
  sanitizeNavigationBreadcrumbData(breadcrumb);
  if (breadcrumb.data) {
    breadcrumb.data = redactTelemetryRecord(breadcrumb.data);
  }
  return breadcrumb;
}

export function sanitizeNavigationBreadcrumbData(breadcrumb: SentryBreadcrumbLike): void {
  if (breadcrumb.category !== 'navigation' || !breadcrumb.data) return;
  for (const key of ['from', 'to']) {
    if (typeof breadcrumb.data[key] === 'string') {
      breadcrumb.data[key] = sanitizeUrlForTelemetry(breadcrumb.data[key]);
    }
  }
}

export function sanitizeUrlForTelemetry(rawUrl: string): string {
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'https://placeholder.invalid';
    const url = new URL(rawUrl, base);
    url.username = '';
    url.password = '';
    url.pathname = url.pathname.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[REDACTED_ID]');
    for (const key of [...url.searchParams.keys()]) {
      if (isSensitiveTelemetryKey(key)) {
        url.searchParams.set(key, REDACTED_VALUE);
      }
    }
    url.hash = '';
    return url.toString();
  } catch {
    return rawUrl.replace(/[?#].*$/, '');
  }
}

export function sanitizeTelemetryString(value: string): string {
  let sanitized = value.replace(/\[object Object\]/g, '[unserializable-object]');
  sanitized = sanitized.replace(/https?:\/\/[^\s"'<>]+/g, url => sanitizeUrlForTelemetry(url));
  sanitized = sanitized.replace(
    new RegExp(`\\b(${SENSITIVE_TELEMETRY_STRING_KEY_PATTERN})=([^&\\s'",}]+)`, 'gi'),
    '$1=[REDACTED]',
  );
  sanitized = sanitized.replace(
    new RegExp(`(["']?\\b${SENSITIVE_TELEMETRY_STRING_KEY_PATTERN}["']?\\s*:\\s*["']?)([^"',}\\s]+)(["']?)`, 'gi'),
    '$1[REDACTED]$3',
  );
  sanitized = sanitized.replace(
    /\b(authorization\s*[:=]\s*)(bearer|token)\s+[^\s"',}]+/gi,
    '$1$2 [REDACTED]',
  );
  sanitized = sanitized.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    '[REDACTED_JWT]',
  );
  sanitized = sanitized.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[REDACTED_ID]');
  return sanitized.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]');
}

export type ExpectedSentryDropState = {
  operation: 'network.request';
  status: 'offline' | 'aborted';
};

export function classifyExpectedSentryStateDrop(event: SentryBeforeSendEventLike): ExpectedSentryDropState | null {
  if (shouldDropNonActionableSentryEvent(event) === false) return null;
  if (isLocalDevelopmentEvent(event)) return null;
  const eventType = event.tags && typeof event.tags === 'object'
    ? (event.tags as Record<string, unknown>).eventType
    : undefined;
  if (eventType === 'local_persistence_failure' || eventType === 'chunk_load_recovery_failed'
    || eventType === 'sync_reconciliation_pending' || eventType === 'recovery_export_failure') return null;
  if (event.extra?.component === 'GlobalErrorHandler' && event.extra?.isFatal === true) return null;
  const eventText = collectRecoverableEventText(event).toLowerCase();
  if (!eventText) return null;
  if (EXPLICIT_OFFLINE_EVENT_PATTERN.test(eventText)
    || (typeof navigator !== 'undefined' && !navigator.onLine && OFFLINE_FETCH_EVENT_PATTERN.test(eventText))) {
    return { operation: 'network.request', status: 'offline' };
  }
  if (eventText.includes('browsernetworksuspendederror') || eventText.includes('browser network io suspended')) {
    return { operation: 'network.request', status: 'offline' };
  }
  if (CANCELLATION_EVENT_PATTERN.test(eventText)) {
    return { operation: 'network.request', status: 'aborted' };
  }
  return null;
}

export function shouldDropNonActionableSentryEvent(event: SentryBeforeSendEventLike): boolean {
  if (isLocalDevelopmentEvent(event)) {
    return true;
  }

  // A durable local persistence failure is actionable even when its context
  // includes a prior network-suspension diagnostic value.
  const eventType = event.tags && typeof event.tags === 'object'
    ? (event.tags as Record<string, unknown>).eventType
    : undefined;
  if (eventType === 'local_persistence_failure') {
    return false;
  }
  // Recovery has already failed: never hide the terminal report behind the
  // same chunk/JIT filter used for the initial automatically recovered event.
  const terminalStartupModuleFailure = event.extra?.component === 'main'
    && event.extra?.mechanism === 'startup-module-fetch-failed' && event.extra?.isFatal === true;
  if (eventType === 'chunk_load_recovery_failed' || terminalStartupModuleFailure
    || (event.extra?.component === 'GlobalErrorHandler' && event.extra?.isFatal === true)) {
    return false;
  }

  // Classify the actual failure, never incidental breadcrumbs/extra/URL strings.
  const eventText = collectRecoverableEventText(event).toLowerCase();
  if (!eventText) return false;

  if (EXPLICIT_OFFLINE_EVENT_PATTERN.test(eventText)
    || (typeof navigator !== 'undefined' && !navigator.onLine && OFFLINE_FETCH_EVENT_PATTERN.test(eventText))) {
    return true;
  }

  if (eventText.includes('browsernetworksuspendederror') || eventText.includes('browser network io suspended')) {
    return true;
  }

  // AbortError is also used for genuine IndexedDB failures. Only explicit
  // request/user cancellation text is noise, not the exception name alone.
  if (CANCELLATION_EVENT_PATTERN.test(eventText)) {
    return true;
  }

  return NON_ACTIONABLE_EVENT_PATTERN.test(eventText);
}

export function normalizeSentrySpanName(value: string): string {
  const trimmed = value.trim();
  const match = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s+(https?:\/\/.+)$/i.exec(trimmed);
  if (!match) {
    if (!trimmed.startsWith('/')) return sanitizeTelemetryString(value);
    const route = trimmed.split(/[?#]/, 1)[0];
    return `/${route.split('/').filter(Boolean).map(normalizeResourceSegment).join('/')}`;
  }
  let url: URL;
  try {
    url = new URL(match[2]);
  } catch {
    return sanitizeTelemetryString(value);
  }
  const origin = /(?:^|\.)nanoflow\.pages\.dev$/i.test(url.hostname) || /(?:^|\.)nanoflow\.app$/i.test(url.hostname)
    ? 'https://nanoflow.pages.dev'
    : url.origin;
  const segments = url.pathname.split('/').filter(Boolean);
  const prefix = /^(rest|functions|auth|storage)$/i.test(segments[0] || '') && segments[1] === 'v1'
    ? segments.splice(0, 2)
    : [];
  const resource = prefix[0]?.toLowerCase();
  const normalized = segments.map((segment, index) => {
    if (resource === 'rest') return index === 0 ? normalizeResourceSegment(segment) : ':record';
    if (resource === 'functions') return index === 0 ? normalizeResourceSegment(segment) : ':id';
    if (resource === 'storage') return index === 0 ? normalizeResourceSegment(segment) : ':object';
    return normalizeResourceSegment(segment);
  });
  const pathname = [...prefix, ...normalized].join('/');
  return `${match[1].toUpperCase()} ${origin}${pathname ? `/${pathname}` : ''}`;
}

function normalizeResourceSegment(segment: string): string {
  const decoded = (() => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  })();
  if (!decoded || decoded.length > 64
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded)
    || /^\d+$/.test(decoded)
    || /^[A-Za-z0-9_-]{24,}$/.test(decoded)
    || (decoded.length >= 12 && /[A-Za-z]/.test(decoded) && /\d/.test(decoded))) {
    return ':id';
  }
  return sanitizeTelemetryString(decoded).replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function sanitizeStreamedSpan<T extends Record<string, unknown>>(span: T): T {
  const safe = redactTelemetryRecord(span as Record<string, unknown>);
  if (typeof safe.name === 'string') safe.name = normalizeSentrySpanName(safe.name);
  const attributes = safe.attributes;
  if (attributes && typeof attributes === 'object' && !Array.isArray(attributes)) {
    const record = attributes as Record<string, unknown>;
    const op = record['sentry.op'];
    if (typeof op === 'string' && /^(?:http\.client|browser\.http|fetch|xhr)/i.test(op)
      && typeof safe.name === 'string') {
      const route = safe.name.split(/\s+/, 2)[1] || safe.name;
      record['http.route'] = route;
    }
  }
  return safe as T;
}

export function redactTelemetryRecord<T extends Record<string, unknown> | null | undefined>(record: T): T {
  if (!record) {
    return record;
  }
  return redactTelemetryValue(record) as T;
}

export function sanitizeSentryUser(user: { id: string; email?: string } | null): { id: string } | null {
  return user ? { id: user.id } : null;
}

export function sanitizeSentryEventUser(user: unknown): unknown {
  if (!user || typeof user !== 'object') {
    return user;
  }
  const { id, email: _email, ip_address: _ipAddress, username: _username, ...safeUser } =
    user as Record<string, unknown>;
  // Only this explicit account attribution may retain an opaque ID. Generic
  // nested `id` fields in business contexts are entity identity and are redacted.
  return { ...redactTelemetryRecord(safeUser), ...(typeof id === 'string' ? { id } : {}) };
}

function isSensitiveTelemetryKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return normalized.includes('token')
    || normalized.includes('secret')
    || normalized.includes('password')
    || normalized.includes('passcode')
    || normalized.includes('apikey')
    || normalized === 'authorization'
    || normalized.includes('email')
    || /^(?:id|projectids?|taskids?|entityids?|operationids?|actionids?|connectionids?|owneruserid|blobkey|payload|content|body|title|tasktitle|projectname)$/.test(normalized)
    || normalized === 'code';
}

function isLocalDevelopmentEvent(event: SentryBeforeSendEventLike): boolean {
  if (event.environment !== 'development') return false;
  const tags = event.tags && typeof event.tags === 'object'
    ? event.tags as Record<string, unknown>
    : null;
  if (event.level === 'fatal' || tags?.['nanoflow.terminal_exhaustion'] === 'true') {
    return false;
  }
  const url = event.request?.url ?? '';
  return LOCAL_DEVELOPMENT_URL_PATTERN.test(url);
}

function collectRecoverableEventText(event: SentryBeforeSendEventLike): string {
  const parts: string[] = [];
  const exceptions = event.exception?.values ?? [];
  if (exceptions.length === 0) {
    pushIfString(parts, event.message);
    const tags = event.tags as Record<string, unknown> | undefined;
    if (typeof tags?.errorType === 'string') pushIfString(parts, tags.errorType);
  }
  for (const exception of exceptions) {
    pushIfString(parts, exception.type);
    pushIfString(parts, exception.value);
  }
  return parts.join('\n');
}

function pushIfString(parts: string[], value: string | null | undefined): void {
  if (typeof value === 'string' && value.trim().length > 0) {
    parts.push(value);
  }
}

function redactTelemetryValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_TELEMETRY_REDACTION_DEPTH) {
    return REDACTED_VALUE;
  }
  if (Array.isArray(value)) {
    return value.map(item => redactTelemetryValue(item, depth + 1));
  }
  if (typeof value === 'string') {
    return sanitizeTelemetryString(value);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }

  const redacted: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveTelemetryKey(key)) {
      redacted[key] = REDACTED_VALUE;
      continue;
    }
    redacted[key] = redactTelemetryValue(nestedValue, depth + 1);
  }
  return redacted;
}
