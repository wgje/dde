import { describe, expect, it, vi } from 'vitest';
import type { Project } from '../models';
import {
  adaptDataSafetyExport,
  buildPartialRawEvidenceLocalState,
  buildRawEvidencePackage,
  buildRawEvidenceRead,
  isConnectionIdentityExportError,
  type RawEvidenceLocalState,
  type StrictOpenedDb,
} from './data-safety-export-evidence';
import { ExportConnectionIdentityVersionError } from './disaster-backup.service';
import {
  PRIMARY_RAW_EVIDENCE_REQUIRED_CODE,
  PrimaryRawEvidenceRequiredError,
  type PrimaryRawEvidence,
} from './primary-raw-evidence';

function emptyLocalState(overrides: Partial<RawEvidenceLocalState> = {}): RawEvidenceLocalState {
  return {
    offlineSnapshot: { localStorage: null, indexedDb: null, pendingWrites: [] },
    projectCursors: [],
    storeMeta: null,
    consistency: 'UNVERIFIED',
    readWindow: {
      startedAt: '2026-12-08T00:00:00.000Z',
      finishedAt: '2026-12-08T00:00:00.001Z',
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
    ...overrides,
  };
}

function emptyRead() {
  return {
    source: { projects: [], tasks: [], connections: [], syncCursors: [], meta: null },
    localState: emptyLocalState(),
  };
}

async function caught(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    return new Error(String(error));
  }
  throw new Error('Expected the promise to reject');
}

function identityError(): ExportConnectionIdentityVersionError {
  return new ExportConnectionIdentityVersionError('project-1', 'conn-1', 'bad');
}

function primaryRawEvidenceFixture(): PrimaryRawEvidence {
  return {
    schemaVersion: 1,
    exportKind: 'raw-primary-store-evidence',
    restorable: false,
    deviceScoped: true,
    ownerProven: false,
    dbName: 'nanoflow-store-cache',
    capturedAt: '2026-12-17T00:00:00.000Z',
    coverage: {
      status: 'partial',
      complete: false,
      storeNamesRequested: ['projects', 'tasks', 'connections', 'meta', 'sync_cursors'],
      storeNamesRead: ['projects'],
      missingStoreNames: ['tasks', 'connections', 'meta', 'sync_cursors'],
      schemaMismatchStoreNames: [],
      failures: [{ code: 'store-missing', storeName: 'tasks' }],
    },
    stores: [],
  };
}

function project(overrides: Record<string, unknown> = {}): Project {
  return {
    id: 'project-1',
    name: 'Raw',
    description: '',
    createdDate: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    version: 1,
    tasks: [{
      id: 'task-1',
      title: 'Task',
      content: 'raw body',
      stage: 1,
      parentId: null,
      order: 0,
      rank: 100,
      status: 'active',
      x: 0,
      y: 0,
      createdDate: '2026-12-01T00:00:00.000Z',
      displayId: '1',
      deletedMeta: { parentId: 'task-parent', stage: 1, order: 0, rank: 100, x: 0, y: 0 },
      deletedConnections: [{ id: 'conn-deleted', source: 'task-1', target: 'task-2' }],
      structureToken: 'token-1',
    }],
    connections: [{
      id: 'conn-1',
      source: 'task-1',
      target: 'task-2',
      identityVersion: 'bad',
    } as unknown as Project['connections'][number]],
    ...overrides,
  } as Project;
}

describe('isConnectionIdentityExportError', () => {
  it('accepts only the typed error with its identity payload', () => {
    expect(isConnectionIdentityExportError(identityError())).toBe(true);
    expect(isConnectionIdentityExportError(new Error('owner changed'))).toBe(false);
    expect(isConnectionIdentityExportError({ name: 'ExportConnectionIdentityVersionError' })).toBe(false);
  });
});

