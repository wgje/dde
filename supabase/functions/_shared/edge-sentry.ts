/// <reference lib="deno.ns" />
import * as Sentry from "@sentry/deno";

const SENTRY_FLUSH_TIMEOUT_MS = 2_000;
const MAX_DIAGNOSTIC_TEXT_LENGTH = 512;
const MAX_TELEMETRY_DEPTH = 5;
const MAX_TELEMETRY_ITEMS = 100;
const CONTROLLED_ERROR_CODE_HEADER = "x-nanoflow-error-code";
const FILTERED = "[Filtered]";
const SENSITIVE_TELEMETRY_KEY =
  /(?:authorization|bearer|cookie|password|secret|token|api[_-]?key|session|(?:project|task|connection|action|operation|entity|installation|device)[_-]?id\b)/i;

export type EdgeRequestHandler = (
  request: Request,
) => Response | Promise<Response>;

// Request-local association: never expose diagnostics in response headers/body or share a
// mutable "last error" between concurrent requests. The response controls the lifetime.
const responseFailures = new WeakMap<Response, unknown>();
const semanticFailures = new WeakMap<Response, EdgeSentrySemanticFailure>();
const SEMANTIC_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const SEMANTIC_DEDUPE_MAX_ENTRIES = 64;
const SEMANTIC_COUNT_FIELDS_MAX = 16;
const SEMANTIC_COUNT_VALUE_MAX = 1_000_000;
const UNSAFE_SEMANTIC_COUNT_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export interface EdgeSentrySemanticFailure {
  operation: string;
  code: string;
  firstCause?: unknown;
  level?: "warning" | "error";
  count?: number;
  counts?: Readonly<Record<string, number>>;
}

interface SemanticDedupeState {
  lastReportedAtMs: number;
  suppressedCount: number;
  suppressedCounts: Record<string, number>;
}

export class EdgeSentrySemanticDedupe {
  private readonly states = new Map<string, SemanticDedupeState>();

  constructor(
    private readonly windowMs = SEMANTIC_DEDUPE_WINDOW_MS,
    private readonly maxEntries = SEMANTIC_DEDUPE_MAX_ENTRIES,
  ) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError("semantic dedupe window must be positive");
    }
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError("semantic dedupe capacity must be positive");
    }
  }

  shouldReport(
    key: string,
    nowMs: number,
    count: number,
    counts: Record<string, number>,
  ): { report: false } | {
    report: true;
    count: number;
    suppressedCount: number;
    counts: Record<string, number>;
  } {
    const normalizedCount = normalizeSemanticCount(count);
    const existing = this.states.get(key);
    if (existing && nowMs >= existing.lastReportedAtMs &&
      nowMs - existing.lastReportedAtMs < this.windowMs) {
      existing.suppressedCount = saturatingSemanticCountAdd(
        existing.suppressedCount,
        normalizedCount,
      );
      mergeCounts(existing.suppressedCounts, counts);
      return { report: false };
    }

    const suppressedCount = existing?.suppressedCount ?? 0;
    const reportCounts = createSemanticCountMap(existing?.suppressedCounts);
    mergeCounts(reportCounts, counts);
    this.states.delete(key);
    this.states.set(key, {
      lastReportedAtMs: nowMs,
      suppressedCount: 0,
      suppressedCounts: createSemanticCountMap(),
    });
    while (this.states.size > this.maxEntries) {
      const oldest = this.states.keys().next().value as string | undefined;
      if (!oldest) break;
      this.states.delete(oldest);
    }
    return {
      report: true,
      count: saturatingSemanticCountAdd(normalizedCount, suppressedCount),
      suppressedCount,
      counts: reportCounts,
    };
  }
}

const defaultSemanticDedupe = new EdgeSentrySemanticDedupe();
const defaultHttpDedupe = new EdgeSentrySemanticDedupe();

