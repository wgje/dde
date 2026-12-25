import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory, IDBObjectStore as FakeObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectOfflineSnapshotService } from './project-offline-snapshot.service';
import { AuthService } from '../../../../services/auth.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { StartupPlaceholderStateService } from '../../../../services/startup-placeholder-state.service';
import { SnapshotDurableAuthority, verifySnapshotLocalMutationProof } from '../../../../services/offline-snapshot-durable-authority';
import type { Project } from '../../../../models';
let owner: string; let generation: number; let hintOnly: boolean; let factory: IDBFactory;
const marker = { schemaVersion: 1 as const, intentIdentity: `sha256:${'b'.repeat(64)}`, payloadBinding: `sha256:${'a'.repeat(64)}` };
const inspectors: SnapshotDurableAuthority[] = [];
beforeEach(() => { factory = new IDBFactory(); vi.stubGlobal('indexedDB', factory); owner = crypto.randomUUID(); generation = 1; hintOnly = false; localStorage.clear(); });
afterEach(() => { for (const item of inspectors.splice(0)) item.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });
function makeService() {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [ProjectOfflineSnapshotService,
    { provide: AuthService, useValue: { currentUserId: () => owner, captureAuthIdentityFence: () => `${generation}:${owner}` } },
    { provide: StartupPlaceholderStateService, useValue: { isHintOnlyActive: () => hintOnly } },
    { provide: LoggerService, useValue: { category: () => log } },
    { provide: SentryLazyLoaderService, useValue: { captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() } },
  ] });
  return runInInjectionContext(injector, () => injector.get(ProjectOfflineSnapshotService));
}
function project(): Project { return { id: crypto.randomUUID(), name: 'recoverable edit', description: '', createdDate: '2026-12-07', tasks: [], connections: [] }; }
function inspect() { const value = new SnapshotDurableAuthority({ indexedDB: factory }); inspectors.push(value); return value; }

it('retains an ordinary checkpoint captured in a retired session without promoting it', async () => {
  const service = makeService();
  const current = project();
  await service.saveOfflineSnapshotAndWait([current], owner);
  const retired = { ...current, name: 'checkpoint captured before account switch' };
  const mirrorKey = localStorage.key(0)!;
  const originalMirror = localStorage.getItem(mirrorKey);
  const commit = SnapshotDurableAuthority.prototype.commit;
  vi.spyOn(SnapshotDurableAuthority.prototype, 'commit').mockImplementationOnce(function (
    this: SnapshotDurableAuthority, ...args: Parameters<SnapshotDurableAuthority['commit']>
  ) {
    generation += 2;
    return commit.call(this, ...args);
  });

  await expect(service.saveOfflineSnapshotAndWait([retired], owner))
    .rejects.toMatchObject({ reason: 'owner-retired' });
  const evidence = await inspect().exportOwner(owner);
  expect(evidence.receipts).toHaveLength(1);
  expect(evidence.candidates).toHaveLength(2);
  expect(evidence.candidates.some(candidate => JSON.parse(candidate.payload).projects[0].name === retired.name)).toBe(true);
  expect(JSON.parse(evidence.snapshot!.payload).projects[0].name).toBe(current.name);
  expect(localStorage.getItem(mirrorKey)).toBe(originalMirror);
});

it('does not publish a retired checkpoint as a localStorage fallback', async () => {
  vi.stubGlobal('indexedDB', undefined);
  const service = makeService();
  const pending = service.saveOfflineSnapshotAndWait([project()], owner);
  generation += 2;
  await expect(pending).rejects.toMatchObject({ reason: 'owner-retired' });
  expect(localStorage.length).toBe(0);
});