describe('adaptDataSafetyExport', () => {
  it('returns strict output without reading evidence and works with an ownerless local export', async () => {
    const readEvidence = vi.fn();
    const strictValue = { blob: new Blob(['{}']), payload: {} };
    const result = await adaptDataSafetyExport({
      strict: async () => ({ value: strictValue }),
      readEvidence,
      ownerUserId: () => null,
      authFence: () => null,
    });
    expect(result).toEqual({ kind: 'strict', value: strictValue, deferredCloudUserState: false });
    expect(readEvidence).not.toHaveBeenCalled();
  });

  it('propagates non-identity failures unchanged without reading evidence', async () => {
    for (const error of [
      new Error('owner changed'),
      new Error('quota exceeded'),
      new Error('sync cursor record is invalid'),
      Object.assign(new Error('storage failed'), { name: 'EvidenceDbBlockedError' }),
    ]) {
      const readEvidence = vi.fn();
      await expect(adaptDataSafetyExport({
        strict: async () => { throw error; },
        readEvidence,
        ownerUserId: () => 'user-1',
        authFence: () => 'fence-1',
      })).rejects.toBe(error);
      expect(readEvidence).not.toHaveBeenCalled();
    }
  });

  it('rejects an owner change before strict export', async () => {
    const error = await caught(adaptDataSafetyExport({
      strict: async () => ({ value: {} }),
      readEvidence: vi.fn(),
      ownerUserId: () => 'user-2',
      authFence: () => 'fence-2',
      initialOwnerUserId: 'user-1',
      initialAuthFence: 'fence-1',
    }));
    expect(error.message).toMatch(/owner changed/i);
  });

  it('refuses raw evidence when no owner can be proven, even for the typed error', async () => {
    const readEvidence = vi.fn();
    const error = await caught(adaptDataSafetyExport({
      strict: async () => { throw identityError(); },
      readEvidence,
      ownerUserId: () => null,
      authFence: () => null,
    }));
    expect(error.message).toMatch(/owner is unavailable/i);
    expect(readEvidence).not.toHaveBeenCalled();
  });

  it('rejects an owner or fence change during the evidence read', async () => {
    let owner = 'user-1';
    let fence = 'fence-1';
    const error = await caught(adaptDataSafetyExport({
      strict: async () => { throw identityError(); },
      readEvidence: async () => { owner = 'user-2'; fence = 'fence-2'; return emptyRead(); },
      ownerUserId: () => owner,
      authFence: () => fence,
      initialOwnerUserId: 'user-1',
      initialAuthFence: 'fence-1',
    }));
    expect(error.message).toMatch(/owner changed/i);
  });

  it('does not report success when the evidence read fails', async () => {
    const error = await caught(adaptDataSafetyExport({
      strict: async () => { throw identityError(); },
      readEvidence: async () => { throw new Error('IndexedDB read failed'); },
      ownerUserId: () => 'user-1',
      authFence: () => 'fence-1',
    }));
    expect(error.message).toBe('IndexedDB read failed');
  });

  it('routes an explicitly classified strict failure into the raw-evidence package', async () => {
    const classified = Object.assign(new Error('preference evidence incomplete'), { code: 'PREFERENCE_INCOMPLETE' });
    const readEvidence = vi.fn(async () => buildRawEvidenceRead([project()], 'user-1', emptyLocalState({
      userPreferences: { schemaVersion: 1, fields: { colorMode: { raw: '  "dark"  ' } } },
    })));
    const result = await adaptDataSafetyExport({
      strict: async () => { throw classified; },
      readEvidence,
      ownerUserId: () => 'user-1',
      authFence: () => 'fence-1',
      isRawEvidenceError: error => (error as { code?: unknown }).code === 'PREFERENCE_INCOMPLETE',
    });

    expect(readEvidence).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      kind: 'raw-evidence',
      evidence: {
        exportKind: 'raw-evidence',
        restorable: false,
        reason: 'preference evidence incomplete',
        localState: { userPreferences: { fields: { colorMode: { raw: '  "dark"  ' } } } },
      },
    });
  });

  it('routes typed primary raw-evidence failures and rejects owner/fence changes during the read', async () => {
    const primaryError = new PrimaryRawEvidenceRequiredError({
      requiresRawEvidence: true,
      coverageStatus: 'partial',
      reasons: ['filtered-cursor-rows:1'],
      invalidEntityRowCounts: {},
      invalidCursorRowCount: 1,
      unexpectedMetaRowCount: 0,
      schemaMismatchStoreNames: [],
    });
    const readEvidence = vi.fn(async () => buildRawEvidenceRead([project()], 'user-1', emptyLocalState({
      primaryStoreEvidence: primaryRawEvidenceFixture(),
      partialEvidence: { reasonCodes: ['filtered-cursor-rows:1'] },
    })));
    const result = await adaptDataSafetyExport({
      strict: async () => { throw primaryError; },
      readEvidence,
      ownerUserId: () => 'user-1',
      authFence: () => 'fence-1',
    });

    expect(readEvidence).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      kind: 'raw-evidence',
      evidence: {
        restorable: false,
        reason: primaryError.message,
        localState: {
          primaryStoreEvidence: {
            restorable: false,
            deviceScoped: true,
            ownerProven: false,
          },
        },
      },
    });

    let owner = 'user-1';
    const error = await caught(adaptDataSafetyExport({
      strict: async () => { throw primaryError; },
      readEvidence: async () => {
        owner = 'user-2';
        return buildRawEvidenceRead([project()], 'user-1', emptyLocalState());
      },
      ownerUserId: () => owner,
      authFence: () => 'fence-1',
      initialOwnerUserId: 'user-1',
      initialAuthFence: 'fence-1',
    }));
    expect(error.message).toMatch(/owner changed/i);
    expect((primaryError as { code?: unknown }).code).toBe(PRIMARY_RAW_EVIDENCE_REQUIRED_CODE);
  });

  it('marks partial companion evidence explicitly while retaining device-scoped primary evidence', () => {
    const localState = buildPartialRawEvidenceLocalState({
      ownerUserId: 'user-1',
      capturedAt: '2026-12-17T00:00:00.000Z',
      expectedProjectIds: ['project-1'],
      pendingWrites: [{ operationId: 'op-1' }],
      primaryStoreEvidence: primaryRawEvidenceFixture(),
      reasonCodes: ['owner-scoped-evidence-unverified', 'companion-owner-mismatch'],
    });

    expect(localState).toMatchObject({
      consistency: 'UNVERIFIED',
      partialEvidence: {
        reasonCodes: ['owner-scoped-evidence-unverified', 'companion-owner-mismatch'],
      },
      coverage: {
        localStorageSnapshot: false,
        indexedDbSnapshot: false,
        cursorStoreRead: false,
        storeMeta: false,
        pendingWrites: true,
        cursors: {
          expectedProjectIds: ['project-1'],
          foundProjectIds: [],
          missingProjectIds: ['project-1'],
        },
      },
      primaryStoreEvidence: {
        restorable: false,
        deviceScoped: true,
        ownerProven: false,
      },
    });
  });

  it('preserves device-scoped foreign primary rows inside UNVERIFIED partial evidence', () => {
    const foreignTask = { id: 'foreign-task', ownerUserId: 'user-2', projectId: 'foreign-project' };
    const primaryStoreEvidence: PrimaryRawEvidence = {
      ...primaryRawEvidenceFixture(),
      coverage: {
        status: 'partial',
        complete: false,
        storeNamesRequested: ['projects', 'tasks', 'connections', 'meta', 'sync_cursors'],
        storeNamesRead: ['projects', 'tasks'],
        missingStoreNames: ['connections', 'meta', 'sync_cursors'],
        schemaMismatchStoreNames: [],
        failures: [{ code: 'store-missing', storeName: 'connections' }],
      },
      stores: [{
        name: 'tasks',
        status: 'captured',
        complete: true,
        schema: { keyPath: 'id', autoIncrement: false, expectedKeyPath: 'id', canonical: true },
        rows: [{
          physicalKey: 'foreign-task',
          physicalKeyKind: 'string',
          value: foreignTask,
        }],
        observedRowCount: 1,
        failures: [],
      }],
    };
    const localState = buildPartialRawEvidenceLocalState({
      ownerUserId: 'user-1',
      capturedAt: '2026-12-17T00:00:00.000Z',
      expectedProjectIds: ['project-1'],
      pendingWrites: [{ id: 'pending-1' }],
      primaryStoreEvidence,
      reasonCodes: ['owner-scoped-evidence-unverified', 'companion-owner-mismatch'],
    });
    const read = buildRawEvidenceRead([project()], 'user-1', localState);

    expect(read.localState.primaryStoreEvidence).toMatchObject({
      restorable: false,
      deviceScoped: true,
      ownerProven: false,
    });
    expect(read.localState.primaryStoreEvidence?.stores
      .find(store => store.name === 'tasks')?.rows[0]?.value).toEqual(foreignTask);
    expect(read.localState.consistency).toBe('UNVERIFIED');
    expect(read.localState.partialEvidence?.reasonCodes).toEqual([
      'owner-scoped-evidence-unverified',
      'companion-owner-mismatch',
    ]);
    expect(JSON.stringify(read.source.tasks)).not.toContain('foreign-task');
  });

  it('builds a non-restorable raw package preserving the typed invalid value', async () => {
    const invalidValue = { nested: ['bad', 3] };
    const result = await adaptDataSafetyExport({
      strict: async () => {
        throw new ExportConnectionIdentityVersionError('project-1', 'conn-1', invalidValue);
      },
      readEvidence: async () => buildRawEvidenceRead([project()], 'user-1', emptyLocalState({
        offlineSnapshot: {
          localStorage: '{"ownerUserId":"user-1"}',
          indexedDb: '{"ownerUserId":"user-1"}',
          pendingWrites: [{ operationId: 'op-1', raw: { keep: true } }],
        },
        projectCursors: [{ key: 'project:user-1:project-1', userId: 'user-1', cursor: { updatedAt: '2026-12-02T00:00:00.000Z' } }],
        storeMeta: { lastAuthenticatedUser: { userId: 'user-1' } },
      })),
      ownerUserId: () => 'user-1',
      authFence: () => 'fence-1',
    });

    expect(result.kind).toBe('raw-evidence');
    if (result.kind !== 'raw-evidence') throw new Error('expected raw evidence');
    expect(result.deferredCloudUserState).toBe(false);
    expect(result.evidence).toMatchObject({
      schemaVersion: '1.0.0',
      exportKind: 'raw-evidence',
      restorable: false,
      ownerUserId: 'user-1',
    });
    expect(result.evidence.reason).toContain('identityVersion');
    expect(result.evidence.raw.connections[0]['identityVersion']).toBe('bad');
    expect(result.evidence.raw.tasks[0]['deletedMeta']).toEqual({ parentId: 'task-parent', stage: 1, order: 0, rank: 100, x: 0, y: 0 });
    expect(result.evidence.raw.tasks[0]['deletedConnections']).toEqual([{ id: 'conn-deleted', source: 'task-1', target: 'task-2' }]);
    expect(result.evidence.raw.tasks[0]['structureToken']).toBe('token-1');
    expect(result.evidence.localState.offlineSnapshot.pendingWrites).toEqual([{ operationId: 'op-1', raw: { keep: true } }]);
  });
});

