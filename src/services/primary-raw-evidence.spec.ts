import 'fake-indexeddb/auto';

import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DB_CONFIG } from '../app/core/state/persistence/indexeddb.service';
import type { Project } from '../models';
import {
  buildRawEvidencePackage,
  buildRawEvidenceRead,
  type RawEvidenceLocalState,
} from './data-safety-export-evidence';
import { serializeRawEvidence } from './data-safety-evidence-json';
import { serializeRawExportEvidencePackage } from './raw-export-evidence-serialization.helpers';
import {
  assessPrimaryRawEvidenceForStrictExport,
  encodePrimaryRawEvidenceValue,
  readPrimaryRawEvidence,
  type PrimaryRawEvidence,
  type PrimaryRawStoreEvidence,
} from './primary-raw-evidence';

const OWNER = 'user-1';
const TIMESTAMP = '2026-12-17T00:00:00.000Z';

interface PrimaryRawGraph {
  encoding: 'primary-raw-value';
  encodingVersion: 1;
  type: 'StructuredCloneGraph';
  root: { ref: number };
  nodes: Array<Record<string, any> & {
    id: number;
    type: string;
    properties?: Array<[string, unknown]>;
  }>;
}

function asPrimaryRawGraph(value: unknown): PrimaryRawGraph {
  expect(value).toMatchObject({
    encoding: 'primary-raw-value',
    encodingVersion: 1,
    type: 'StructuredCloneGraph',
    root: { ref: expect.any(Number) },
  });
  return value as PrimaryRawGraph;
}

function graphProperty(
  node: PrimaryRawGraph['nodes'][number],
  key: string,
): unknown {
  return node.properties?.find(([name]) => name === key)?.[1];
}

function graphNode(graph: PrimaryRawGraph, value: unknown): PrimaryRawGraph['nodes'][number] {
  expect(value).toMatchObject({ ref: expect.any(Number) });
  const ref = (value as { ref: number }).ref;
  const node = graph.nodes[ref];
  expect(node).toBeDefined();
  return node!;
}

function emptyLocalState(primaryStoreEvidence: PrimaryRawEvidence): RawEvidenceLocalState {
  return {
    offlineSnapshot: { localStorage: null, indexedDb: null, pendingWrites: [] },
    projectCursors: [],
    storeMeta: null,
    consistency: 'UNVERIFIED',
    readWindow: {
      startedAt: TIMESTAMP,
      finishedAt: TIMESTAMP,
      snapshotSource: 'none',
      cursorSource: 'none',
      note: 'test fixture',
    },
    coverage: {
      localStorageSnapshot: false,
      indexedDbSnapshot: false,
      cursorStoreRead: false,
      storeMeta: false,
      pendingWrites: true,
      cursors: { expectedProjectIds: [], foundProjectIds: [], missingProjectIds: [] },
    },
    primaryStoreEvidence,
  };
}

function rawProject(): Project {
  return { id: 'project-1', name: 'Project', tasks: [], connections: [] } as unknown as Project;
}

function compoundKeyDescriptor(date: Date): unknown[] {
  return [
    'compound',
    { encoding: 'primary-date-key', encodingVersion: 1, milliseconds: date.getTime() },
    [{ encoding: 'primary-date-key', encodingVersion: 1, milliseconds: 0 }],
  ];
}

function buildEvidencePackage(
  evidence: PrimaryRawEvidence,
  localState: RawEvidenceLocalState = emptyLocalState(evidence),
) {
  const read = buildRawEvidenceRead([rawProject()], OWNER, localState);
  return buildRawEvidencePackage({
    exportedAt: TIMESTAMP,
    ownerUserId: OWNER,
    reason: 'primary-raw-evidence-test',
    source: read.source,
    localState: read.localState,
  });
}

function serializeEvidence(evidence: PrimaryRawEvidence) {
  const serialized = serializeRawEvidence(buildEvidencePackage(evidence));
  return { serialized, parsed: JSON.parse(serialized.text) as Record<string, any> };
}