export function withSentrySemanticFailure<T extends Response>(
  response: T,
  failure: EdgeSentrySemanticFailure,
): T {
  if (response.status < 200 || (response.status >= 300 && response.status < 500)) return response;
  const operation = sanitizeSemanticToken(failure.operation, 120);
  const code = sanitizeSemanticToken(failure.code, 120);
  if (!operation || !code) return response;
  const normalized: EdgeSentrySemanticFailure = {
    ...failure,
    operation,
    code,
    count: normalizeSemanticCount(failure.count),
    counts: sanitizeSemanticCounts(failure.counts),
  };
  const existing = semanticFailures.get(response);
  if (!existing) {
    semanticFailures.set(response, normalized);
  } else if (existing.operation === normalized.operation &&
    existing.code === normalized.code) {
    semanticFailures.set(response, {
      ...existing,
      firstCause: existing.firstCause ?? normalized.firstCause,
      count: normalizeSemanticCount(
        normalizeSemanticCount(existing.count) + normalizeSemanticCount(normalized.count),
      ),
      counts: mergeNormalizedCounts(existing.counts, normalized.counts),
    });
  }
  return response;
}

export function withSentryFailure<T extends Response>(response: T, error: unknown): T {
  if (response.status >= 500) responseFailures.set(response, error);
  return response;
}

export type EdgeSentryInitOptions = NonNullable<
  Parameters<typeof Sentry.init>[0]
>;

export interface EdgeSentryScope {
  setTag(key: string, value: string): void;
  setLevel(level: "warning" | "error"): void;
  setExtra(key: string, value: unknown): void;
  setFingerprint(fingerprint: string[]): void;
}

export interface EdgeSentryClient {
  withScope(callback: (scope: EdgeSentryScope) => void): void;
  captureException(error: Error): void;
  flush(timeoutMs: number): Promise<boolean>;
}

export interface EdgeSentryRuntime {
  enabled: boolean;
  client: EdgeSentryClient;
}

interface CaptureContext {
  functionName: string;
  request: Request;
  durationMs: number;
  status: number | null;
  code: string | null;
  responseHeaderRequestId: string | null;
}

interface HttpFailureAggregation {
  suppressedCount: number;
}

const SYNTHETIC_SENTRY_CLIENT: EdgeSentryClient = {
  withScope: (callback) => {
    callback({
      setTag: () => undefined,
      setLevel: () => undefined,
      setExtra: () => undefined,
      setFingerprint: () => undefined,
    });
  },
  captureException: () => undefined,
  flush: () => Promise.resolve(true),
};

const sentryClient = Sentry as unknown as EdgeSentryClient;

function readOptionalEnvironment(name: string): string | undefined {
  const value = Deno.env.get(name)?.trim();
  return value ? value : undefined;
}

export function redactSensitiveText(value: string): string {
  return value
    .replace(
      /\bAuthorization\b(\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi,
      `Authorization$1${FILTERED}`,
    )
    .replace(
      /\b([A-Za-z0-9_-]*(?:access[_-]?token|refresh[_-]?token|token|secret|password|api[_-]?key|apikey|cookie)[A-Za-z0-9_-]*)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      `$1$2${FILTERED}`,
    )
    .replace(
      /([?&](?:[A-Za-z0-9_-]*(?:token|secret|password|api[_-]?key|apikey|key)[A-Za-z0-9_-]*)=)[^&#\s]*/gi,
      `$1${FILTERED}`,
    )
    .replace(/\bBearer\s+[^\s,;]+/gi, `Bearer ${FILTERED}`)
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, FILTERED)
    .replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      FILTERED,
    )
    .replace(/\b(?:sntryh|gsk|sk)_[A-Za-z0-9_-]{8,}\b/g, FILTERED);
}

function sanitizeDiagnosticText(
  value: string,
  maxLength = MAX_DIAGNOSTIC_TEXT_LENGTH,
): string {
  const normalized = redactSensitiveText(value).replace(/\s+/g, " ").trim();
  return normalized.length <= maxLength
    ? normalized
    : `${normalized.slice(0, maxLength)}…`;
}

function sanitizeTelemetryValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (depth > MAX_TELEMETRY_DEPTH) return "[Truncated]";
  if (typeof value === "string") return sanitizeDiagnosticText(value);
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return "[Truncated]";
  if (value instanceof Error) {
    return {
      name: sanitizeDiagnosticText(value.name, 120),
      message: sanitizeDiagnosticText(value.message),
    };
  }
  if (seen.has(value)) return "[Circular]";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, MAX_TELEMETRY_ITEMS).map((item) =>
        sanitizeTelemetryValue(item, depth + 1, seen)
      );
    }

    const sanitized: Record<string, unknown> = {};
    const entries = Object.entries(value);
    for (const [key, item] of entries.slice(0, MAX_TELEMETRY_ITEMS)) {
      const safeKey = sanitizeDiagnosticText(key, 120);
      sanitized[safeKey] = SENSITIVE_TELEMETRY_KEY.test(key)
        ? FILTERED
        : sanitizeTelemetryValue(item, depth + 1, seen);
    }
    if (entries.length > MAX_TELEMETRY_ITEMS) {
      sanitized._truncated = true;
    }
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

function sanitizeStackFrame(frame: Sentry.StackFrame): Sentry.StackFrame {
  const sanitized = { ...frame };
  delete sanitized.vars;
  delete sanitized.pre_context;
  delete sanitized.context_line;
  delete sanitized.post_context;
  delete sanitized.abs_path;
  delete sanitized.module_metadata;

  if (sanitized.filename) {
    sanitized.filename = sanitizeDiagnosticText(sanitized.filename);
  }
  if (sanitized.function) {
    sanitized.function = sanitizeDiagnosticText(sanitized.function, 160);
  }
  if (sanitized.module) {
    sanitized.module = sanitizeDiagnosticText(sanitized.module, 160);
  }
  return sanitized;
}

export function sanitizeSentryEventForBeforeSend(
  event: Sentry.ErrorEvent,
): Sentry.ErrorEvent | null {
  if (event.type !== undefined) return null;

  const sanitized: Sentry.ErrorEvent = { ...event, type: undefined };
  delete sanitized.request;
  delete sanitized.user;
  delete sanitized.server_name;
  delete sanitized.sdkProcessingMetadata;
  delete sanitized.spans;
  delete sanitized.threads;
  delete sanitized.debug_meta;
  sanitized.breadcrumbs = [];

  if (sanitized.message) {
    sanitized.message = sanitizeDiagnosticText(sanitized.message);
  }
  if (sanitized.transaction) {
    sanitized.transaction = sanitizeDiagnosticText(sanitized.transaction, 160);
  }
  if (sanitized.logger) {
    sanitized.logger = sanitizeDiagnosticText(sanitized.logger, 120);
  }
  if (sanitized.release) {
    sanitized.release = sanitizeDiagnosticText(sanitized.release, 160);
  }
  if (sanitized.environment) {
    sanitized.environment = sanitizeDiagnosticText(sanitized.environment, 120);
  }
  if (sanitized.logentry) {
    sanitized.logentry = {
      message: sanitized.logentry.message
        ? sanitizeDiagnosticText(sanitized.logentry.message)
        : undefined,
      params: sanitized.logentry.params
        ? sanitizeTelemetryValue(
          sanitized.logentry.params,
        ) as unknown[]
        : undefined,
    };
  }
  if (sanitized.fingerprint) {
    sanitized.fingerprint = sanitized.fingerprint.map((part) =>
      sanitizeDiagnosticText(part, 160)
    );
  }
  if (sanitized.tags) {
    sanitized.tags = sanitizeTelemetryValue(
      sanitized.tags,
    ) as NonNullable<Sentry.Event["tags"]>;
  }
  if (sanitized.extra) {
    sanitized.extra = sanitizeTelemetryValue(
      sanitized.extra,
    ) as NonNullable<Sentry.Event["extra"]>;
  }
  if (sanitized.contexts) {
    sanitized.contexts = sanitizeTelemetryValue(
      sanitized.contexts,
    ) as NonNullable<Sentry.Event["contexts"]>;
  }
  if (sanitized.modules) {
    sanitized.modules = sanitizeTelemetryValue(
      sanitized.modules,
    ) as NonNullable<Sentry.Event["modules"]>;
  }
  if (sanitized.exception?.values) {
    sanitized.exception = {
      ...sanitized.exception,
      values: sanitized.exception.values.map((exception) => {
        const safeException = { ...exception };
        if (safeException.type) {
          safeException.type = sanitizeDiagnosticText(
            safeException.type,
            120,
          );
        }
        if (safeException.value) {
          safeException.value = sanitizeDiagnosticText(safeException.value);
        }
        if (safeException.module) {
          safeException.module = sanitizeDiagnosticText(
            safeException.module,
            160,
          );
        }
        if (safeException.mechanism) {
          const mechanism = { ...safeException.mechanism };
          mechanism.type = sanitizeDiagnosticText(mechanism.type, 120);
          if (mechanism.source) {
            mechanism.source = sanitizeDiagnosticText(
              mechanism.source,
              160,
            );
          }
          if (mechanism.data) {
            mechanism.data = sanitizeTelemetryValue(
              mechanism.data,
            ) as NonNullable<typeof mechanism.data>;
          }
          safeException.mechanism = mechanism;
        }
        if (safeException.stacktrace) {
          safeException.stacktrace = {
            ...safeException.stacktrace,
            frames: safeException.stacktrace.frames?.map(sanitizeStackFrame),
          };
        }
        return safeException;
      }),
    };
  }

  return sanitized;
}

