export type SentryMetricType = 'counter' | 'gauge' | 'distribution';

export type SentryMetricDistributionName =
  | 'browser.web_vitals.cls'
  | 'browser.web_vitals.fcp'
  | 'browser.web_vitals.inp'
  | 'browser.web_vitals.lcp'
  | 'browser.web_vitals.ttfb'
  | 'resume.interaction_ready_ms'
  | 'resume.background_refresh_ms'
  | 'sync.round_duration_ms';

export type SentryExpectedStateOperation =
  | 'pushConnection'
  | 'pushProject'
  | 'pushTask'
  | 'deleteTasks'
  | 'deleteProjectFromCloud'
  | 'sync.retry_queue'
  | 'sync.pulse'
  | 'focus.base_revision'
  | 'network.request'
  | 'startup.recovery'
  | 'task-replay'
  | 'pushBlackBoxEntry'
  | 'smartMerge'
  | 'mergeTaskFields';
export type SentryExpectedStateStatus =
  | 'conflict'
  | 'rate-limited'
  | 'offline'
  | 'aborted'
  | 'retrying'
  | 'stale'
  | 'superseded';
export type SentryMetricCounterName =
  | 'resume.fast_path'
  | 'sync.round_total'
  | 'operation.expected_state_total';
export type SentryMetricName = SentryMetricDistributionName | SentryMetricCounterName;
export type SentryMetricAttributeValue = string | number | boolean;
export type SentryMetricAttributes = Readonly<Record<string, SentryMetricAttributeValue>>;

export interface SentryMetricLike {
  name: string;
  value: number;
  type: SentryMetricType;
  unit?: string;
  attributes?: Record<string, unknown>;
}

interface SentryMetricDefinition {
  readonly type: Exclude<SentryMetricType, 'gauge'>;
  readonly unit?: string;
  readonly attributes: readonly string[];
}

const SENTRY_METRIC_DEFINITIONS: Record<SentryMetricName, SentryMetricDefinition> = {
  'browser.web_vitals.cls': {
    type: 'distribution',
    attributes: ['rating', 'network_quality', 'synthetic'],
  },
  'browser.web_vitals.fcp': {
    type: 'distribution',
    unit: 'millisecond',
    attributes: ['rating', 'network_quality', 'synthetic'],
  },
  'browser.web_vitals.inp': {
    type: 'distribution',
    unit: 'millisecond',
    attributes: ['rating', 'network_quality', 'synthetic'],
  },
  'browser.web_vitals.lcp': {
    type: 'distribution',
    unit: 'millisecond',
    attributes: ['rating', 'network_quality', 'synthetic'],
  },
  'browser.web_vitals.ttfb': {
    type: 'distribution',
    unit: 'millisecond',
    attributes: ['rating', 'network_quality', 'synthetic'],
  },
  'resume.interaction_ready_ms': {
    type: 'distribution',
    unit: 'millisecond',
    attributes: ['reason'],
  },
  'resume.background_refresh_ms': {
    type: 'distribution',
    unit: 'millisecond',
    attributes: ['reason'],
  },
  'resume.fast_path': {
    type: 'counter',
    attributes: ['reason', 'hit'],
  },
  'sync.round_duration_ms': {
    type: 'distribution',
    unit: 'millisecond',
    attributes: ['trigger', 'result'],
  },
  'sync.round_total': {
    type: 'counter',
    attributes: ['trigger', 'result'],
  },
  'operation.expected_state_total': {
    type: 'counter',
    attributes: ['operation', 'status'],
  },
};

const SAFE_STANDARD_METRIC_ATTRIBUTES = new Set([
  'sentry.release',
  'sentry.environment',
  'sentry.sdk.name',
  'sentry.sdk.version',
  'browser.name',
  'browser.version',
]);

const ALLOWED_ATTRIBUTE_VALUES: Record<string, readonly string[] | 'boolean'> = {
  rating: ['good', 'needs-improvement', 'poor'],
  network_quality: ['fast', 'moderate', 'slow', 'offline', 'unknown'],
  reason: ['visibility-threshold', 'visibility-quick', 'pageshow', 'online', 'manual'],
  synthetic: 'boolean',
  hit: 'boolean',
  trigger: ['manual', 'auto'],
  result: ['success', 'partial', 'blocked', 'failed'],
  operation: ['pushConnection', 'pushProject', 'pushTask', 'deleteTasks', 'deleteProjectFromCloud', 'sync.retry_queue', 'sync.pulse', 'focus.base_revision', 'network.request', 'startup.recovery', 'task-replay', 'pushBlackBoxEntry', 'smartMerge', 'mergeTaskFields'],
  status: ['conflict', 'rate-limited', 'offline', 'aborted', 'retrying', 'stale', 'superseded'],
};

const MAX_METRIC_ATTRIBUTE_STRING_LENGTH = 128;

export function isSentryMetricName(name: string): name is SentryMetricName {
  return Object.prototype.hasOwnProperty.call(SENTRY_METRIC_DEFINITIONS, name);
}

export function getSentryMetricUnit(name: SentryMetricName): string | undefined {
  return SENTRY_METRIC_DEFINITIONS[name].unit;
}

export function normalizeSentryMetricAttributes(
  name: SentryMetricName,
  attributes?: Readonly<Record<string, unknown>>,
): Record<string, SentryMetricAttributeValue> | undefined {
  if (!attributes) return undefined;

  const definition = SENTRY_METRIC_DEFINITIONS[name];
  const normalized: Record<string, SentryMetricAttributeValue> = {};
  for (const key of definition.attributes) {
    const value = normalizeAttributeValue(key, attributes[key]);
    if (value !== undefined) normalized[key] = value;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function prepareSentryMetric<T extends SentryMetricLike>(metric: T): T | null {
  const name = metric.name;
  if (!isSentryMetricName(name)) return null;

  const definition = SENTRY_METRIC_DEFINITIONS[name];
  if (
    metric.type !== definition.type
    || metric.unit !== definition.unit
    || !Number.isFinite(metric.value)
    || metric.value < 0
  ) {
    return null;
  }

  const sanitizedAttributes: Record<string, SentryMetricAttributeValue> = {};
  const rawAttributes = metric.attributes ?? {};
  for (const key of SAFE_STANDARD_METRIC_ATTRIBUTES) {
    const value = rawAttributes[key];
    if (isSafeMetricAttributePrimitive(value)) sanitizedAttributes[key] = value;
  }
  for (const key of definition.attributes) {
    const value = normalizeAttributeValue(key, rawAttributes[key]);
    if (value !== undefined) sanitizedAttributes[key] = value;
  }

  return {
    ...metric,
    attributes: sanitizedAttributes,
  } as T;
}

function normalizeAttributeValue(
  key: string,
  value: unknown,
): SentryMetricAttributeValue | undefined {
  const allowedValues = ALLOWED_ATTRIBUTE_VALUES[key];
  if (!allowedValues) return undefined;
  if (allowedValues === 'boolean') return typeof value === 'boolean' ? value : undefined;
  return typeof value === 'string' && allowedValues.includes(value) ? value : undefined;
}

function isSafeMetricAttributePrimitive(
  value: unknown,
): value is SentryMetricAttributeValue {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  return value.length > 0
    && value.length <= MAX_METRIC_ATTRIBUTE_STRING_LENGTH
    && !/[\u0000-\u001f\u007f]/.test(value);
}