function openDatabase(
  indexedDb: IDBFactory,
  version: number,
  upgrade: (db: IDBDatabase) => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDb.open(DB_CONFIG.name, version);
    request.onupgradeneeded = () => upgrade(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function createCanonicalStores(db: IDBDatabase): void {
  db.createObjectStore(DB_CONFIG.stores.projects, { keyPath: 'id' });
  db.createObjectStore(DB_CONFIG.stores.tasks, { keyPath: 'id' });
  db.createObjectStore(DB_CONFIG.stores.connections, { keyPath: 'id' });
  db.createObjectStore(DB_CONFIG.stores.meta, { keyPath: 'key' });
  db.createObjectStore(DB_CONFIG.stores.syncCursors, { keyPath: 'key' });
}

async function putRows(db: IDBDatabase, rows: Array<[string, unknown, IDBValidKey?]>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([...new Set(rows.map(([store]) => store))], 'readwrite');
    for (const [storeName, value, key] of rows) {
      const store = tx.objectStore(storeName);
      if (key === undefined) store.put(value);
      else store.put(value, key);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

async function readAllRows(db: IDBDatabase, storeName: string): Promise<unknown[]> {
  const tx = db.transaction(storeName, 'readonly');
  return await new Promise((resolve, reject) => {
    const request = tx.objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

describe('primary raw evidence', () => {
  let factory: IDBFactory;

  beforeEach(() => {
    factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('captures exact rows, physical keys, and canonical schema in one readonly transaction without mutation', async () => {
    const db = await openDatabase(factory, 1, createCanonicalStores);
    const project = {
      id: 'project-1',
      name: 'Project',
      extra: { text: 'raw' },
    };
    await putRows(db, [
      [DB_CONFIG.stores.projects, project],
      [DB_CONFIG.stores.tasks, { id: 'task-1', content: 'task' }],
      [DB_CONFIG.stores.connections, { id: 'connection-1' }],
      [DB_CONFIG.stores.meta, { key: 'meta', version: 3 }],
      [DB_CONFIG.stores.syncCursors, { key: 'project:user-1:project-1', cursor: { id: 'task-1' } }],
    ]);
    const before = await Promise.all([
      readAllRows(db, DB_CONFIG.stores.projects),
      readAllRows(db, DB_CONFIG.stores.tasks),
      readAllRows(db, DB_CONFIG.stores.connections),
      readAllRows(db, DB_CONFIG.stores.meta),
      readAllRows(db, DB_CONFIG.stores.syncCursors),
    ]);
    const transactionSpy = vi.spyOn(db, 'transaction');
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put');
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete');
    const clearSpy = vi.spyOn(IDBObjectStore.prototype, 'clear');

    const evidence = await readPrimaryRawEvidence({ db, now: () => new Date(TIMESTAMP) });

    expect(evidence.coverage).toMatchObject({ status: 'complete', complete: true });
    expect(evidence.stores.every(store => store.status === 'captured' && store.complete)).toBe(true);
    expect(evidence.ownerProven).toBe(false);
    expect(evidence.deviceScoped).toBe(true);
    expect(evidence.coverage.missingStoreNames).toEqual([]);
    expect(evidence.coverage.schemaMismatchStoreNames).toEqual([]);
    expect(transactionSpy).toHaveBeenCalledOnce();
    expect(transactionSpy.mock.calls[0]?.[1]).toBe('readonly');
    expect(putSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(clearSpy).not.toHaveBeenCalled();
    expect(db.version).toBe(1);
    expect(evidence.stores.map(store => store.name)).toEqual([
      DB_CONFIG.stores.projects,
      DB_CONFIG.stores.tasks,
      DB_CONFIG.stores.connections,
      DB_CONFIG.stores.meta,
      DB_CONFIG.stores.syncCursors,
    ]);
    const projectsStore = evidence.stores.find(store => store.name === DB_CONFIG.stores.projects)!;
    expect(projectsStore.schema).toEqual({
      keyPath: 'id',
      autoIncrement: false,
      expectedKeyPath: 'id',
      canonical: true,
    });
    expect(projectsStore.rows).toEqual([{ physicalKey: 'project-1', physicalKeyKind: 'string', value: project }]);
    expect(assessPrimaryRawEvidenceForStrictExport(evidence).requiresRawEvidence).toBe(false);

    const after = await Promise.all([
      readAllRows(db, DB_CONFIG.stores.projects),
      readAllRows(db, DB_CONFIG.stores.tasks),
      readAllRows(db, DB_CONFIG.stores.connections),
      readAllRows(db, DB_CONFIG.stores.meta),
      readAllRows(db, DB_CONFIG.stores.syncCursors),
    ]);
    expect(after).toEqual(before);
    db.close();

    const { serialized, parsed } = serializeEvidence(evidence);
    expect(parsed.localState.primaryStoreEvidence).toMatchObject({
      restorable: false,
      deviceScoped: true,
      ownerProven: false,
    });
    expect(serialized.encoding.anomalyCount).toBe(0);
    expect(parsed.localState.primaryStoreEvidence.stores[0].rows[0]).toEqual({
      physicalKey: 'project-1',
      physicalKeyKind: 'string',
      value: project,
    });
  });

  it('captures out-of-line Date and binary physical keys and reports wrong schema/missing stores explicitly', async () => {
    const dateKey = new Date(TIMESTAMP);
    const nestedDateKey = new Date('2027-02-03T04:05:06.789Z');
    const compoundKey: IDBValidKey = ['compound', nestedDateKey, [new Date(0)]];
    const binaryKey = new Uint8Array([0, 1, 255]).buffer;
    const db = await openDatabase(factory, 1, opened => {
      opened.createObjectStore(DB_CONFIG.stores.projects);
      opened.createObjectStore(DB_CONFIG.stores.tasks, { keyPath: 'ownerUserId' });
      opened.createObjectStore(DB_CONFIG.stores.meta, { keyPath: 'key' });
      opened.createObjectStore(DB_CONFIG.stores.syncCursors, { keyPath: 'key' });
    });
    await putRows(db, [
      [DB_CONFIG.stores.projects, { kind: 'date-key' }, dateKey],
      [DB_CONFIG.stores.projects, { kind: 'compound-key' }, compoundKey],
      [DB_CONFIG.stores.projects, { kind: 'binary-key' }, binaryKey],
      [DB_CONFIG.stores.tasks, { ownerUserId: OWNER, id: 'task-out-of-line' }],
    ]);
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put');

    const evidence = await readPrimaryRawEvidence({ db });

    expect(evidence.coverage.status).toBe('partial');
    expect(evidence.coverage.complete).toBe(false);
    expect(evidence.coverage.missingStoreNames).toContain(DB_CONFIG.stores.connections);
    expect(evidence.coverage.schemaMismatchStoreNames).toEqual(expect.arrayContaining([
      DB_CONFIG.stores.projects,
      DB_CONFIG.stores.tasks,
    ]));
    expect(putSpy).not.toHaveBeenCalled();
    expect(db.version).toBe(1);
    const projects = evidence.stores.find(store => store.name === DB_CONFIG.stores.projects)!;
    expect(projects.schema).toEqual({
      keyPath: null,
      autoIncrement: false,
      expectedKeyPath: 'id',
      canonical: false,
    });
    expect(projects.rows).toHaveLength(3);
    const dateRow = projects.rows.find(row => row.physicalKeyKind === 'date')!;
    expect(dateRow.physicalKey).toEqual({
      encoding: 'primary-date-key',
      encodingVersion: 1,
      milliseconds: dateKey.getTime(),
    });
    const compoundRow = projects.rows.find(row => row.physicalKeyKind === 'array')!;
    expect(compoundRow.physicalKey).toEqual([
      'compound',
      { encoding: 'primary-date-key', encodingVersion: 1, milliseconds: nestedDateKey.getTime() },
      [{ encoding: 'primary-date-key', encodingVersion: 1, milliseconds: 0 }],
    ]);
    const binaryRow = projects.rows.find(row => row.physicalKeyKind === 'binary')!;
    expect(binaryRow.physicalKey).toEqual({
      encoding: 'primary-binary-key',
      encodingVersion: 1,
      constructorName: 'ArrayBuffer',
      byteLength: 3,
      bytes: [0, 1, 255],
    });
    expect(assessPrimaryRawEvidenceForStrictExport(evidence).requiresRawEvidence).toBe(true);
    db.close();

    const { serialized, parsed } = serializeEvidence(evidence);
    expect(serialized.encoding.anomalyCount).toBe(0);
    const serializedProjects = parsed.localState.primaryStoreEvidence.stores
      .find((store: PrimaryRawStoreEvidence) => store.name === DB_CONFIG.stores.projects) as PrimaryRawStoreEvidence;
    expect(serializedProjects.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        physicalKey: { encoding: 'primary-date-key', encodingVersion: 1, milliseconds: dateKey.getTime() },
        physicalKeyKind: 'date',
      }),
      expect.objectContaining({
        physicalKey: compoundKeyDescriptor(nestedDateKey),
        physicalKeyKind: 'array',
      }),
      expect.objectContaining({ physicalKey: expect.objectContaining({ bytes: [0, 1, 255] }), physicalKeyKind: 'binary' }),
    ]));
  });

  it('keeps compound Date key types through the split JSON fallback', async () => {
    const nestedDateKey = new Date('2027-02-03T04:05:06.789Z');
    const compoundKey: IDBValidKey = [nestedDateKey, ['nested', new Date(0)], 'leaf'];
    const db = await openDatabase(factory, 1, opened => {
      opened.createObjectStore(DB_CONFIG.stores.projects);
    });
    await putRows(db, [[DB_CONFIG.stores.projects, { kind: 'compound-date-key' }, compoundKey]]);

    const evidence = await readPrimaryRawEvidence({ db });
    db.close();

    const localState = emptyLocalState(evidence);
    localState.offlineSnapshot = {
      localStorage: null,
      indexedDb: null,
      pendingWrites: [new Map([['unsupported', 'companion']])],
    };
    const serialized = serializeRawExportEvidencePackage(buildEvidencePackage(evidence, localState));
    const parsed = JSON.parse(serialized.text);
    const row = parsed.localState.primaryStoreEvidence.stores
      .find((store: PrimaryRawStoreEvidence) => store.name === DB_CONFIG.stores.projects)!.rows[0];

    expect(serialized.partial).toBe(true);
    expect(parsed.localState.partialEvidence.reasonCodes).toContain(
      'raw-export-field-omitted:localState.offlineSnapshot:map',
    );
    expect(row.physicalKeyKind).toBe('array');
    expect(row.physicalKey).toEqual([
      { encoding: 'primary-date-key', encodingVersion: 1, milliseconds: nestedDateKey.getTime() },
      ['nested', { encoding: 'primary-date-key', encodingVersion: 1, milliseconds: 0 }],
      'leaf',
    ]);
  });

  it('preserves non-finite number physical keys through the split JSON fallback', async () => {
    const compoundNumberKey: IDBValidKey = [
      Number.POSITIVE_INFINITY,
      ['nested', Number.NEGATIVE_INFINITY],
      3.5,
    ];
    const db = await openDatabase(factory, 1, opened => {
      opened.createObjectStore(DB_CONFIG.stores.projects);
    });
    await putRows(db, [
      [DB_CONFIG.stores.projects, { kind: 'positive-infinity-key' }, Number.POSITIVE_INFINITY],
      [DB_CONFIG.stores.projects, { kind: 'negative-infinity-key' }, Number.NEGATIVE_INFINITY],
      [DB_CONFIG.stores.projects, { kind: 'finite-number-key' }, 42.25],
      [DB_CONFIG.stores.projects, { kind: 'compound-number-key' }, compoundNumberKey],
    ]);

    const evidence = await readPrimaryRawEvidence({ db });
    db.close();

    const projects = evidence.stores.find(store => store.name === DB_CONFIG.stores.projects)!;
    const numberRows = projects.rows.filter(row => row.physicalKeyKind === 'number');
    expect(numberRows).toHaveLength(3);
    expect(numberRows.map(row => row.physicalKey)).toEqual(expect.arrayContaining([
      { encoding: 'primary-number-key', encodingVersion: 1, value: '-Infinity' },
      42.25,
      { encoding: 'primary-number-key', encodingVersion: 1, value: 'Infinity' },
    ]));
    const compoundRow = projects.rows.find(row => row.physicalKeyKind === 'array')!;
    expect(compoundRow.physicalKey).toEqual([
      { encoding: 'primary-number-key', encodingVersion: 1, value: 'Infinity' },
      ['nested', { encoding: 'primary-number-key', encodingVersion: 1, value: '-Infinity' }],
      3.5,
    ]);

    const localState = emptyLocalState(evidence);
    localState.offlineSnapshot = {
      localStorage: null,
      indexedDb: null,
      pendingWrites: [new Map([['unsupported', 'companion']])],
    };
    const serialized = serializeRawExportEvidencePackage(buildEvidencePackage(evidence, localState));
    const parsed = JSON.parse(serialized.text);
    const parsedProjects = parsed.localState.primaryStoreEvidence.stores
      .find((store: PrimaryRawStoreEvidence) => store.name === DB_CONFIG.stores.projects) as PrimaryRawStoreEvidence;

    expect(serialized.partial).toBe(true);
    expect(parsedProjects.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        physicalKey: { encoding: 'primary-number-key', encodingVersion: 1, value: 'Infinity' },
        physicalKeyKind: 'number',
      }),
      expect.objectContaining({
        physicalKey: { encoding: 'primary-number-key', encodingVersion: 1, value: '-Infinity' },
        physicalKeyKind: 'number',
      }),
      expect.objectContaining({ physicalKey: 42.25, physicalKeyKind: 'number' }),
      expect.objectContaining({
        physicalKey: [
          { encoding: 'primary-number-key', encodingVersion: 1, value: 'Infinity' },
          ['nested', { encoding: 'primary-number-key', encodingVersion: 1, value: '-Infinity' }],
          3.5,
        ],
        physicalKeyKind: 'array',
      }),
    ]));
  });

  it('bounds nested array physical keys iteratively without dropping the row', async () => {
    const db = await openDatabase(factory, 1, createCanonicalStores);
    let deepKey: unknown = 'leaf';
    for (let index = 0; index < 130; index += 1) deepKey = [deepKey];
    await putRows(db, [[DB_CONFIG.stores.projects, { id: deepKey }]]);

    const evidence = await readPrimaryRawEvidence({ db });
    const store = evidence.stores.find(item => item.name === DB_CONFIG.stores.projects)!;

    expect(evidence.coverage).toMatchObject({ status: 'partial', complete: false });
    expect(evidence.coverage.failures).toContainEqual(expect.objectContaining({
      code: 'physical-key-depth-limit',
      storeName: DB_CONFIG.stores.projects,
      rowIndex: 0,
      path: expect.stringMatching(/^\$\//),
    }));
    expect(store).toMatchObject({ status: 'partial', complete: false });
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({
      physicalKeyKind: 'array',
      value: expect.objectContaining({
        encoding: 'primary-raw-value',
        type: 'StructuredCloneGraph',
      }),
    });
    db.close();
  });

  it('losslessly encodes structured-clone values captured from primary rows without codec failures', async () => {
    const db = await openDatabase(factory, 1, createCanonicalStores);
    const bytes = new Uint8Array([7, 8, 9]);
    const regex = /a+b/gi;
    const project = {
      id: 'project-structured',
      bytes,
      map: new Map<unknown, unknown>([['nested', new Set([1, 'two'])]]),
      regex,
    };
    await putRows(db, [[DB_CONFIG.stores.projects, project]]);
    const before = await readAllRows(db, DB_CONFIG.stores.projects);

    const evidence = await readPrimaryRawEvidence({ db });
    const row = evidence.stores.find(store => store.name === DB_CONFIG.stores.projects)?.rows[0];
    const graph = asPrimaryRawGraph(row?.value);
    const root = graph.nodes[graph.root.ref]!;

    expect(evidence.coverage).toMatchObject({ status: 'complete', complete: true });
    expect(evidence.coverage.structuredValueCount).toBeGreaterThan(0);
    expect(graphProperty(root, 'id')).toBe('project-structured');
    const bytesNode = graphNode(graph, graphProperty(root, 'bytes'));
    expect(bytesNode).toMatchObject({
      type: 'Uint8Array',
      byteOffset: 0,
      byteLength: 3,
      length: 3,
    });
    expect(graphNode(graph, bytesNode.buffer)).toMatchObject({
      type: 'ArrayBuffer',
      byteLength: 3,
      base64: 'BwgJ',
    });
    const regexNode = graphNode(graph, graphProperty(root, 'regex'));
    expect(regexNode).toMatchObject({
      type: 'RegExp',
      source: 'a+b',
      flags: 'gi',
    });
    const mapNode = graphNode(graph, graphProperty(root, 'map'));
    expect(mapNode.type).toBe('Map');
    const mapEntries = mapNode.entries as Array<[unknown, unknown]>;
    expect(mapEntries[0]?.[0]).toBe('nested');
    expect(graphNode(graph, mapEntries[0]?.[1])).toMatchObject({
      type: 'Set',
      values: [1, 'two'],
    });
    expect(assessPrimaryRawEvidenceForStrictExport(evidence).reasons)
      .toContain('structured-clone-values-require-raw-evidence');
    expect(await readAllRows(db, DB_CONFIG.stores.projects)).toEqual(before);
    db.close();

    const { serialized, parsed } = serializeEvidence(evidence);
    expect(serialized.encoding.anomalyCount).toBe(0);
    const parsedGraph = asPrimaryRawGraph(
      parsed.localState.primaryStoreEvidence.stores[0].rows[0].value,
    );
    const parsedRoot = parsedGraph.nodes[parsedGraph.root.ref]!;
    const parsedBytes = graphNode(parsedGraph, graphProperty(parsedRoot, 'bytes'));
    expect(graphNode(parsedGraph, parsedBytes.buffer)).toMatchObject({ base64: 'BwgJ' });
    const parsedMap = graphNode(parsedGraph, graphProperty(parsedRoot, 'map'));
    expect((parsedMap.entries as Array<[unknown, unknown]>)[0]?.[0]).toBe('nested');
  });

  it('delegates structured values to the iterative graph codec', async () => {
    const blob = new Blob([new Uint8Array([4, 5, 6])], { type: 'application/octet-stream' });
    const typed = new Uint8Array([7, 8, 9]);
    const regex = /a+b/gi;
    regex.lastIndex = 2;

    const encoded = await encodePrimaryRawEvidenceValue({
      blob,
      buffer: new Uint8Array([10, 11]).buffer,
      typed,
      map: new Map<unknown, unknown>([
        [{ key: 'object-key' }, new Set([blob, 'x'])],
      ]),
      set: new Set([typed]),
      regex,
    });
    const graph = asPrimaryRawGraph(encoded.value);
    const root = graph.nodes[graph.root.ref]!;

    expect(encoded).toMatchObject({ complete: true, failures: [] });
    expect(encoded.structuredValueCount).toBeGreaterThan(0);
    expect(graphNode(graph, graphProperty(root, 'buffer'))).toMatchObject({
      type: 'ArrayBuffer',
      byteLength: 2,
      base64: 'Cgs=',
    });
    const typedNode = graphNode(graph, graphProperty(root, 'typed'));
    expect(typedNode).toMatchObject({
      type: 'Uint8Array',
      byteOffset: 0,
      byteLength: 3,
      length: 3,
    });
    expect(graphNode(graph, typedNode.buffer)).toMatchObject({ base64: 'BwgJ' });
    expect(graphNode(graph, graphProperty(root, 'regex'))).toMatchObject({
      type: 'RegExp',
      source: 'a+b',
      flags: 'gi',
      lastIndex: 2,
    });
    expect(graphNode(graph, graphProperty(root, 'blob'))).toMatchObject({
      type: 'Blob',
      byteLength: 3,
      base64: 'BAUG',
      mimeType: 'application/octet-stream',
    });
    const mapNode = graphNode(graph, graphProperty(root, 'map'));
    const entries = mapNode.entries as Array<[unknown, unknown]>;
    expect(graphNode(graph, entries[0]?.[0])).toMatchObject({
      type: 'Object',
      properties: [['key', 'object-key']],
    });
    const setNode = graphNode(graph, entries[0]?.[1]);
    expect(setNode.type).toBe('Set');
    expect((setNode.values as unknown[])[0]).toEqual(graphProperty(root, 'blob'));
    expect((setNode.values as unknown[])[1]).toBe('x');
    const rootSetNode = graphNode(graph, graphProperty(root, 'set'));
    expect((rootSetNode.values as unknown[])[0]).toEqual(graphProperty(root, 'typed'));
  });

  it('propagates codec budget failures into partial store and coverage evidence', async () => {
    const db = await openDatabase(factory, 1, createCanonicalStores);
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let index = 0; index < 105; index += 1) {
      const next: Record<string, unknown> = {};
      cursor['next'] = next;
      cursor = next;
    }
    await putRows(db, [[DB_CONFIG.stores.projects, {
      id: 'project-deep',
      retained: 'keep',
      deep,
    }]]);

    const evidence = await readPrimaryRawEvidence({ db });
    const store = evidence.stores.find(item => item.name === DB_CONFIG.stores.projects)!;
    const graph = asPrimaryRawGraph(store.rows[0]?.value);
    const root = graph.nodes[graph.root.ref]!;

    expect(evidence.coverage).toMatchObject({ status: 'partial', complete: false });
    expect(evidence.coverage.failures).toContainEqual(expect.objectContaining({
      code: 'depth-limit',
      storeName: DB_CONFIG.stores.projects,
      rowIndex: 0,
      path: expect.stringMatching(/^\$\/deep/),
    }));
    expect(store).toMatchObject({ status: 'partial', complete: false });
    expect(store.failures).toContainEqual(expect.objectContaining({
      code: 'depth-limit',
      rowIndex: 0,
      path: expect.stringMatching(/^\$\/deep/),
    }));
    expect(graphProperty(root, 'id')).toBe('project-deep');
    expect(graphProperty(root, 'retained')).toBe('keep');
    expect(assessPrimaryRawEvidenceForStrictExport(evidence).reasons)
      .toEqual(expect.arrayContaining(['raw-capture-partial', 'depth-limit']));
    db.close();
  });

  it('reports missing, blocked, and unavailable opens explicitly without creating a database', async () => {
    const missing = await readPrimaryRawEvidence({ openDb: async () => ({ status: 'missing' }) });
    expect(missing.coverage).toMatchObject({ status: 'missing', complete: false });
    expect(missing.coverage.failures).toContainEqual(expect.objectContaining({ code: 'database-missing' }));

    const blocked = await readPrimaryRawEvidence({ openDb: async () => ({ status: 'blocked' }) });
    expect(blocked.coverage).toMatchObject({ status: 'blocked', complete: false });
    expect(blocked.coverage.failures).toContainEqual(expect.objectContaining({ code: 'database-blocked' }));

    const unavailable = await readPrimaryRawEvidence({
      openDb: async () => ({ status: 'read-error', error: new Error('sensitive raw payload') }),
    });
    expect(unavailable.coverage).toMatchObject({ status: 'unavailable', complete: false });
    expect(JSON.stringify(unavailable)).not.toContain('sensitive raw payload');
    expect(assessPrimaryRawEvidenceForStrictExport(missing).requiresRawEvidence).toBe(false);
    expect(assessPrimaryRawEvidenceForStrictExport(blocked).requiresRawEvidence).toBe(true);
    expect(assessPrimaryRawEvidenceForStrictExport(unavailable).requiresRawEvidence).toBe(true);

    const missingDefault = await readPrimaryRawEvidence();
    expect(missingDefault.coverage).toMatchObject({ status: 'missing', complete: false });
    const databases = await factory.databases();
    expect(databases.some(database => database.name === DB_CONFIG.name)).toBe(false);
  });

  it('opens an existing database without an upgrade and records cursor/transaction aborts as partial', async () => {
    const db = await openDatabase(factory, 1, createCanonicalStores);
    await putRows(db, [[DB_CONFIG.stores.projects, { id: 'project-1' }]]);
    const openSpy = vi.spyOn(factory, 'open');
    const existing = await readPrimaryRawEvidence();
    expect(openSpy).toHaveBeenCalledWith(DB_CONFIG.name);
    expect(existing.coverage.status).toBe('complete');
    expect(db.version).toBe(1);
    db.close();

    const abortDb = await openDatabase(factory, 1, () => undefined);
    await putRows(abortDb, [[DB_CONFIG.stores.projects, { id: 'project-before-abort' }]]);
    const before = await readAllRows(abortDb, DB_CONFIG.stores.projects);
    const originalOpenCursor = IDBObjectStore.prototype.openCursor;
    const cursorSpy = vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (this: IDBObjectStore) {
      const request = originalOpenCursor.call(this);
      try { this.transaction.abort(); } catch { /* transaction may already be inactive */ }
      return request;
    });

    const aborted = await readPrimaryRawEvidence({ db: abortDb });
    cursorSpy.mockRestore();

    expect(aborted.coverage.status).toBe('partial');
    expect(aborted.coverage.complete).toBe(false);
    const abortedStores = aborted.stores.filter(store => store.status === 'partial');
    expect(abortedStores).toHaveLength(1);
    expect(aborted.coverage.storeNamesRead).toEqual([abortedStores[0]!.name]);
    expect(aborted.stores.filter(store => store.status === 'not-read').every(store => !store.complete)).toBe(true);
    expect(aborted.coverage.failures.some(failure => /abort|failed/i.test(failure.code))).toBe(true);
    expect(await readAllRows(abortDb, DB_CONFIG.stores.projects)).toEqual(before);
    abortDb.close();
  });
});