export function buildEdgeSentryInitOptions(
  readEnvironment: (name: string) => string | undefined =
    readOptionalEnvironment,
): EdgeSentryInitOptions | null {
  const dsn = readEnvironment("SENTRY_DSN")?.trim();
  if (!dsn) return null;

  const options: EdgeSentryInitOptions = {
    dsn,
    defaultIntegrations: false,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    beforeSend: sanitizeSentryEventForBeforeSend,
  };
  const environment = readEnvironment("SENTRY_ENVIRONMENT")?.trim();
  const release = readEnvironment("SENTRY_RELEASE")?.trim();
  if (environment) options.environment = environment;
  if (release) options.release = release;
  return options;
}

export function initializeEdgeSentryRuntime(
  readEnvironment: (name: string) => string | undefined =
    readOptionalEnvironment,
  initialize: (options: EdgeSentryInitOptions) => void = (options) =>
    initializeSentrySdk(options),
): EdgeSentryRuntime {
  const options = buildEdgeSentryInitOptions(readEnvironment);
  if (!options) {
    return { enabled: false, client: SYNTHETIC_SENTRY_CLIENT };
  }

  try {
    initialize(options);
    return { enabled: true, client: sentryClient };
  } catch {
    console.error("edge_sentry_initialize_failed");
    return { enabled: false, client: SYNTHETIC_SENTRY_CLIENT };
  }
}

function initializeSentrySdk(options: EdgeSentryInitOptions): void {
  Sentry.init(options);
}

export const edgeSentryRuntime = initializeEdgeSentryRuntime();

function sanitizeRequestId(value: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 160) return null;
  if (
    /\b(?:authorization|bearer|cookie|password|secret|token)\b/i.test(trimmed)
  ) {
    return null;
  }
  const sanitized = sanitizeDiagnosticText(trimmed);
  return /^[A-Za-z0-9._:@-]+$/.test(sanitized) ? sanitized : null;
}

function readSafeHeader(request: Request, name: string): string | null {
  return sanitizeRequestId(request.headers.get(name));
}

function readControlledErrorCode(response: Response): string | null {
  const raw = response.headers.get(CONTROLLED_ERROR_CODE_HEADER)?.trim();
  if (!raw || raw.length > 120) return null;
  const sanitized = sanitizeDiagnosticText(raw, 120);
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(sanitized) ? sanitized : null;
}

