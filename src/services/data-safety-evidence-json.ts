import type { RawEvidencePackage } from './data-safety-export-evidence';

export const RAW_EVIDENCE_ENCODING_VERSION = '1.0.0' as const;
export const RAW_EVIDENCE_MAX_DEPTH = 256;
export const RAW_EVIDENCE_MAX_NODES = 200_000;

export type RawEvidenceAnomalyType =
  | 'undefined'
  | 'array-hole'
  | 'negative-zero'
  | 'nan'
  | 'infinity'
  | 'negative-infinity'
  | 'bigint'
  | 'date'
  | 'invalid-date';

export interface RawEvidenceAnomaly {
  path: Array<string | number>;
  type: RawEvidenceAnomalyType;
  value: string;
  rawPlaceholder: string | number | boolean | null;
}

export interface RawEvidenceEncoding {
  encodingVersion: typeof RAW_EVIDENCE_ENCODING_VERSION;
  encoding: 'raw-evidence-json';
  anomalyCount: number;
  anomalies: RawEvidenceAnomaly[];
  note: string;
}

export interface SerializedRawEvidence {
  text: string;
  encoding: RawEvidenceEncoding;
}

export class RawEvidenceSerializationError extends Error {
  readonly name = 'RawEvidenceSerializationError';

  constructor(
    message: string,
    readonly kind: string,
    readonly path: Array<string | number>,
  ) {
    super(message);
  }
}

type Assign = (value: unknown) => void;

type Frame =
  | { kind: 'enter'; value: unknown; path: Array<string | number>; assign: Assign; depth: number }
  | { kind: 'exit'; value: object };

const RAW_PLACEHOLDER = null;

export interface RawEvidenceSerializeOptions {
  /** Per-call depth cap. Defaults to RAW_EVIDENCE_MAX_DEPTH for existing callers. */
  maxDepth?: number;
}

/**
 * Shared iterative raw encoding used by every evidence exporter. Returns the
 * JSON-safe mirror plus the anomaly metadata, so callers can digest and emit
 * exactly the same bytes they validated.
 */