describe('actual snapshot service local mutation admission -> durable proof', () => {
  it('cannot activate a rebased prepared snapshot after its projection baseline changes', async () => {
    const service = makeService();
    const concurrent = makeService();
    const row = project();
    await service.saveOfflineSnapshotAndWait([row], owner);
    const authority = inspect();
    const original = (await authority.readCommittedCurrent(owner))!;
    await concurrent.saveOfflineSnapshotAndWait([{ ...row, name: 'newer committed edit' }], owner);
    const prepared = await service.reserveLocalMutationSnapshot(
      [{ ...row, name: 'candidate based on the earlier projection' }],
      owner, marker, crypto.randomUUID(), original,
    );
    const evidence = await authority.exportOwner(owner);

    await expect(service.commitLocalMutationSnapshot(prepared)).rejects.toMatchObject({ code: 'restore-stale' });
    expect(await authority.exportOwner(owner)).toEqual(evidence);
    await expect(service.recoverLocalMutationSnapshotProof(prepared.binding)).rejects.toMatchObject({ code: 'restore-stale' });
  });

  it('reserves immutable bytes without publishing a current snapshot or mirror', async () => {
    const service = makeService(); const prepared = await service.reserveLocalMutationSnapshot([project()], owner, marker, crypto.randomUUID());
    expect(prepared.binding).toMatchObject({ ownerUserId: owner, intentIdentity: marker.intentIdentity, payloadBinding: marker.payloadBinding });
    expect(Object.isFrozen(prepared)).toBe(true); expect(Object.isFrozen(prepared.binding)).toBe(true);
    const evidence = await inspect().exportOwner(owner); expect(evidence.current).toBeNull(); expect(evidence.candidates).toHaveLength(1);
    expect(localStorage.length).toBe(0);
  });
  it('commits through real authority and gives a queue-verifiable historical receipt', async () => {
    const service = makeService(); const row = project(); const prepared = await service.reserveLocalMutationSnapshot([row], owner, marker, crypto.randomUUID());
    const result = await service.commitLocalMutationSnapshot(prepared);
    expect(verifySnapshotLocalMutationProof(result.binding, result.token)).toEqual({ status: 'verified' });
    const startup = await service.loadStartupOfflineSnapshot({ ownerUserId: owner }); expect(startup.projects.map(item => item.id)).toEqual([row.id]);
    const evidence = await inspect().exportOwner(owner); expect(JSON.parse(evidence.snapshot!.payload).localMutationIntent).toEqual(marker);
    expect(evidence.receipts).toHaveLength(1);
    await service.commitLocalMutationSnapshot(prepared); expect((await inspect().exportOwner(owner)).receipts).toHaveLength(1);
  });
  it('requires an opaque original handle; field copies cannot authorize a write', async () => {
    const service = makeService(); const prepared = await service.reserveLocalMutationSnapshot([project()], owner, marker, crypto.randomUUID());
    await expect(service.commitLocalMutationSnapshot({ ...prepared })).rejects.toMatchObject({ code: 'invalid-request' });
    expect((await inspect().exportOwner(owner)).current).toBeNull();
  });
  it('recovers a prepared queue proof after reload only from the matching current durable marker', async () => {
    const service = makeService(); const prepared = await service.reserveLocalMutationSnapshot([project()], owner, marker, crypto.randomUUID());
    await service.commitLocalMutationSnapshot(prepared); const reloaded = makeService();
    const result = await reloaded.recoverLocalMutationSnapshotProof(prepared.binding);
    expect(verifySnapshotLocalMutationProof(result.binding, result.token)).toEqual({ status: 'verified' });
    await expect(reloaded.recoverLocalMutationSnapshotProof({ ...prepared.binding, intentIdentity: 'wrong' })).rejects.toBeDefined();
  });
  it('does not recover reserved-only or superseded candidates', async () => {
    const service = makeService(); const prepared = await service.reserveLocalMutationSnapshot([project()], owner, marker, crypto.randomUUID());
    await expect(makeService().recoverLocalMutationSnapshotProof(prepared.binding)).rejects.toMatchObject({ code: 'restore-stale' });
    await service.commitLocalMutationSnapshot(prepared); await service.saveOfflineSnapshotAndWait([project()], owner);
    await expect(makeService().recoverLocalMutationSnapshotProof(prepared.binding)).rejects.toMatchObject({ code: 'restore-stale' });
  });
  it('fences an A-B-A owner incarnation before committing, retaining reserved bytes', async () => {
    const service = makeService(); const prepared = await service.reserveLocalMutationSnapshot([project()], owner, marker, crypto.randomUUID());
    generation += 2; await expect(service.commitLocalMutationSnapshot(prepared)).rejects.toMatchObject({ code: 'restore-stale' });
    const evidence = await inspect().exportOwner(owner); expect(evidence.current).toBeNull(); expect(evidence.candidates).toHaveLength(1);
  });
  it('aborts the entire IDB commit when the auth incarnation changes after snapshot writes begin', async () => {
    const service = makeService(); const prepared = await service.reserveLocalMutationSnapshot([project()], owner, marker, crypto.randomUUID());
    const originalPut = FakeObjectStore.prototype.put;
    let retired = false;
    vi.spyOn(FakeObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (!retired && value && typeof value === 'object' && 'id' in value && value.id === `offline-snapshot:${owner}`) {
        retired = true; generation += 2;
      }
      return originalPut.call(this, value, key);
    });
    await expect(service.commitLocalMutationSnapshot(prepared)).rejects.toMatchObject({ code: 'restore-stale' });
    const evidence = await inspect().exportOwner(owner);
    expect(retired).toBe(true); expect(evidence.current).toBeNull(); expect(evidence.receipts).toEqual([]);
    expect(evidence.journal).toEqual([]); expect(evidence.candidates).toHaveLength(1); expect(localStorage.length).toBe(0);
  });
  it('refuses foreign-owner or hint-only mutation admission without reserving bytes', async () => {
    const service = makeService(); const original = owner;
    await expect(service.reserveLocalMutationSnapshot([project()], crypto.randomUUID(), marker, crypto.randomUUID())).rejects.toMatchObject({ code: 'foreign-owner' });
    hintOnly = true; await expect(service.reserveLocalMutationSnapshot([project()], original, marker, crypto.randomUUID())).rejects.toBeDefined();
    expect((await inspect().exportOwner(original)).candidates).toEqual([]);
  });
  it('rejects malformed source projects before normalization can discard evidence', async () => {
    const service = makeService(); const row = project();
    await expect(service.reserveLocalMutationSnapshot([row, row], owner, marker, crypto.randomUUID())).rejects.toMatchObject({ code: 'invalid-request' });
    expect((await inspect().exportOwner(owner)).candidates).toEqual([]);
  });
  it('captures the marker and project bytes before awaiting durable reservation', async () => {
    const service = makeService(); const row = project(); const originalId = row.id; const mutable = { ...marker };
    const pending = service.reserveLocalMutationSnapshot([row], owner, mutable, crypto.randomUUID()); row.name = 'later edit'; mutable.intentIdentity = 'changed';
    const prepared = await pending; const result = await service.commitLocalMutationSnapshot(prepared);
    expect(result.binding.intentIdentity).toBe(marker.intentIdentity);
    const current = await inspect().readCommittedCurrent(owner); expect(JSON.parse(current!.payload).projects[0]).toMatchObject({ id: originalId, name: 'recoverable edit' });
  });
});