function safeEnvironmentValue(name: string): string | null {
  const value = readOptionalEnvironment(name);
  return value ? sanitizeDiagnosticText(value, 160) : null;
}

function toSafeError(error: unknown): Error {
  if (error instanceof Error) {
    const safeError = new Error(sanitizeDiagnosticText(error.message));
    safeError.name = sanitizeDiagnosticText(error.name, 120);
    if (typeof error.stack === "string") {
      safeError.stack = redactSensitiveText(error.stack);
    }
    return safeError;
  }

  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return new Error(sanitizeDiagnosticText(error.message));
  }

  if (typeof error === "string") {
    return new Error(sanitizeDiagnosticText(error));
  }

  return new Error("Unknown Edge Function failure");
}

function setCaptureScope(
  scope: EdgeSentryScope,
  context: CaptureContext,
): void {
  scope.setLevel("error");
  scope.setTag("runtime", "supabase-edge-function");
  scope.setTag("edge.function", context.functionName);
  scope.setTag("http.method", context.request.method);
  if (context.status !== null) {
    scope.setTag("http.status_code", String(context.status));
  }
  if (context.code) {
    scope.setTag("edge.error_code", context.code);
  }

  const region = safeEnvironmentValue("SB_REGION");
  const executionId = safeEnvironmentValue("SB_EXECUTION_ID");
  const requestId = context.responseHeaderRequestId ??
    readSafeHeader(context.request, "x-request-id") ??
    readSafeHeader(context.request, "x-sb-request-id") ??
    readSafeHeader(context.request, "cf-ray");

  scope.setExtra("duration_ms", Math.max(0, Math.round(context.durationMs)));
  if (region) scope.setExtra("supabase_region", region);
  if (executionId) scope.setExtra("supabase_execution_id", executionId);
  if (requestId) scope.setExtra("request_id", requestId);
  if (context.status !== null) {
    scope.setExtra("response_status", context.status);
  }
}

function sanitizeSemanticToken(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const sanitized = sanitizeDiagnosticText(value.trim(), maxLength);
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(sanitized) ? sanitized : null;
}

function clampSemanticCountMagnitude(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), SEMANTIC_COUNT_VALUE_MAX)
    : 0;
}

function normalizeSemanticCount(value: unknown): number {
  return Math.max(1, clampSemanticCountMagnitude(value));
}

function saturatingSemanticCountAdd(left: number, right: number): number {
  return Math.min(
    SEMANTIC_COUNT_VALUE_MAX,
    clampSemanticCountMagnitude(left) + clampSemanticCountMagnitude(right),
  );
}

function createSemanticCountMap(
  source?: Readonly<Record<string, number>>,
): Record<string, number> {
  const result = Object.create(null) as Record<string, number>;
  if (source) mergeCounts(result, source);
  return result;
}

function isUnsafeSemanticCountKey(key: string): boolean {
  return UNSAFE_SEMANTIC_COUNT_KEYS.has(key);
}

function sanitizeSemanticCounts(
  value: Readonly<Record<string, number>> | undefined,
): Record<string, number> {
  return createSemanticCountMap(value);
}

function mergeCounts(
  target: Record<string, number>,
  source: Readonly<Record<string, number>>,
): void {
  if (!source) return;
  for (const [rawKey, rawCount] of Object.entries(source)) {
    if (typeof rawCount !== "number" || !Number.isFinite(rawCount) || rawCount <= 0) {
      continue;
    }
    const key = sanitizeSemanticToken(rawKey.toLowerCase(), 48);
    if (!key || isUnsafeSemanticCountKey(key)) continue;
    const hasOwn = Object.prototype.hasOwnProperty.call(target, key);
    if (!hasOwn && Object.keys(target).length >= SEMANTIC_COUNT_FIELDS_MAX) {
      continue;
    }
    const current = hasOwn ? target[key] : 0;
    target[key] = saturatingSemanticCountAdd(current, rawCount);
  }
}