describe('buildRawEvidenceRead', () => {
  it('deep-clones projects, tasks, connections, cursors, and pending writes', () => {
    const source = project();
    const localState = emptyLocalState({
      offlineSnapshot: { localStorage: null, indexedDb: null, pendingWrites: [{ id: 'pending-1' }] },
      projectCursors: [{ key: 'project:user-1:project-1', userId: 'user-1' }],
    });
    const read = buildRawEvidenceRead([source], 'user-1', localState);

    source.tasks[0].content = 'mutated';
    localState.projectCursors.push({ key: 'injected' });

    expect(read.source.tasks[0]['content']).toBe('raw body');
    expect(read.source.projects[0]['tasks']).not.toBe(source.tasks);
    expect(read.source.syncCursors).toHaveLength(1);
    expect(read.localState.projectCursors).toHaveLength(1);
    expect(read.localState.offlineSnapshot.pendingWrites).toEqual([{ id: 'pending-1' }]);
  });

  it.each([
    ['project', { ownerUserId: 'user-2' }],
    ['project userId', { userId: 'user-2' }],
  ])('rejects a foreign owner marker on a raw %s', (_label, marker) => {
    expect(() => buildRawEvidenceRead([project(marker)], 'user-1', emptyLocalState()))
      .toThrow(/another owner/i);
  });

  it('rejects foreign owner markers nested on tasks and connections', () => {
    const foreignTask = project();
    (foreignTask.tasks[0] as unknown as Record<string, unknown>)['ownerUserId'] = 'user-2';
    expect(() => buildRawEvidenceRead([foreignTask], 'user-1', emptyLocalState()))
      .toThrow(/another owner/i);

    const foreignConnection = project();
    (foreignConnection.connections[0] as unknown as Record<string, unknown>)['userId'] = 'user-2';
    expect(() => buildRawEvidenceRead([foreignConnection], 'user-1', emptyLocalState()))
      .toThrow(/another owner/i);
  });

  it('rejects foreign cursor rows and meta inside buildRawEvidenceRead', () => {
    expect(() => buildRawEvidenceRead([project()], 'user-1', emptyLocalState({
      projectCursors: [{ key: 'project:user-2:project-1', userId: 'user-2' }],
    }))).toThrow(/another owner/i);

    expect(() => buildRawEvidenceRead([project()], 'user-1', emptyLocalState({
      projectCursors: [{ key: 'project:user-1:project-unexpected', userId: 'user-1' }],
    }))).toThrow(/expected owner project/i);

    expect(() => buildRawEvidenceRead([project()], 'user-1', emptyLocalState({
      storeMeta: { lastAuthenticatedUser: { userId: 'user-2' } },
    }))).toThrow(/another owner/i);
  });

  it('rejects every foreign owner field and child rows attached to another project', () => {
    expect(() => buildRawEvidenceRead(
      [project({ ownerUserId: 'user-1', userId: 'user-2' })],
      'user-1',
      emptyLocalState(),
    )).toThrow(/another owner/i);

    const mixedTask = project();
    Object.assign(mixedTask.tasks[0] as unknown as Record<string, unknown>, {
      ownerUserId: 'user-1',
      userId: 'user-2',
    });
    expect(() => buildRawEvidenceRead([mixedTask], 'user-1', emptyLocalState()))
      .toThrow(/another owner/i);

    const mixedConnection = project();
    Object.assign(mixedConnection.connections[0] as unknown as Record<string, unknown>, {
      ownerUserId: 'user-2',
      userId: 'user-1',
    });
    expect(() => buildRawEvidenceRead([mixedConnection], 'user-1', emptyLocalState()))
      .toThrow(/another owner/i);

    const wrongTaskProject = project();
    Object.assign(wrongTaskProject.tasks[0] as unknown as Record<string, unknown>, {
      projectId: 'project-2',
    });
    expect(() => buildRawEvidenceRead([wrongTaskProject], 'user-1', emptyLocalState()))
      .toThrow(/task project does not match its parent project/i);

    const wrongConnectionProject = project();
    Object.assign(wrongConnectionProject.connections[0] as unknown as Record<string, unknown>, {
      projectId: 'project-2',
    });
    expect(() => buildRawEvidenceRead([wrongConnectionProject], 'user-1', emptyLocalState()))
      .toThrow(/connection project does not match its parent project/i);

    const aligned = project();
    Object.assign(aligned.tasks[0] as unknown as Record<string, unknown>, { projectId: 'project-1' });
    Object.assign(aligned.connections[0] as unknown as Record<string, unknown>, { projectId: 'project-1' });
    const read = buildRawEvidenceRead([aligned], 'user-1', emptyLocalState());
    expect(read.source.tasks).toHaveLength(1);
    expect(read.source.connections).toHaveLength(1);
  });

  it('checks cursor owner fields and projectId against the key', () => {
    expect(() => buildRawEvidenceRead([project()], 'user-1', emptyLocalState({
      projectCursors: [{
        key: 'project:user-1:project-1',
        userId: 'user-1',
        projectId: 'project-2',
      }],
    }))).toThrow(/project does not match its key/i);

    expect(() => buildRawEvidenceRead([project()], 'user-1', emptyLocalState({
      projectCursors: [{
        key: 'project:user-1:project-1',
        ownerUserId: 'user-2',
        userId: 'user-1',
        projectId: 'project-1',
      }],
    }))).toThrow(/another owner/i);

    const aligned = buildRawEvidenceRead([project()], 'user-1', emptyLocalState({
      projectCursors: [{
        key: 'project:user-1:project-1',
        ownerUserId: 'user-1',
        userId: 'user-1',
        projectId: 'project-1',
      }],
    }));
    expect(aligned.source.syncCursors).toHaveLength(1);
  });

  it('distinguishes absent legacy meta fields from malformed present metadata', () => {
    expect(buildRawEvidenceRead(
      [project()],
      'user-1',
      emptyLocalState({ storeMeta: { key: 'meta' } }),
    ).source.meta).toEqual({ key: 'meta' });

    expect(() => buildRawEvidenceRead(
      [project()],
      'user-1',
      emptyLocalState({ storeMeta: { lastAuthenticatedUser: null } }),
    )).not.toThrow();

    for (const malformed of ['user-1', 7, [], {}, { userId: '' }, { userId: 7 }]) {
      expect(() => buildRawEvidenceRead(
        [project()],
        'user-1',
        emptyLocalState({ storeMeta: { lastAuthenticatedUser: malformed } }),
      )).toThrow(/lastAuthenticatedUser is malformed/i);
    }

    expect(() => buildRawEvidenceRead(
      [project()],
      'user-1',
      emptyLocalState({ storeMeta: { ownerUserId: 'user-1', userId: 'user-2' } }),
    )).toThrow(/another owner/i);

    expect(() => buildRawEvidenceRead(
      [project()],
      'user-1',
      emptyLocalState({
        storeMeta: { lastAuthenticatedUser: { userId: 'user-1', ownerUserId: 'user-2' } },
      }),
    )).toThrow(/another owner/i);
  });

  it('treats owner-less rows as acceptable only because the caller supplied them', () => {
    const read = buildRawEvidenceRead([project()], 'user-1', emptyLocalState());
    expect(read.source.projects).toHaveLength(1);
    expect(read.source.tasks).toHaveLength(1);
    expect(read.source.connections).toHaveLength(1);
  });
});

