import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ProjectOfflineSnapshotService } from './project-offline-snapshot.service';
import { DeltaSyncCoordinatorService } from '../../../../services/delta-sync-coordinator.service';
import { ProjectSyncCursorService } from './project-sync-cursor.service';
import { ProjectDataService } from './project-data.service';
import { ProjectStateService } from '../../../../services/project-state.service';
import { ConflictDetectionService } from '../../../../services/conflict-detection.service';
import { ChangeTrackerService } from '../../../../services/change-tracker.service';
import { ActionQueueService } from '../../../../services/action-queue.service';
import { RetryQueueService } from './retry-queue.service';
import { TombstoneService } from './tombstone.service';
import { SessionRuntimeResetRegistry } from '../../../../services/session-runtime-reset.service';
import { AuthService } from '../../../../services/auth.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { StartupPlaceholderStateService } from '../../../../services/startup-placeholder-state.service';
import { FEATURE_FLAGS } from '../../../../config/feature-flags.config';
import type { Project, Task } from '../../../../models';
import { getOfflineSnapshotStorageKey, getOfflineSnapshotRecordId } from './project-data.service.spec-context';

const flags = FEATURE_FLAGS as unknown as { INCREMENTAL_SYNC_ENABLED: boolean };
const originalFlag = flags.INCREMENTAL_SYNC_ENABLED;
let injector: Injector;
beforeEach(() => { vi.stubGlobal('indexedDB', new IDBFactory()); flags.INCREMENTAL_SYNC_ENABLED = true; });
afterEach(() => {
  if (injector && 'destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); flags.INCREMENTAL_SYNC_ENABLED = originalFlag;
});

function fixture() {
  const owner = 'snapshot-owner'; let hintOnly = true;
  const task: Task = { id: crypto.randomUUID(), title: 'original', content: 'keep original bytes', stage: null,
    parentId: null, order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1', createdDate: '2026-12-06T00:00:00Z' };
  const project: Project = { id: crypto.randomUUID(), name: 'Original', description: '', tasks: [task], connections: [], createdDate: '2026-12-06T00:00:00Z' };
  let projects = [project];
  const remote = { ...task, title: 'remote', content: 'remote bytes', updatedAt: '2026-12-06T00:05:00Z' };
  const cursor = { updatedAt: remote.updatedAt, entityType: 'task' as const, id: remote.id };
  const sync = { checkForDrift: vi.fn(async () => ({ tasks: [remote], connections: [], nextCursor: cursor })), commitProjectSyncCursor: vi.fn(async () => undefined) };
  const sentry = { captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() };
  const data = { saveOfflineSnapshotAndWait: (rows: Project[]) => injector.get(ProjectOfflineSnapshotService).saveOfflineSnapshotAndWait(rows, owner) };
  injector = Injector.create({ providers: [ProjectOfflineSnapshotService, DeltaSyncCoordinatorService, SessionRuntimeResetRegistry,
    { provide: AuthService, useValue: { currentUserId: () => owner, captureAuthIdentityFence: () => '1:snapshot-owner' } },
    { provide: StartupPlaceholderStateService, useValue: { isHintOnlyActive: () => hintOnly } },
    { provide: LoggerService, useValue: { category: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } },
    { provide: SentryLazyLoaderService, useValue: sentry },
    { provide: ProjectSyncCursorService, useValue: sync }, { provide: ProjectDataService, useValue: data },
    { provide: ProjectStateService, useValue: { getProjectWithCurrentData: () => projects[0], getProjectsWithCurrentData: () => projects,
      updateProjects: (update: (current: Project[]) => Project[]) => { projects = update(projects); } } },
    { provide: ConflictDetectionService, useValue: { mergeConnections: (_local: unknown, remoteRows: unknown) => remoteRows } },
    { provide: ChangeTrackerService, useValue: { getPendingChange: () => undefined, getLockedFields: () => [] } },
    { provide: ActionQueueService, useValue: { getProjectPendingWriteState: () => 'clear', getPendingActionsForProject: () => [], hasDurablePendingTaskMutation: () => false } },
    { provide: RetryQueueService, useValue: { getOwnerItemsSnapshot: () => ({ status: 'ready', items: [] }) } },
    { provide: TombstoneService, useValue: { getLocalTombstones: () => new Set(), shouldRejectTaskUpsert: () => false } },
  ] });
  return { owner, project, sync, sentry, snapshot: runInInjectionContext(injector, () => injector.get(ProjectOfflineSnapshotService)),
    delta: runInInjectionContext(injector, () => injector.get(DeltaSyncCoordinatorService)), ready() { hintOnly = false; } };
}

async function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('nanoflow-offline-snapshots', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('snapshots', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
}
async function readPayload(owner: string): Promise<string | null> {
  const db = await openDb();
  try { return await new Promise((resolve, reject) => {
    const tx = db.transaction('snapshots', 'readonly'); const get = tx.objectStore('snapshots').get(getOfflineSnapshotRecordId(owner));
    tx.oncomplete = () => resolve(get.result?.data ?? null); tx.onabort = tx.onerror = () => reject(tx.error);
  }); } finally { db.close(); }
}
async function seed(owner: string, payload: string): Promise<void> {
  localStorage.setItem(getOfflineSnapshotStorageKey(owner), payload);
  const db = await openDb();
  try { await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('snapshots', 'readwrite');
    tx.objectStore('snapshots').put({ id: getOfflineSnapshotRecordId(owner), data: payload, ownerUserId: owner });
    tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error);
  }); } finally { db.close(); }
}