function mergeNormalizedCounts(
  left: Readonly<Record<string, number>> | undefined,
  right: Readonly<Record<string, number>> | undefined,
): Record<string, number> {
  const merged = createSemanticCountMap(left);
  mergeCounts(merged, right ?? {});
  return merged;
}

async function reportEdgeSemanticFailure(
  runtime: EdgeSentryRuntime,
  failure: EdgeSentrySemanticFailure,
  context: CaptureContext,
  semanticDedupe: EdgeSentrySemanticDedupe,
  nowMs: number,
): Promise<void> {
  if (!runtime.enabled) return;
  const operation = sanitizeSemanticToken(failure.operation, 120);
  const code = sanitizeSemanticToken(failure.code, 120);
  if (!operation || !code) return;
  const counts = sanitizeSemanticCounts(failure.counts);
  const count = normalizeSemanticCount(failure.count);
  const decision = semanticDedupe.shouldReport(
    `${context.functionName}|${operation}|${code}`,
    nowMs,
    count,
    counts,
  );
  if (!decision.report) return;

  try {
    const error = failure.firstCause
      ? toSafeError(failure.firstCause)
      : new Error(`Edge Function ${context.functionName} semantic failure ${code}`);
    error.name = "EdgeFunctionSemanticFailure";
    runtime.client.withScope((scope) => {
      setCaptureScope(scope, context);
      scope.setLevel(failure.level === "error" ? "error" : "warning");
      scope.setTag("edge.failure_kind", "semantic");
      scope.setTag("edge.operation", operation);
      scope.setExtra("failure_count", decision.count);
      for (const [key, value] of Object.entries(decision.counts)) {
        scope.setExtra(`failure_count_${key}`, value);
      }
      scope.setFingerprint([
        "supabase-edge-function",
        context.functionName,
        "semantic",
        operation,
        code,
      ]);
      runtime.client.captureException(error);
    });
    await runtime.client.flush(SENTRY_FLUSH_TIMEOUT_MS);
  } catch {
    console.error("edge_sentry_capture_failed", {
      functionName: context.functionName,
      status: context.status,
    });
  }
}

async function reportEdgeFailure(
  runtime: EdgeSentryRuntime,
  originalError: unknown,
  context: CaptureContext,
  fingerprint: string[] | null,
  semanticFailure?: EdgeSentrySemanticFailure,
  httpAggregation?: HttpFailureAggregation,
): Promise<void> {
  if (!runtime.enabled) return;

  try {
    const error = toSafeError(originalError);
    runtime.client.withScope((scope) => {
      setCaptureScope(scope, context);
      if (fingerprint) scope.setFingerprint(fingerprint);
      if (semanticFailure) {
        scope.setTag("edge.failure_kind", "semantic");
        scope.setTag("edge.operation", sanitizeSemanticToken(semanticFailure.operation, 120) ?? "unknown");
        scope.setExtra("failure_count", normalizeSemanticCount(semanticFailure.count));
        for (const [key, value] of Object.entries(sanitizeSemanticCounts(semanticFailure.counts))) {
          scope.setExtra(`failure_count_${key}`, value);
        }
      }
      if (httpAggregation) {
        scope.setExtra("suppressedCount", httpAggregation.suppressedCount);
      }
      runtime.client.captureException(error);
    });
    await runtime.client.flush(SENTRY_FLUSH_TIMEOUT_MS);
  } catch {
    console.error("edge_sentry_capture_failed", {
      functionName: context.functionName,
      status: context.status,
    });
  }
}

