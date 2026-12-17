/**
 * Inspect-only encoding of IndexedDB structured-clone values. Ordinary object
 * and Error properties are inspected through descriptors without invoking
 * accessors. Exotic subclasses/proxies are outside that no-invocation boundary.
 */
export interface PrimaryRawValueFailure { code: string; path: string; }
export interface PrimaryRawValueResult {
  value: unknown;
  structuredValueCount: number;
  complete: boolean;
  failures: PrimaryRawValueFailure[];
}
export interface PrimaryRawValueLimits {
  maxNodes?: number;
  maxEntries?: number;
  maxBinaryBytes?: number;
  maxDepth?: number;
}
type Scalar = null | string | number | boolean;
type EncodedValue = Scalar | { ref: number } | { special: string; value?: string };
interface GraphNode {
  id: number;
  type: string;
  properties?: Array<[string, EncodedValue]>;
  entries?: Array<[EncodedValue, EncodedValue]>;
  values?: EncodedValue[];
  length?: number;
  buffer?: EncodedValue;
  byteOffset?: number;
  byteLength?: number;
  base64?: string;
  name?: string;
  mimeType?: string;
  lastModified?: number;
  source?: string;
  flags?: string;
  lastIndex?: number;
  message?: string;
  stack?: string;
  cause?: EncodedValue;
  errors?: EncodedValue;
  nameValue?: EncodedValue;
  messageValue?: EncodedValue;
  omittedEntryCount?: number;
}
interface PendingNode { input: object; node: GraphNode; path: string; depth: number; }