describe('buildRawEvidencePackage', () => {
  it('marks every raw package non-restorable', () => {
    const evidence = buildRawEvidencePackage({
      exportedAt: '2026-12-08T00:00:00.000Z',
      ownerUserId: 'user-1',
      reason: 'connection identityVersion must be 1 or 2',
      source: { projects: [], tasks: [], connections: [], syncCursors: [], meta: null },
      localState: emptyLocalState(),
    });
    expect(evidence.restorable).toBe(false);
    expect(evidence.exportKind).toBe('raw-evidence');
  });
});

describe('readStrictOwnerEvidence', () => {
  const storeNames = new Set(['sync_cursors', 'meta']);
  function fakeDb(name: string): IDBDatabase {
    return {
      name,
      objectStoreNames: { contains: (store: string) => storeNames.has(store) },
      close: vi.fn(),
    } as unknown as IDBDatabase;
  }

  it('preserves cleanup records and unverified legacy evidence without assigning an owner', async () => {
    const { readStrictOwnerEvidence } = await import('./data-safety-export-evidence');
    const localState = await readStrictOwnerEvidence({
      ownerUserId: 'user-1',
      projectIds: [],
      pendingWrites: [],
      cleanupEntries: [
        {
          source: 'cleanup-outbox',
          ownerUserId: 'user-1',
          path: 'user-1/project-1/task-1/file.png',
          operationId: 'cleanup-operation-1',
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:01:00.000Z',
          sequence: 6,
          attemptCount: 2,
          lastError: 'retirement pending',
          bucketName: 'evidence-bucket',
        },
        {
          source: 'unverified-legacy',
          queryOwnerUserId: 'user-1',
          ownerUserId: null,
          storageKey: 'legacy-key',
          raw: { path: 'unknown/file.png' },
        },
      ],
      openDb: async () => ({ state: 'missing' }),
      getOne: async () => null,
      getItem: () => null,
    });

    expect(localState.cleanup?.ownerUserId).toBe('user-1');
    expect(localState.cleanup?.entries).toEqual([
      expect.objectContaining({
        source: 'cleanup-outbox',
        ownerUserId: 'user-1',
        path: 'user-1/project-1/task-1/file.png',
        operationId: 'cleanup-operation-1',
        sequence: 6,
        attemptCount: 2,
        lastError: 'retirement pending',
        bucketName: 'evidence-bucket',
      }),
      {
        source: 'unverified-legacy',
        queryOwnerUserId: 'user-1',
        ownerUserId: null,
        storageKey: 'legacy-key',
        raw: { path: 'unknown/file.png' },
      },
    ]);
    expect(localState.cleanup?.metadata).toEqual({
      schemaVersion: 1,
      ownerUserId: 'user-1',
      nextSequence: null,
      recordCount: 1,
      legacyEvidenceCount: 1,
      readWindow: {
        startedAt: expect.any(String),
        finishedAt: expect.any(String),
      },
    });
    expect(localState.cleanup?.entries[1]).not.toHaveProperty('path');
    expect(localState.cleanup?.entries[1]?.ownerUserId).toBeNull();
  });

  it('reports missing snapshots and cursor rows as explicit absence', async () => {
    const { readStrictOwnerEvidence } = await import('./data-safety-export-evidence');
    const localState = await readStrictOwnerEvidence({
      ownerUserId: 'user-1',
      projectIds: ['project-1', 'project-2'],
      pendingWrites: [],
      openDb: async name => ({ state: 'opened', db: fakeDb(name) }),
      getOne: async (_db, store, key) => {
        if (store === 'sync_cursors' && key === 'project:user-1:project-2') {
          return { key, userId: 'user-1', projectId: 'project-2' };
        }
        return null;
      },
      getItem: () => null,
    });

    expect(localState.offlineSnapshot.localStorage).toBeNull();
    expect(localState.offlineSnapshot.indexedDb).toBeNull();
    expect(localState.coverage.cursors).toEqual({
      expectedProjectIds: ['project-1', 'project-2'],
      foundProjectIds: ['project-2'],
      missingProjectIds: ['project-1'],
    });
    expect(localState.coverage.cursorStoreRead).toBe(true);
    expect(localState.consistency).toBe('UNVERIFIED');
    expect(localState.readWindow.startedAt).toBeTruthy();
    expect(localState.readWindow.finishedAt).toBeTruthy();
    expect(Date.parse(localState.readWindow.finishedAt)).toBeGreaterThanOrEqual(Date.parse(localState.readWindow.startedAt));
    expect(localState.readWindow.cursorSource).toBe('indexedDB');
  });

  it('keeps concurrent snapshot/cursor changes exportable and explicitly unverified', async () => {
    const { readStrictOwnerEvidence } = await import('./data-safety-export-evidence');
    let cursorRead = 0;
    const localState = await readStrictOwnerEvidence({
      ownerUserId: 'user-1',
      projectIds: ['project-1'],
      pendingWrites: [],
      openDb: async name => ({ state: 'opened', db: fakeDb(name) }),
      getOne: async (_db, store, key) => {
        if (store === 'snapshots') return { data: JSON.stringify({ ownerUserId: 'user-1', projects: [] }) };
        if (store === 'sync_cursors') {
          cursorRead += 1;
          return { key, userId: 'user-1', projectId: 'project-1', updatedAt: cursorRead === 1 ? 'T1' : 'T2' };
        }
        return null;
      },
      getItem: () => null,
    });
    expect(cursorRead).toBe(1);
    expect(localState.projectCursors).toHaveLength(1);
    expect(localState.consistency).toBe('UNVERIFIED');
    expect(localState.readWindow.startedAt <= localState.readWindow.finishedAt).toBe(true);
    expect(localState.readWindow.note).toMatch(/separate databases|atomic/i);
  });
  it('rejects a foreign owner embedded in the localStorage snapshot', async () => {
    const { readStrictOwnerEvidence } = await import('./data-safety-export-evidence');
    await expect(readStrictOwnerEvidence({
      ownerUserId: 'user-1',
      projectIds: [],
      pendingWrites: [],
      openDb: async () => ({ state: 'missing' }),
      getOne: async () => null,
      getItem: () => JSON.stringify({ ownerUserId: 'user-2', projects: [] }),
    })).rejects.toThrow(/another owner/i);
  });

  it('rejects foreign snapshot, cursor, and meta rows', async () => {
    const { readStrictOwnerEvidence } = await import('./data-safety-export-evidence');
    const base = {
      ownerUserId: 'user-1',
      projectIds: ['project-1'],
      pendingWrites: [],
      openDb: async (name: string): Promise<StrictOpenedDb> => ({ state: 'opened', db: fakeDb(name) }),
      getItem: () => null,
    };

    await expect(readStrictOwnerEvidence({
      ...base,
      getOne: async (_db, store) => store === 'snapshots'
        ? { data: JSON.stringify({ ownerUserId: 'user-2' }) }
        : null,
    })).rejects.toThrow(/another owner/i);

    await expect(readStrictOwnerEvidence({
      ...base,
      getOne: async (_db, store, key) => store === 'sync_cursors'
        ? { key: String(key), userId: 'user-2', projectId: 'project-1' }
        : null,
    })).rejects.toThrow(/another owner/i);

    await expect(readStrictOwnerEvidence({
      ...base,
      getOne: async (_db, store) => store === 'meta'
        ? { lastAuthenticatedUser: { userId: 'user-2' } }
        : null,
    })).rejects.toThrow(/another owner/i);
  });

  it('rejects cursor project mismatch and malformed meta while preserving legacy meta omission', async () => {
    const { readStrictOwnerEvidence } = await import('./data-safety-export-evidence');
    const base = {
      ownerUserId: 'user-1',
      projectIds: ['project-1'],
      pendingWrites: [],
      openDb: async (name: string): Promise<StrictOpenedDb> => ({ state: 'opened', db: fakeDb(name) }),
      getOne: async () => null,
      getItem: () => null,
    };

    await expect(readStrictOwnerEvidence({
      ...base,
      getOne: async (_db, store, key) => store === 'sync_cursors'
        ? { key: String(key), userId: 'user-1', projectId: 'project-2' }
        : null,
    })).rejects.toThrow(/project does not match its key/i);

    await expect(readStrictOwnerEvidence({
      ...base,
      getOne: async (_db, store) => store === 'meta' ? { key: 'meta' } : null,
    })).resolves.toMatchObject({ storeMeta: { key: 'meta' } });

    await expect(readStrictOwnerEvidence({
      ...base,
      getOne: async (_db, store) => store === 'meta'
        ? { key: 'meta', lastAuthenticatedUser: 'user-1' }
        : null,
    })).rejects.toThrow(/lastAuthenticatedUser is malformed/i);

    await expect(readStrictOwnerEvidence({
      ...base,
      getOne: async (_db, store) => store === 'meta'
        ? { key: 'meta', lastAuthenticatedUser: { userId: '' } }
        : null,
    })).rejects.toThrow(/lastAuthenticatedUser is malformed/i);

    await expect(readStrictOwnerEvidence({
      ...base,
      getItem: () => JSON.stringify({ ownerUserId: 'user-1', userId: 'user-2' }),
    })).rejects.toThrow(/another owner/i);
  });

  it('distinguishes a missing database from blocked, open, and abort failures', async () => {
    const { readStrictOwnerEvidence, EvidenceDbBlockedError, EvidenceReadAbortError } =
      await import('./data-safety-export-evidence');
    const deps = {
      ownerUserId: 'user-1',
      projectIds: [],
      pendingWrites: [],
      getItem: () => null,
      getOne: async () => null,
    };

    const missing = await readStrictOwnerEvidence({
      ...deps, openDb: async () => ({ state: 'missing' }),
    });
    expect(missing.offlineSnapshot.indexedDb).toBeNull();
    expect(missing.coverage.indexedDbSnapshot).toBe(false);

    await expect(readStrictOwnerEvidence({
      ...deps, openDb: async () => { throw new EvidenceDbBlockedError(); },
    })).rejects.toBeInstanceOf(EvidenceDbBlockedError);

    await expect(readStrictOwnerEvidence({
      ...deps,
      openDb: async (name: string) => ({ state: 'opened', db: fakeDb(name) }),
      getOne: async () => { throw new EvidenceReadAbortError(); },
    })).rejects.toBeInstanceOf(EvidenceReadAbortError);
  });
});