export function createSentryEdgeHandler(
  functionName: string,
  handler: EdgeRequestHandler,
  runtime: EdgeSentryRuntime = edgeSentryRuntime,
  semanticDedupe: EdgeSentrySemanticDedupe = defaultSemanticDedupe,
  nowMs: () => number = Date.now,
  httpDedupe: EdgeSentrySemanticDedupe = defaultHttpDedupe,
): EdgeRequestHandler {
  return async (request: Request): Promise<Response> => {
    const startedAt = performance.now();

    try {
      const response = await handler(request);
      const durationMs = performance.now() - startedAt;
      const semanticFailure = semanticFailures.get(response);
      semanticFailures.delete(response);
      if (runtime.enabled && response.status >= 500) {
        try {
          const code = readControlledErrorCode(response);
          const syntheticError = new Error(
            `Edge Function ${functionName} returned HTTP ${response.status}${
              code ? ` (${code})` : ""
            }`,
          );
          syntheticError.name = "EdgeFunctionHttpError";
          const hasCaughtCause = responseFailures.has(response);
          const caughtCause = hasCaughtCause ? responseFailures.get(response) : undefined;
          responseFailures.delete(response);
          let httpAggregation: HttpFailureAggregation | undefined;
          if (!hasCaughtCause && !semanticFailure) {
            // A plain 5xx has no caller stack. Bound its noise per isolate and
            // report the suppressed count with the first occurrence in the next window.
            const decision = httpDedupe.shouldReport(
              ["http", functionName, String(response.status), code ?? "status"].join("|"),
              nowMs(),
              1,
              {},
            );
            if (!decision.report) return response;
            httpAggregation = { suppressedCount: decision.suppressedCount };
          }
          const error = hasCaughtCause ? caughtCause : syntheticError;
          await reportEdgeFailure(
            runtime,
            error,
            {
              functionName,
              request,
              durationMs,
              status: response.status,
              code,
              responseHeaderRequestId: sanitizeRequestId(
                response.headers.get("x-request-id"),
              ),
            },
            // A caught cause has an actionable original stack. Keep default stack
            // grouping instead of merging unrelated failures solely by HTTP status.
            hasCaughtCause ? ["supabase-edge-function", functionName, "{{ default }}"] : [
              "supabase-edge-function",
              functionName,
              "http",
              String(response.status),
              code ?? "status",
            ],
            semanticFailure,
            httpAggregation,
          );
        } catch {
          console.error("edge_sentry_capture_failed", {
            functionName,
            status: response.status,
          });
        }
      } else if (runtime.enabled && response.status === 429 && !semanticFailure) {
        try {
          await reportEdgeSemanticFailure(
            runtime,
            {
              operation: "http.rate_limited",
              code: "HTTP_429",
              level: "warning",
            },
            {
              functionName,
              request,
              durationMs,
              status: response.status,
              code: "HTTP_429",
              responseHeaderRequestId: sanitizeRequestId(
                response.headers.get("x-request-id"),
              ),
            },
            semanticDedupe,
            nowMs(),
          );
        } catch {
          console.error("edge_sentry_capture_failed", {
            functionName,
            status: response.status,
          });
        }
      } else if (runtime.enabled && semanticFailure) {
        try {
          await reportEdgeSemanticFailure(
            runtime,
            semanticFailure,
            {
              functionName,
              request,
              durationMs,
              status: response.status,
              code: semanticFailure.code,
              responseHeaderRequestId: sanitizeRequestId(
                response.headers.get("x-request-id"),
              ),
            },
            semanticDedupe,
            nowMs(),
          );
        } catch {
          console.error("edge_sentry_capture_failed", {
            functionName,
            status: response.status,
          });
        }
      }
      return response;
    } catch (error) {
      if (runtime.enabled) {
        const durationMs = performance.now() - startedAt;
        try {
          await reportEdgeFailure(
            runtime,
            error,
            {
              functionName,
              request,
              durationMs,
              status: null,
              code: null,
              responseHeaderRequestId: null,
            },
            null,
          );
        } catch {
          console.error("edge_sentry_capture_failed", {
            functionName,
            status: null,
          });
        }
      }
      throw error;
    }
  };
}

export function serveWithSentry(
  functionName: string,
  handler: EdgeRequestHandler,
): void {
  Deno.serve(createSentryEdgeHandler(functionName, handler));
}