function pathFor(path: string, key: string): string {
  return `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}
function base64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
  }
  return btoa(chunks.join(''));
}
function constructorName(value: object): string {
  try {
    const prototype = Object.getPrototypeOf(value);
    const constructor = prototype && Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
    return typeof constructor === 'function' && typeof constructor.name === 'string'
      ? constructor.name : 'Unknown';
  } catch { return 'Unknown'; }
}

/**
 * Normal JSON trees retain their shape. Special values use one explicit graph
 * envelope: user properties cannot be confused with synthetic reference tags.
 * Binary reads (including Blob) happen only when the caller invokes this after
 * its IndexedDB capture transaction has finished.
 */
export async function encodePrimaryRawEvidenceValue(
  input: unknown,
  limits: PrimaryRawValueLimits = {},
): Promise<PrimaryRawValueResult> {
  const budget = {
    maxNodes: limits.maxNodes ?? 10_000,
    maxEntries: limits.maxEntries ?? 40_000,
    maxBinaryBytes: limits.maxBinaryBytes ?? 8 * 1024 * 1024,
    maxDepth: limits.maxDepth ?? 100,
  };
  if (Object.values(budget).some(value => !Number.isSafeInteger(value) || value < 1)) {
    throw new Error('Invalid primary raw value encoding limits');
  }
  const failures: PrimaryRawValueFailure[] = [];
  const nodes: GraphNode[] = [];
  const pending: PendingNode[] = [];
  const seen = new WeakMap<object, number>();
  let structuredValueCount = 0;
  let entryCount = 0;
  let binaryBytes = 0;
  // Reserve for graph wrappers as well as input nodes. Leave room for the
  // surrounding package under the generic serializer's 200,000-node ceiling.
  let graphBudget = 60_000;
  const incomplete = (code: string, path: string): EncodedValue => {
    failures.push({ code, path });
    structuredValueCount += 1;
    return { special: 'unavailable', value: code };
  };
  const encode = (value: unknown, path: string, depth: number): EncodedValue => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
    if (typeof value !== 'object') {
      structuredValueCount += 1;
      if (typeof value === 'number') return { special: Object.is(value, -0) ? '-0' : String(value) };
      if (typeof value === 'bigint') return { special: 'bigint', value: String(value) };
      if (value === undefined) return { special: 'undefined' };
      return incomplete(`unsupported-${typeof value}`, path);
    }
    const existing = seen.get(value);
    if (existing !== undefined) { structuredValueCount += 1; return { ref: existing }; }
    if (depth > budget.maxDepth) return incomplete('depth-limit', path);
    if (nodes.length >= budget.maxNodes) return incomplete('node-limit', path);
    if (graphBudget < 16) return incomplete('graph-node-limit', path);
    graphBudget -= 16;
    const node: GraphNode = { id: nodes.length, type: 'Object' };
    seen.set(value, node.id);
    nodes.push(node);
    pending.push({ input: value, node, path, depth });
    return { ref: node.id };
  };
  const takeEntry = (path: string): boolean => {
    if (entryCount >= budget.maxEntries) { incomplete('entry-limit', path); return false; }
    if (graphBudget < 16) { incomplete('graph-node-limit', path); return false; }
    graphBudget -= 16;
    entryCount += 1;
    return true;
  };
  const encodeBinary = (bytes: Uint8Array, node: GraphNode, path: string): void => {
    node.byteLength = bytes.byteLength;
    if (bytes.byteLength > budget.maxBinaryBytes - binaryBytes) {
      incomplete('binary-byte-limit', path);
      return;
    }
    binaryBytes += bytes.byteLength;
    node.base64 = base64(bytes);
  };
  const root = encode(input, '$', 0);
  for (let index = 0; index < pending.length; index += 1) {
    const { input: value, node, path, depth } = pending[index]!;
    try {
      if (value instanceof Date) {
        structuredValueCount += 1; node.type = 'Date';
        node.values = [encode(value.getTime(), pathFor(path, 'time'), depth + 1)];
      } else if (value instanceof ArrayBuffer) {
        structuredValueCount += 1; node.type = 'ArrayBuffer';
        encodeBinary(new Uint8Array(value), node, path);
      } else if (ArrayBuffer.isView(value)) {
        structuredValueCount += 1; node.type = constructorName(value);
        node.buffer = encode(value.buffer, pathFor(path, 'buffer'), depth + 1);
        node.byteOffset = value.byteOffset; node.byteLength = value.byteLength;
        if (!(value instanceof DataView)) node.length = (value as Uint8Array).length;
      } else if (typeof Blob !== 'undefined' && value instanceof Blob) {
        structuredValueCount += 1; node.type = 'Blob'; node.mimeType = value.type; node.byteLength = value.size;
        if (typeof File !== 'undefined' && value instanceof File) {
          node.type = 'File'; node.name = value.name; node.lastModified = value.lastModified;
        }
        if (value.size > budget.maxBinaryBytes - binaryBytes) incomplete('binary-byte-limit', path);
        else {
          try { encodeBinary(new Uint8Array(await value.arrayBuffer()), node, path); }
          catch { incomplete('blob-read-failed', path); }
        }
      } else if (value instanceof RegExp) {
        structuredValueCount += 1; node.type = 'RegExp';
        node.source = value.source; node.flags = value.flags; node.lastIndex = value.lastIndex;
      } else if (value instanceof Map) {
        structuredValueCount += 1; node.type = 'Map'; node.entries = [];
        for (const [key, item] of value) {
          const entryPath = pathFor(path, String(node.entries.length));
          if (!takeEntry(entryPath)) { node.omittedEntryCount = value.size - node.entries.length; break; }
          node.entries.push([encode(key, pathFor(entryPath, 'key'), depth + 1), encode(item, pathFor(entryPath, 'value'), depth + 1)]);
        }
      } else if (value instanceof Set) {
        structuredValueCount += 1; node.type = 'Set'; node.values = [];
        for (const item of value) {
          const entryPath = pathFor(path, String(node.values.length));
          if (!takeEntry(entryPath)) { node.omittedEntryCount = value.size - node.values.length; break; }
          node.values.push(encode(item, entryPath, depth + 1));
        }
      } else if (value instanceof Error) {
        structuredValueCount += 1; node.type = 'Error';
        for (const field of ['name', 'message'] as const) {
          const descriptor = Object.getOwnPropertyDescriptor(value, field);
          if (!descriptor) {
            // Built-in error subclasses carry a data name on their prototype.
            // Inspect descriptors without reading a user-defined getter.
            let prototype = Object.getPrototypeOf(value);
            let inherited: PropertyDescriptor | undefined;
            for (let level = 0; prototype && level < 10; level += 1) {
              inherited = Object.getOwnPropertyDescriptor(prototype, field);
              if (inherited) break;
              prototype = Object.getPrototypeOf(prototype);
            }
            if (inherited && 'value' in inherited && typeof inherited.value === 'string') node[field] = inherited.value;
            else if (inherited) incomplete('accessor', pathFor(path, field));
          } else if (!('value' in descriptor)) incomplete('accessor', pathFor(path, field));
          else if (typeof descriptor.value === 'string') node[field] = descriptor.value;
          else {
            const encoded = encode(descriptor.value, pathFor(path, field), depth + 1);
            if (field === 'name') node.nameValue = encoded;
            else node.messageValue = encoded;
          }
        }
        const stack = Object.getOwnPropertyDescriptor(value, 'stack');
        if (stack && 'value' in stack && typeof stack.value === 'string') node.stack = stack.value;
        else if (stack) incomplete('error-stack-accessor', pathFor(path, 'stack'));
        const cause = Object.getOwnPropertyDescriptor(value, 'cause');
        if (cause && 'value' in cause) node.cause = encode(cause.value, pathFor(path, 'cause'), depth + 1);
        else if (cause) incomplete('accessor', pathFor(path, 'cause'));
        const errors = Object.getOwnPropertyDescriptor(value, 'errors');
        if (errors && 'value' in errors) node.errors = encode(errors.value, pathFor(path, 'errors'), depth + 1);
        else if (errors) incomplete('accessor', pathFor(path, 'errors'));
      } else {
        const array = Array.isArray(value);
        const prototype = Object.getPrototypeOf(value);
        if (!array && prototype !== Object.prototype && prototype !== null) {
          node.type = constructorName(value); incomplete('unsupported-object', path); continue;
        }
        node.type = array ? 'Array' : prototype === null ? 'NullObject' : 'Object';
        if (prototype === null) structuredValueCount += 1;
        node.properties = [];
        const keys = Object.keys(value);
        if (array) {
          node.length = value.length;
          if (keys.length !== value.length || keys.some(key => !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)) {
            structuredValueCount += 1;
          }
        }
        if (Object.getOwnPropertySymbols(value).length > 0) incomplete('symbol-key', path);
        for (const key of keys) {
          const propertyPath = pathFor(path, key);
          if (!takeEntry(propertyPath)) { node.omittedEntryCount = keys.length - node.properties.length; break; }
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          node.properties.push([key, descriptor && 'value' in descriptor
            ? encode(descriptor.value, propertyPath, depth + 1) : incomplete('accessor', propertyPath)]);
        }
      }
    } catch { incomplete('value-read-failed', path); }
  }
  if (structuredValueCount === 0) {
    const clones = nodes.map(node => node.type === 'Array' ? new Array<unknown>(node.length ?? 0) : {});
    const read = (value: EncodedValue): unknown => typeof value === 'object' && value !== null
      ? clones[(value as { ref: number }).ref] : value;
    for (const node of nodes) for (const [key, value] of node.properties ?? []) {
      Object.defineProperty(clones[node.id], key, { value: read(value), enumerable: true, writable: true, configurable: true });
    }
    return { value: read(root), structuredValueCount: 0, complete: true, failures: [] };
  }
  return {
    value: { encoding: 'primary-raw-value', encodingVersion: 1, type: 'StructuredCloneGraph', root, nodes },
    structuredValueCount, complete: failures.length === 0, failures,
  };
}