export function serializeRawValue(
  value: unknown,
  options: RawEvidenceSerializeOptions = {},
): { value: unknown; encoding: RawEvidenceEncoding } {
  const maxDepth = options.maxDepth ?? RAW_EVIDENCE_MAX_DEPTH;
  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    throw new RawEvidenceSerializationError('Raw evidence maxDepth must be a positive integer', 'invalid-max-depth', []);
  }

  const anomalies: RawEvidenceAnomaly[] = [];
  const root: { value?: unknown } = {};
  const active = new WeakSet<object>();
  const stack: Frame[] = [{
    kind: 'enter',
    value,
    path: [],
    assign: encoded => { root.value = encoded; },
    depth: 0,
  }];
  let nodes = 0;

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'exit') {
      active.delete(frame.value);
      continue;
    }

    nodes += 1;
    if (nodes > RAW_EVIDENCE_MAX_NODES) {
      throw new RawEvidenceSerializationError(
        `Raw evidence exceeds the ${RAW_EVIDENCE_MAX_NODES} node limit`,
        'node-limit',
        frame.path,
      );
    }
    if (frame.depth > maxDepth) {
      throw new RawEvidenceSerializationError(
        `Raw evidence exceeds the ${maxDepth} depth limit`,
        'depth-limit',
        frame.path,
      );
    }

    const { value, path } = frame;
    if (value === null) {
      frame.assign(null);
      continue;
    }

    const type = typeof value;
    if (type === 'string' || type === 'boolean') {
      frame.assign(value);
      continue;
    }
    if (type === 'number') {
      if (Number.isNaN(value)) {
        addAnomaly(anomalies, path, 'nan', 'NaN');
        frame.assign(RAW_PLACEHOLDER);
        continue;
      }
      if (value === Number.POSITIVE_INFINITY) {
        addAnomaly(anomalies, path, 'infinity', 'Infinity');
        frame.assign(RAW_PLACEHOLDER);
        continue;
      }
      if (value === Number.NEGATIVE_INFINITY) {
        addAnomaly(anomalies, path, 'negative-infinity', '-Infinity');
        frame.assign(RAW_PLACEHOLDER);
        continue;
      }
      if (Object.is(value, -0)) {
        addAnomaly(anomalies, path, 'negative-zero', '-0');
        frame.assign(RAW_PLACEHOLDER);
        continue;
      }
      frame.assign(value);
      continue;
    }
    if (type === 'bigint') {
      addAnomaly(anomalies, path, 'bigint', String(value));
      frame.assign(RAW_PLACEHOLDER);
      continue;
    }
    if (type === 'undefined') {
      addAnomaly(anomalies, path, 'undefined', 'undefined');
      frame.assign(RAW_PLACEHOLDER);
      continue;
    }
    if (type === 'function' || type === 'symbol') {
      throw new RawEvidenceSerializationError(
        `Raw evidence contains an unsupported ${type}`,
        `unsupported-${type}`,
        path,
      );
    }

    const objectValue = value as object;
    if (active.has(objectValue)) {
      throw new RawEvidenceSerializationError('Raw evidence contains a circular reference', 'circular', path);
    }

    if (objectValue instanceof Date) {
      if (Object.keys(objectValue).length > 0) {
        throw new RawEvidenceSerializationError('Date objects with own enumerable properties are unsupported', 'date-properties', path);
      }
      if (Number.isNaN(objectValue.getTime())) {
        addAnomaly(anomalies, path, 'invalid-date', 'Invalid Date', null);
        frame.assign(RAW_PLACEHOLDER);
      } else {
        const iso = objectValue.toISOString();
        addAnomaly(anomalies, path, 'date', iso, iso);
        frame.assign(iso);
      }
      continue;
    }

    if (ArrayBuffer.isView(objectValue)) {
      throw new RawEvidenceSerializationError('Typed arrays are not supported in raw evidence serialization', 'typed-array', path);
    }
    if (objectValue instanceof ArrayBuffer) {
      throw new RawEvidenceSerializationError('ArrayBuffer is not supported in raw evidence serialization', 'array-buffer', path);
    }
    if (objectValue instanceof Map) {
      throw new RawEvidenceSerializationError('Map is not supported in raw evidence serialization', 'map', path);
    }
    if (objectValue instanceof Set) {
      throw new RawEvidenceSerializationError('Set is not supported in raw evidence serialization', 'set', path);
    }
    if (objectValue instanceof RegExp) {
      throw new RawEvidenceSerializationError('RegExp is not supported in raw evidence serialization', 'regexp', path);
    }

    if (!Array.isArray(objectValue)) {
      const prototype = Object.getPrototypeOf(objectValue);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new RawEvidenceSerializationError(
          `Unsupported raw evidence object type: ${objectValue.constructor?.name ?? 'unknown'}`,
          'unsupported-object',
          path,
        );
      }
    }
    if (Object.getOwnPropertySymbols(objectValue).length > 0) {
      throw new RawEvidenceSerializationError('Symbol-keyed raw evidence properties are unsupported', 'symbol-key', path);
    }
    const toJson = Object.getOwnPropertyDescriptor(objectValue, 'toJSON');
    if (toJson && typeof toJson.value === 'function') {
      throw new RawEvidenceSerializationError('Projects with a custom toJSON are unsupported', 'to-json', path);
    }

    active.add(objectValue);
    stack.push({ kind: 'exit', value: objectValue });

    if (Array.isArray(objectValue)) {
      if (objectValue.length > RAW_EVIDENCE_MAX_NODES) {
        throw new RawEvidenceSerializationError(
          `Raw evidence array exceeds the ${RAW_EVIDENCE_MAX_NODES} element limit`,
          'array-length',
          path,
        );
      }
      const out = new Array(objectValue.length);
      frame.assign(out);
      const ownKeys = Object.keys(objectValue);
      for (const key of ownKeys) {
        const index = Number(key);
        if (!Number.isInteger(index) || index < 0 || index >= objectValue.length || String(index) !== key) {
          throw new RawEvidenceSerializationError('Arrays with custom enumerable keys are unsupported', 'array-key', [...path, key]);
        }
      }
      for (let index = objectValue.length - 1; index >= 0; index -= 1) {
        if (!Object.prototype.hasOwnProperty.call(objectValue, index)) {
          addAnomaly(anomalies, [...path, index], 'array-hole', 'missing', null);
          out[index] = null;
          continue;
        }
        const descriptor = Object.getOwnPropertyDescriptor(objectValue, String(index));
        if (!descriptor || 'get' in descriptor || 'set' in descriptor) {
          throw new RawEvidenceSerializationError('Accessor array elements are unsupported', 'accessor', [...path, index]);
        }
        stack.push({
          kind: 'enter',
          value: descriptor.value,
          path: [...path, index],
          assign: transformed => { out[index] = transformed; },
          depth: frame.depth + 1,
        });
      }
      continue;
    }

    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    frame.assign(out);
    const keys = Object.keys(objectValue);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index];
      const descriptor = Object.getOwnPropertyDescriptor(objectValue, key);
      if (!descriptor) continue;
      if ('get' in descriptor || 'set' in descriptor) {
        throw new RawEvidenceSerializationError('Accessor properties are unsupported', 'accessor', [...path, key]);
      }
      stack.push({
        kind: 'enter',
        value: descriptor.value,
        path: [...path, key],
        assign: transformed => {
          Object.defineProperty(out, key, {
            value: transformed,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        },
        depth: frame.depth + 1,
      });
    }
  }

  if (!Object.prototype.hasOwnProperty.call(root, 'value')) {
    throw new RawEvidenceSerializationError('Raw evidence serialization produced no value', 'empty-output', []);
  }

const encoding: RawEvidenceEncoding = {
    encodingVersion: RAW_EVIDENCE_ENCODING_VERSION,
    encoding: 'raw-evidence-json',
    anomalyCount: anomalies.length,
    anomalies,
    note: 'Raw evidence keeps JSON values unchanged. Non-JSON primitives and special objects are recorded in anomalies by path/type/value; null or ISO placeholders remain in raw. Strict restore is not supported.',
  };
  return { value: root.value, encoding };
}

export function serializeRawEvidence(packageValue: RawEvidencePackage): SerializedRawEvidence {
  if (!packageValue || typeof packageValue !== 'object' || Array.isArray(packageValue)) {
    throw new RawEvidenceSerializationError('Raw evidence package must be an object', 'invalid-package', []);
  }
  if (Object.prototype.hasOwnProperty.call(packageValue, 'encoding')) {
    throw new RawEvidenceSerializationError(
      'Raw evidence package uses the reserved top-level encoding key',
      'reserved-key',
      ['encoding'],
    );
  }
  const { value, encoding } = serializeRawValue(packageValue);
  const envelope = { ...(value as Record<string, unknown>), encoding };
  return { text: JSON.stringify(envelope, null, 2), encoding };
}

function addAnomaly(
  anomalies: RawEvidenceAnomaly[],
  path: Array<string | number>,
  type: RawEvidenceAnomalyType,
  value: string,
  rawPlaceholder: string | number | boolean | null = RAW_PLACEHOLDER,
): void {
  anomalies.push({ path, type, value, rawPlaceholder });
}