describe('offline snapshot durable acknowledgement boundary', () => {
  it('waited hint-only saves reject rather than acknowledge a skipped write, retaining both original byte copies', async () => {
    const ctx = fixture(); const raw = JSON.stringify({ ownerUserId: ctx.owner, projects: [ctx.project], savedAt: '2026-12-06T00:00:00Z' });
    await seed(ctx.owner, raw);
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    await expect(ctx.snapshot.saveOfflineSnapshotAndWait([{ ...ctx.project, name: 'not authorized hint data' }], ctx.owner)).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
    expect(localStorage.getItem(getOfflineSnapshotStorageKey(ctx.owner))).toBe(raw);
    expect(await readPayload(ctx.owner)).toBe(raw);
  });

  it('the real delta-to-snapshot chain does not advance its cursor on a skipped hint-only write and can retry once ready', async () => {
    const ctx = fixture(); const raw = JSON.stringify({ ownerUserId: ctx.owner, projects: [ctx.project], savedAt: '2026-12-06T00:00:00Z' });
    await seed(ctx.owner, raw);
    await expect(ctx.delta.performDeltaSync(ctx.project.id)).resolves.toEqual({ taskChanges: 0, connectionChanges: 0 });
    expect(ctx.sync.commitProjectSyncCursor).not.toHaveBeenCalled();
    expect(ctx.sentry.captureException).not.toHaveBeenCalled();
    expect(await readPayload(ctx.owner)).toBe(raw);
    ctx.ready();
    await expect(ctx.delta.performDeltaSync(ctx.project.id)).resolves.toEqual({ taskChanges: 1, connectionChanges: 0 });
    expect(ctx.sync.commitProjectSyncCursor).toHaveBeenCalledOnce();
    const persisted = JSON.parse((await readPayload(ctx.owner))!);
    expect(persisted.ownerUserId).toBe(ctx.owner);
    expect(persisted.projects[0].tasks[0].content).toBe('remote bytes');
  });

  it('fire-and-forget hint-only save stays nonthrowing and never overwrites original bytes', async () => {
    const ctx = fixture(); await seed(ctx.owner, 'original inspectable bytes');
    expect(() => ctx.snapshot.saveOfflineSnapshot([ctx.project], ctx.owner)).not.toThrow();
    await Promise.resolve();
    expect(await readPayload(ctx.owner)).toBe('original inspectable bytes');
  });
  it('a deferred storage-lease failure cannot replay an older snapshot over a newer acknowledged save', async () => {
    const ctx = fixture(); ctx.ready();
    const originalSet = localStorage.setItem.bind(localStorage);
    let rejected = false;
    const failOnce = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (!rejected && key.startsWith('nanoflow.local-backup-ui-writer-active.')) {
        rejected = true;
        throw new DOMException('transient synthetic writer storage failure', 'SecurityError');
      }
      originalSet(key, value);
    });
    try {
      ctx.snapshot.saveOfflineSnapshot([{ ...ctx.project, name: 'old deferred' }], ctx.owner);
      await vi.waitFor(() => expect(rejected).toBe(true));
      await Promise.resolve(); await Promise.resolve();
      await ctx.snapshot.saveOfflineSnapshotAndWait([{ ...ctx.project, name: 'new acknowledged' }], ctx.owner);
      expect(JSON.parse((await readPayload(ctx.owner))!).projects[0].name).toBe('new acknowledged');
      await new Promise(resolve => setTimeout(resolve, 180));
      expect(JSON.parse((await readPayload(ctx.owner))!).projects[0].name).toBe('new acknowledged');
      expect(JSON.parse(localStorage.getItem(getOfflineSnapshotStorageKey(ctx.owner))!).projects[0].name).toBe('new acknowledged');
    } finally { failOnce.mockRestore(); }
  });

  it('overlapping full saves serialize IDB completion so the newer acknowledged image remains latest', async () => {
    const ctx = fixture(); ctx.ready();
    let release!: () => void; let entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const internals = ctx.snapshot as unknown as { saveSnapshotToIDB(payload: string, owner: string, ...admission: unknown[]): Promise<void> };
    const save = internals.saveSnapshotToIDB.bind(ctx.snapshot);
    const heldSave = vi.spyOn(internals, 'saveSnapshotToIDB').mockImplementation(async (payload, owner, ...admission) => {
      if (JSON.parse(payload).projects[0].name === 'first held') { entered(); await held; }
      await save(payload, owner, ...admission);
    });
    const first = ctx.snapshot.saveOfflineSnapshotAndWait([{ ...ctx.project, name: 'first held' }], ctx.owner);
    let second: Promise<void> | null = null;
    try {
      await started;
      second = ctx.snapshot.saveOfflineSnapshotAndWait([{ ...ctx.project, name: 'second current' }], ctx.owner);
      await Promise.resolve(); await Promise.resolve();
      expect(heldSave).toHaveBeenCalledOnce();
      release(); await first; await second;
      expect(JSON.parse((await readPayload(ctx.owner))!).projects[0].name).toBe('second current');
      expect(JSON.parse(localStorage.getItem(getOfflineSnapshotStorageKey(ctx.owner))!).projects[0].name).toBe('second current');
    } finally { release(); await first.catch(() => undefined); await second?.catch(() => undefined); heldSave.mockRestore(); }
  });

  it('a newer failed fire-and-forget attempt does not retire the only retained deferred snapshot', async () => {
    const ctx = fixture(); ctx.ready();
    const originalSet = localStorage.setItem.bind(localStorage);
    let rejected = false;
    const failWriterOnce = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (!rejected && key.startsWith('nanoflow.local-backup-ui-writer-active.')) {
        rejected = true; throw new DOMException('synthetic writer outage', 'SecurityError');
      }
      originalSet(key, value);
    });
    ctx.snapshot.saveOfflineSnapshot([{ ...ctx.project, name: 'retained original' }], ctx.owner);
    await vi.waitFor(() => expect(rejected).toBe(true));
    await Promise.resolve(); await Promise.resolve(); failWriterOnce.mockRestore();
    const failLocal = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === getOfflineSnapshotStorageKey(ctx.owner)) throw new Error('snapshot storage failed');
      originalSet(key, value);
    });
    const internals = ctx.snapshot as unknown as { saveSnapshotToIDB(payload: string, owner: string, ...admission: unknown[]): Promise<void> };
    const failIdb = vi.spyOn(internals, 'saveSnapshotToIDB').mockRejectedValue(new Error('IDB failed'));
    try {
      ctx.snapshot.saveOfflineSnapshot([{ ...ctx.project, name: 'new attempt with no durable copy' }], ctx.owner);
      await vi.waitFor(() => expect(failIdb.mock.calls.some(([payload]) =>
        JSON.parse(payload).projects[0].name === 'new attempt with no durable copy')).toBe(true));
      await Promise.resolve(); await Promise.resolve();
    } finally { failIdb.mockRestore(); failLocal.mockRestore(); }
    // A retry can fail during the injected outage and legitimately enter bounded backoff.
    // Keep the exact recovery assertion without a racing 180ms retry-cadence assumption.
    await vi.waitFor(async () => {
      const recovered = await readPayload(ctx.owner);
      expect(recovered).not.toBeNull();
      expect(JSON.parse(recovered!).projects[0].name).toBe('retained original');
    }, { timeout: 1200, interval: 20 });
  });

});
