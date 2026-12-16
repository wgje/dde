import { MAX_CONFLICT_RECORD_BYTES } from './conflict-storage-capacity.helpers';
import { Injector } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../models';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import {
  ConflictStorageService, createProjectConflictRecordFingerprint,
  toStoredConflictRecord, type ConflictRecord, type OperationConflictRecord,
} from './conflict-storage.service';
import { createLegacySettledConflictMirrorFingerprint } from './conflict-storage-source-merge.helpers';

const owner = 'late-evidence-test-owner';
const projectId = 'late-evidence-test-project';
const timestamp = '2026-12-03T00:00:00.000Z';
function project(name: string): Project {
  return { id: projectId, name, description: '', createdDate: timestamp,
    updatedAt: timestamp, version: 1, tasks: [], connections: [] };
}
function conflict(name = 'Original decision'): ConflictRecord {
  return { projectId, ownerUserId: owner, localProject: project(name),
    localVersion: 1, conflictedAt: timestamp, reason: 'version_mismatch' };
}
function operation(operationId: string, content: string): OperationConflictRecord {
  return { actionId: 'same-action', operationId, actionType: 'task:update',
    entityType: 'task', entityId: 'task-a', projectId,
    localEntity: { id: 'task-a', content } as never,
    message: 'Remote newer', reason: 'remote-newer', conflictedAt: timestamp };
}

describe('durable handoff with late evidence (real IndexedDB)', () => {
  let service: ConflictStorageService;
  let injector: Injector;
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    injector = Injector.create({ providers: [ConflictStorageService,
      { provide: AuthService, useValue: {
        currentUserId: () => owner,
        captureAuthIdentityFence: () => 'late-evidence-fence',
      } },
      { provide: LoggerService, useValue: { category: () => logger } },
    ] });
    service = injector.get(ConflictStorageService);
  });
  afterEach(async () => {
    await service.closeStorageConnections();
    (injector as Injector & { destroy(): void }).destroy();
    vi.unstubAllGlobals();
  });
  async function beginDecision() {
    const original = conflict();
    expect(await service.saveConflict(original)).toBe(true);
    const identity = { ownerUserId: owner, projectId, actionId: 'decision-action',
      operationId: 'decision-operation', payloadDigest: 'decision-payload',
      conflictFingerprint: createProjectConflictRecordFingerprint(original) };
    expect(await service.persistProjectConflictLocalHandoffRequirement({ ...identity,
      conflictRecord: original })).toEqual({ status: 'committed' });
    return { original, identity };
  }
  async function readRawStoredConflict(): Promise<ConflictRecord | null> {
    const db = await (service as unknown as { getDb(): Promise<IDBDatabase> }).getDb();
    return new Promise<ConflictRecord | null>((resolve, reject) => {
      const transaction = db.transaction('conflicts', 'readonly');
      const request = transaction.objectStore('conflicts').get(`${owner}::${projectId}`);
      request.onsuccess = () => resolve((request.result as ConflictRecord | null) ?? null);
      request.onerror = () => reject(request.error);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }
  async function writeRawStoredConflict(record: ConflictRecord): Promise<void> {
    const db = await (service as unknown as { getDb(): Promise<IDBDatabase> }).getDb();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('conflicts', 'readwrite');
      transaction.objectStore('conflicts').put(toStoredConflictRecord(record, owner));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }
  it('can recover the original durable decision after a later saveConflict', async () => {
    const { original, identity } = await beginDecision();
    expect(await service.saveConflict({ ...conflict('Later local edit'),
      localVersion: 2, conflictedAt: '2026-12-03T00:05:00.000Z',
      operationConflicts: [operation('late-operation', 'Late edit')] })).toBe(true);
    expect(await service.persistProjectConflictLocalHandoffRequirement({ ...identity,
      conflictRecord: original })).toEqual({ status: 'committed' });
    const stored = await service.getConflict(projectId);
    expect(stored?.localProject.name).toBe('Original decision');
    expect(JSON.stringify(stored)).toContain('Late edit');
    // New local snapshots are evidence too, even if no entity-level error exists.
    expect(JSON.stringify(stored)).toContain('Later local edit');
  });
  it('supersedes a stale decision without losing evidence and allows a new operation identity', async () => {
    const { original, identity } = await beginDecision();
    const reservation = { ...identity, reservationId: 'stale-reservation', reservedAt: timestamp };
    expect(await service.reserveProjectConflictLocalHandoff(reservation))
      .toEqual({ status: 'committed', reservationId: 'stale-reservation' });
    const previousFingerprint = createProjectConflictRecordFingerprint(
      (await service.getConflict(projectId))!,
    );

    expect(await service.supersedeStaleProjectConflictLocalHandoff({
      ...reservation,
      decisionGeneration: 'decision-generation-2',
      supersededAt: '2026-12-03T00:01:00.000Z',
      reason: 'stale_project_payload',
    })).toEqual({ status: 'committed' });

    const released = await service.getConflict(projectId);
    expect(released?.localHandoff).toBeUndefined();
    expect(released?.decisionGeneration).toBe('decision-generation-2');
    expect(released?.localProject.name).toBe(original.localProject.name);
    expect(released?.retiredLocalHandoffs).toContainEqual(expect.objectContaining({
      actionId: identity.actionId,
      operationId: identity.operationId,
      reservationId: reservation.reservationId,
    }));
    const nextFingerprint = createProjectConflictRecordFingerprint(released!);
    expect(nextFingerprint).not.toBe(previousFingerprint);

    const nextIdentity = {
      ...identity,
      operationId: 'new-decision-operation',
      payloadDigest: 'new-decision-payload',
      conflictFingerprint: nextFingerprint,
    };
    expect(await service.persistProjectConflictLocalHandoffRequirement({
      ...nextIdentity,
      conflictRecord: released!,
    })).toEqual({ status: 'committed' });
    expect((await service.getConflict(projectId))?.localHandoff?.operationId)
      .toBe('new-decision-operation');
  });
  it('does not erase late evidence when the older decision completes', async () => {
    const { identity } = await beginDecision();
    const reservation = { ...identity, reservationId: 'reservation', reservedAt: timestamp };
    expect(await service.reserveProjectConflictLocalHandoff(reservation))
      .toEqual({ status: 'committed', reservationId: 'reservation' });
    expect(await service.saveConflict({ ...conflict('Later local edit'),
      operationConflicts: [operation('late-operation', 'Late edit')] })).toBe(true);
    for (const [expectedState, nextState] of [
      ['reserved', 'effects-applied'], ['effects-applied', 'complete'],
    ] as const) {
      expect(await service.advanceProjectConflictLocalHandoff({ ...reservation,
        expectedState, nextState, transitionedAt: timestamp })).toEqual({ status: 'committed' });
    }
    expect(await service.deleteCompletedProjectConflictLocalHandoff(reservation))
      .toEqual({ status: 'committed' });
    const remaining = await service.getConflict(projectId);
    expect(remaining).not.toBeNull();
    expect(JSON.stringify(remaining)).toContain('late-operation');
    expect(remaining?.localHandoff).toBeUndefined();
  });
  it('preserves distinct attempts and payloads sharing one action ID', async () => {
    await beginDecision();
    for (const [operationId, content] of [['attempt-1', 'First payload'], ['attempt-2', 'Second payload']]) {
      expect(await service.saveConflict({ ...conflict(),
        operationConflicts: [operation(operationId, content)] })).toBe(true);
    }
    const serialized = JSON.stringify(await service.getConflict(projectId));
    expect(serialized).toContain('attempt-1');
    expect(serialized).toContain('First payload');
    expect(serialized).toContain('attempt-2');
    expect(serialized).toContain('Second payload');
  });
  it('keeps every late snapshot exportable after completion, not only the newest one', async () => {
    const { identity } = await beginDecision();
    for (const name of ['Earlier unexported local edit', 'Latest local edit']) {
      expect(await service.saveConflict(conflict(name))).toBe(true);
    }
    const reservation = { ...identity, reservationId: 'reservation', reservedAt: timestamp };
    expect(await service.reserveProjectConflictLocalHandoff(reservation))
      .toEqual({ status: 'committed', reservationId: 'reservation' });
    for (const [expectedState, nextState] of [
      ['reserved', 'effects-applied'], ['effects-applied', 'complete'],
    ] as const) {
      expect(await service.advanceProjectConflictLocalHandoff({ ...reservation,
        expectedState, nextState, transitionedAt: timestamp })).toEqual({ status: 'committed' });
    }
    expect(await service.deleteCompletedProjectConflictLocalHandoff(reservation))
      .toEqual({ status: 'committed' });
    const serialized = JSON.stringify(await service.getConflict(projectId));
    expect(serialized).toContain('Earlier unexported local edit');
    expect(serialized).toContain('Latest local edit');
  });
  it('preserves both observations when saves race after reading the same durable preimage', async () => {
    await beginDecision();
    const target = service as unknown as {
      readStoredConflictRecord(...args: unknown[]): Promise<ConflictRecord | null>;
    };
    const read = target.readStoredConflictRecord.bind(target);
    let readers = 0;
    let release!: () => void;
    const bothRead = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(target, 'readStoredConflictRecord').mockImplementation(async (...args) => {
      const snapshot = await read(...args);
      readers += 1;
      if (readers === 2) release();
      await bothRead;
      return snapshot;
    });
    expect(await Promise.all([
      service.saveConflict({ ...conflict('Concurrent first local edit'),
        operationConflicts: [operation('concurrent-1', 'First concurrent payload')] }),
      service.saveConflict({ ...conflict('Concurrent second local edit'),
        operationConflicts: [operation('concurrent-2', 'Second concurrent payload')] }),
    ])).toEqual([true, true]);
    const serialized = JSON.stringify(await service.getConflict(projectId));
    expect(serialized).toContain('concurrent-1');
    expect(serialized).toContain('concurrent-2');
    expect(serialized).toContain('Concurrent first local edit');
    expect(serialized).toContain('Concurrent second local edit');
  });
  it('repairs a legacy drifted record only from the exact durable decision payload', async () => {
    const { original, identity } = await beginDecision();
    const current = (await service.getConflict(projectId))!;
    const db = await (service as unknown as { getDb(): Promise<IDBDatabase> }).getDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('conflicts', 'readwrite');
      tx.objectStore('conflicts').put({ ...current, localProject: project('Legacy late edit'),
        localVersion: 2, conflictedAt: '2026-12-03T00:02:00.000Z',
        scopedId: `${owner}::${projectId}` });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    expect(await service.persistProjectConflictLocalHandoffRequirement({ ...identity,
      conflictRecord: original })).toEqual({ status: 'committed' });
    const repaired = (await service.getConflict(projectId))!;
    expect(createProjectConflictRecordFingerprint(repaired)).toBe(identity.conflictFingerprint);
    expect(JSON.stringify(repaired)).toContain('Legacy late edit');
  });
  it('recognizes retired decisions after a crash before the completed queue action was removed', async () => {
    const { identity } = await beginDecision();
    const reservation = { ...identity, reservationId: 'reservation', reservedAt: timestamp };
    expect(await service.reserveProjectConflictLocalHandoff(reservation))
      .toEqual({ status: 'committed', reservationId: 'reservation' });
    expect(await service.saveConflict(conflict('New conflict must remain'))).toBe(true);
    for (const [expectedState, nextState] of [
      ['reserved', 'effects-applied'], ['effects-applied', 'complete'],
    ] as const) {
      expect(await service.advanceProjectConflictLocalHandoff({ ...reservation,
        expectedState, nextState, transitionedAt: timestamp })).toEqual({ status: 'committed' });
    }
    expect(await service.deleteCompletedProjectConflictLocalHandoff(reservation))
      .toEqual({ status: 'committed' });
    // A completed queue action retries reserve after restart. Its retired
    // reservation must not be confused with the replacement conflict.
    expect(await service.reserveProjectConflictLocalHandoff(reservation)).toEqual({ status: 'missing' });
    expect(JSON.stringify(await service.getConflict(projectId))).toContain('New conflict must remain');
  });
  it('promotes late evidence once instead of treating historical snapshots as endless new conflicts', async () => {
    const { identity } = await beginDecision();
    await service.saveConflict(conflict('First late snapshot'));
    await service.saveConflict(conflict('Second late snapshot'));
    const reservation = { ...identity, reservationId: 'reservation', reservedAt: timestamp };
    await service.reserveProjectConflictLocalHandoff(reservation);
    for (const [expectedState, nextState] of [
      ['reserved', 'effects-applied'], ['effects-applied', 'complete'],
    ] as const) {
      await service.advanceProjectConflictLocalHandoff({ ...reservation,
        expectedState, nextState, transitionedAt: timestamp });
    }
    await service.deleteCompletedProjectConflictLocalHandoff(reservation);
    const next = (await service.getConflict(projectId))!;
    expect(next.deferredConflictSnapshots).toBeUndefined();
    expect(JSON.stringify(next.historicalConflictSnapshots)).toContain('First late snapshot');
    expect(next.localProject.name).toBe('Second late snapshot');
  });
  it('retains distinct snapshots instead of silently truncating unexported data', async () => {
    const { identity } = await beginDecision();
    for (let attempt = 0; attempt < 12; attempt += 1) {
      expect(await service.saveConflict(conflict('Attempt ' + attempt))).toBe(true);
    }
    const reservation = { ...identity, reservationId: 'reservation', reservedAt: timestamp };
    expect(await service.reserveProjectConflictLocalHandoff(reservation))
      .toEqual({ status: 'committed', reservationId: 'reservation' });
    for (const [expectedState, nextState] of [
      ['reserved', 'effects-applied'], ['effects-applied', 'complete'],
    ] as const) {
      expect(await service.advanceProjectConflictLocalHandoff({ ...reservation,
        expectedState, nextState, transitionedAt: timestamp })).toEqual({ status: 'committed' });
    }
    expect(await service.deleteCompletedProjectConflictLocalHandoff(reservation))
      .toEqual({ status: 'committed' });
    const stored = await service.getConflict(projectId);
    expect(stored).not.toBeNull();
    expect(stored!.deferredConflictSnapshots ?? []).toHaveLength(0);
    expect(stored!.historicalConflictSnapshots).toHaveLength(12);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      expect(JSON.stringify(stored)).toContain('Attempt ' + attempt);
    }
    expect(stored!.retiredLocalHandoffs).toHaveLength(1);
    // Current state is latest; every earlier distinct payload remains inspectable.
    expect(stored!.localProject.name).toBe('Attempt 11');
  });
  it('does not resurrect an already retired handoff from a stale save preimage', async () => {
    const { identity } = await beginDecision();
    const stalePreimage = (await service.getConflict(projectId))!;
    const reservation = { ...identity, reservationId: 'reservation', reservedAt: timestamp };
    await service.reserveProjectConflictLocalHandoff(reservation);
    await service.saveConflict(conflict('Current late edit'));
    for (const [expectedState, nextState] of [
      ['reserved', 'effects-applied'], ['effects-applied', 'complete'],
    ] as const) {
      await service.advanceProjectConflictLocalHandoff({ ...reservation,
        expectedState, nextState, transitionedAt: timestamp });
    }
    await service.deleteCompletedProjectConflictLocalHandoff(reservation);
    await service.saveConflict(stalePreimage);
    const current = (await service.getConflict(projectId))!;
    expect(current.localHandoff).toBeUndefined();
    expect(current.localProject.name).toBe('Current late edit');
  });
  it('does not resurrect a retired decision from a stale localStorage mirror', async () => {
    const { identity } = await beginDecision();
    const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
    const staleMirror = await service.getConflict(projectId);
    expect(staleMirror?.localHandoff).toBeTruthy();

    await service.reserveProjectConflictLocalHandoff({ ...identity, reservationId: 'reservation', reservedAt: timestamp });
    for (const [expectedState, nextState] of [
      ['reserved', 'effects-applied'], ['effects-applied', 'complete'],
    ] as const) {
      await service.advanceProjectConflictLocalHandoff({ ...identity, reservationId: 'reservation',
        expectedState, nextState, transitionedAt: timestamp });
    }
    await service.deleteCompletedProjectConflictLocalHandoff({ ...identity, reservationId: 'reservation' });

    // 旧标签页（或崩溃前写入的 fallback）残留着带 handoff 的镜像。
    const staleMirrorRaw = JSON.stringify(staleMirror);
    localStorage.setItem(fallbackKey, staleMirrorRaw);

    expect(await service.getConflict(projectId)).toBeNull();
    expect(await service.getAllConflicts()).toEqual([]);
    const current = await service.getConflict(projectId, { includeResolved: true });
    expect(current?.localHandoff).toBeUndefined();
    expect(current?.retiredLocalHandoffs?.length ?? 0).toBeGreaterThan(0);
    expect(localStorage.getItem(fallbackKey)).toBe(staleMirrorRaw);
  });
  it.each(['single', 'all'] as const)('does not overwrite retirement when a %s fallback promotion races with completion', async mode => {
    vi.spyOn(service as unknown as { refreshConflictCount(): Promise<void> }, 'refreshConflictCount')
      .mockResolvedValue();
    const { identity } = await beginDecision();
    const staleMirror = await service.getConflict(projectId);
    const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
    const staleMirrorRaw = JSON.stringify(staleMirror);
    localStorage.setItem(fallbackKey, staleMirrorRaw);
    const target = service as unknown as {
      promoteFallbackRecordToIndexedDb(db: IDBDatabase, record: ConflictRecord): Promise<void>;
    };
    const promote = target.promoteFallbackRecordToIndexedDb.bind(target);
    let reached!: () => void;
    let resume!: () => void;
    const promotionReached = new Promise<void>(resolve => { reached = resolve; });
    const completionCommitted = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(target, 'promoteFallbackRecordToIndexedDb').mockImplementationOnce(async (db, record) => {
      reached();
      await completionCommitted;
      await promote(db, record);
    });
    const reading = mode === 'single'
      ? service.getConflict(projectId)
      : service.getAllConflicts();
    await promotionReached;
    const reservation = { ...identity, reservationId: 'promotion-race', reservedAt: timestamp };
    await service.reserveProjectConflictLocalHandoff(reservation);
    for (const [expectedState, nextState] of [
      ['reserved', 'effects-applied'], ['effects-applied', 'complete'],
    ] as const) {
      await service.advanceProjectConflictLocalHandoff({ ...reservation,
        expectedState, nextState, transitionedAt: timestamp });
    }
    await service.deleteCompletedProjectConflictLocalHandoff(reservation);
    resume();
    expect(await reading).toEqual(mode === 'single' ? null : []);
    expect(await service.getConflict(projectId)).toBeNull();
    expect((await service.getConflict(projectId, { includeResolved: true }))?.retiredLocalHandoffs)
      .toEqual([expect.objectContaining(identity)]);
    expect(localStorage.getItem(fallbackKey)).toBe(staleMirrorRaw);
  });
  it('keeps the fallback mirror when its promotion transaction aborts after put success', async () => {
    vi.spyOn(service as unknown as { refreshConflictCount(): Promise<void> }, 'refreshConflictCount')
      .mockResolvedValue();
    await service.saveConflict(conflict());
    const snapshot = (await service.getConflict(projectId))!;
    const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
    localStorage.setItem(fallbackKey, JSON.stringify(snapshot));
    const target = service as unknown as {
      getDb(): Promise<IDBDatabase>;
      promoteFallbackRecordToIndexedDb(db: IDBDatabase, record: ConflictRecord): Promise<void>;
    };
    const db = await target.getDb();
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(((...args: Parameters<IDBDatabase['transaction']>) => {
      const tx = transaction(...args);
      if (args[1] === 'readwrite') {
        const objectStore = tx.objectStore.bind(tx);
        vi.spyOn(tx, 'objectStore').mockImplementation(name => {
          const store = objectStore(name);
          const put = store.put.bind(store);
          vi.spyOn(store, 'put').mockImplementation((...putArgs) => {
            const request = put(...putArgs);
            request.addEventListener('success', () => tx.abort());
            return request;
          });
          return store;
        });
      }
      return tx;
    }) as IDBDatabase['transaction']);
    await target.promoteFallbackRecordToIndexedDb(db, snapshot);
    expect(localStorage.getItem(fallbackKey)).toBe(JSON.stringify(snapshot));
    expect((await service.getConflict(projectId))?.localProject.name).toBe(snapshot.localProject.name);
  });
  it('does not turn timestamp-only re-observations into new unresolved conflicts', async () => {
    const { identity } = await beginDecision();
    for (let index = 1; index <= 20; index += 1) {
      await service.saveConflict({ ...conflict(), conflictedAt: `2026-12-03T00:00:${String(index).padStart(2, '0')}.000Z` });
    }
    const current = (await service.getConflict(projectId))!;
    expect(current.deferredConflictSnapshots ?? []).toHaveLength(0);
    expect(createProjectConflictRecordFingerprint(current)).toBe(identity.conflictFingerprint);
  });
  it('preserves new pending-delete intent and CAS baseline while a decision is frozen', async () => {
    const { identity } = await beginDecision();
    await service.saveConflict({ ...conflict(), pendingTaskDeleteIds: ['late-delete'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'late-delete': '2026-12-03T00:01:00.000Z' } });
    const current = (await service.getConflict(projectId))!;
    expect(createProjectConflictRecordFingerprint(current)).toBe(identity.conflictFingerprint);
    expect(JSON.stringify(current)).toContain('late-delete');
    expect(JSON.stringify(current)).toContain('2026-12-03T00:01:00.000Z');
  });
  it('backpressures an oversized observation without deleting old evidence or creating a fallback mirror', async () => {
    await beginDecision();
    const before = JSON.stringify(await service.getConflict(projectId));
    expect(await service.saveConflict({ ...conflict(), operationConflicts: [operation(
      'oversized-pending-action', 'x'.repeat(MAX_CONFLICT_RECORD_BYTES),
    )] })).toBe(false);
    expect(JSON.stringify(await service.getConflict(projectId))).toBe(before);
    expect(localStorage.getItem(`nanoflow.conflict.${owner}::${projectId}`)).toBeNull();
  });
  it('coalesces unchanged late content across new observation timestamps', async () => {
    await beginDecision();
    for (let index = 1; index <= 20; index += 1) {
      await service.saveConflict({ ...conflict('Same later payload'),
        conflictedAt: `2026-12-03T00:01:${String(index).padStart(2, '0')}.000Z` });
    }
    const current = (await service.getConflict(projectId))!;
    expect(current.deferredConflictSnapshots).toHaveLength(1);
    expect(current.deferredConflictSnapshots?.[0].conflictedAt).toBe('2026-12-03T00:01:20.000Z');
  });
  it('writes fixed-size settled markers without copying a near-capacity project body', async () => {
    const skeleton = conflict('');
    const skeletonBytes = new TextEncoder().encode(JSON.stringify(skeleton)).byteLength;
    const targetBytes = MAX_CONFLICT_RECORD_BYTES - 2048;
    const large = {
      ...skeleton,
      localProject: {
        ...skeleton.localProject,
        name: 'L'.repeat(targetBytes - skeletonBytes),
      },
    };
    expect(new TextEncoder().encode(JSON.stringify(large)).byteLength).toBe(targetBytes);
    expect(await service.saveConflict(large)).toBe(true);
    expect(await service.deleteConflict(projectId, owner)).toBe(true);

    const settled = await service.getConflict(projectId, { includeResolved: true });
    const markers = settled?.settledMirrorFingerprints ?? [];
    expect(settled?.acknowledged).toBe(true);
    expect(markers.length).toBeGreaterThan(0);
    for (const marker of markers) {
      expect(marker).toMatch(/^conflict-mirror-v1:sha256:[0-9a-f]{64}$/);
      expect(marker).not.toContain('L'.repeat(64));
    }
  });
  it('adds distinct fixed-size markers for multiple conflict source generations', async () => {
    const first = conflict('A'.repeat(256 * 1024));
    const second = {
      ...conflict('B'.repeat(256 * 1024)),
      localVersion: 2,
      conflictedAt: '2026-12-03T00:05:00.000Z',
    };
    expect(await service.saveConflict(first)).toBe(true);
    const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
    const fallbackRaw = JSON.stringify(second);
    localStorage.setItem(fallbackKey, fallbackRaw);

    expect(await service.deleteConflict(projectId, owner)).toBe(true);
    const settled = await service.getConflict(projectId, { includeResolved: true });
    const markers = settled?.settledMirrorFingerprints ?? [];
    expect(markers.length).toBeGreaterThanOrEqual(2);
    expect(new Set(markers).size).toBe(markers.length);
    expect(JSON.stringify(markers).length).toBeLessThan(1024);
    expect(JSON.stringify(markers)).not.toContain('A'.repeat(64));
    expect(JSON.stringify(markers)).not.toContain('B'.repeat(64));
    expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);
  });
  it('preserves legacy canonical markers and fallback bytes while suppressing identical mirrors', async () => {
    const original = conflict('Legacy settled evidence');
    const legacyMarker = createLegacySettledConflictMirrorFingerprint(original);
    await writeRawStoredConflict({
      ...original,
      acknowledged: true,
      settledMirrorFingerprints: [legacyMarker],
    });
    const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
    const fallbackRaw = JSON.stringify({ ...original, acknowledged: false });
    localStorage.setItem(fallbackKey, fallbackRaw);
    const target = service as unknown as {
      commitConflictRecord(
        db: IDBDatabase,
        scopedRecord: ConflictRecord & { scopedId: string },
        ownerUserId: string,
      ): Promise<boolean>;
    };
    const commitSpy = vi.spyOn(target, 'commitConflictRecord');

    try {
      expect(await service.getConflict(projectId)).toBeNull();
      expect(await service.getAllConflicts()).toEqual([]);
      const resolved = await service.getConflict(projectId, { includeResolved: true });
      expect(resolved?.acknowledged).toBe(true);
      expect(resolved?.settledMirrorFingerprints).toEqual([legacyMarker]);
      expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);

      const exported = await service.readConflictEvidenceForExport(projectId, {
        ownerUserId: owner,
        authFence: 'late-evidence-fence',
      });
      expect(exported.status).toBe('captured');
      if (exported.status !== 'captured') throw new Error('expected captured conflict evidence');
      expect(exported.indexedDb?.settledMirrorFingerprints).toEqual([legacyMarker]);
      expect(exported.fallback).toEqual(JSON.parse(fallbackRaw));
      expect(commitSpy).not.toHaveBeenCalled();

      expect(await service.deleteConflict(projectId, owner)).toBe(true);
      const rewritten = await readRawStoredConflict();
      expect(rewritten?.settledMirrorFingerprints).toContain(legacyMarker);
      expect(rewritten?.settledMirrorFingerprints?.some(marker =>
        /^conflict-mirror-v1:sha256:[0-9a-f]{64}$/.test(marker))).toBe(true);
      expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);
    } finally {
      commitSpy.mockRestore();
    }
  });
  it('exports acknowledged retirement evidence and reopens genuinely new conflicts', async () => {
    const { identity } = await beginDecision();
    const reservation = { ...identity, reservationId: 'reservation', reservedAt: timestamp };
    await service.reserveProjectConflictLocalHandoff(reservation);
    for (const [expectedState, nextState] of [
      ['reserved', 'effects-applied'], ['effects-applied', 'complete'],
    ] as const) {
      await service.advanceProjectConflictLocalHandoff({ ...reservation,
        expectedState, nextState, transitionedAt: timestamp });
    }
    await service.deleteCompletedProjectConflictLocalHandoff(reservation);
    expect(await service.getConflictCount()).toBe(0);
    const exported = await service.getAllConflicts({ includeResolved: true });
    expect(exported).toHaveLength(1);
    expect(exported[0].retiredLocalHandoffs?.[0]).toMatchObject(identity);
    expect(JSON.parse(JSON.stringify(exported))[0].acknowledged).toBe(true);
    await service.saveConflict(conflict('Genuinely new pending edit'));
    expect(await service.getConflictCount()).toBe(1);
    expect((await service.getConflict(projectId))?.localProject.name).toBe('Genuinely new pending edit');
  });
  it.each(['single', 'list'] as const)(
    'preserves a fallback late write when %s promotion commits an older preimage',
    async mode => {
      vi.spyOn(service as unknown as { refreshConflictCount(): Promise<void> }, 'refreshConflictCount')
        .mockResolvedValue();
      await service.saveConflict(conflict('Promoted base'));
      const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
      localStorage.removeItem(fallbackKey);
      const staleFallback: ConflictRecord = {
        ...conflict('Promoted base'),
        localVersion: 2,
        conflictedAt: '2026-12-03T00:04:00.000Z',
      };
      localStorage.setItem(fallbackKey, JSON.stringify(staleFallback));
      const lateFallback: ConflictRecord = {
        ...conflict('Late fallback evidence'),
        localVersion: 3,
        conflictedAt: '2026-12-03T00:05:00.000Z',
        operationConflicts: [operation('late-fallback-operation', 'Late fallback evidence')],
      };
      const lateRaw = JSON.stringify(lateFallback);
      const target = service as unknown as {
        commitConflictRecord(
          db: IDBDatabase,
          scopedRecord: ConflictRecord & { scopedId: string },
          ownerUserId: string,
        ): Promise<boolean>;
      };
      const commit = target.commitConflictRecord.bind(target);
      const commitSpy = vi.spyOn(target, 'commitConflictRecord').mockImplementationOnce(async (db, scopedRecord, ownerUserId) => {
        const committed = await commit(db, scopedRecord, ownerUserId);
        localStorage.setItem(fallbackKey, lateRaw);
        return committed;
      });

      try {
        const read = mode === 'single'
          ? await service.getConflict(projectId)
          : (await service.getAllConflicts())[0] ?? null;

        expect(localStorage.getItem(fallbackKey)).toBe(lateRaw);
        expect(read?.localVersion).toBe(3);
        expect(JSON.stringify(read)).toContain('Late fallback evidence');

        commitSpy.mockClear();
        expect((await service.getConflict(projectId))?.localVersion).toBe(3);
        expect(commitSpy).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem(fallbackKey)).toBe(lateRaw);

        commitSpy.mockClear();
        expect((await service.getConflict(projectId))?.localVersion).toBe(3);
        expect(commitSpy).not.toHaveBeenCalled();
        expect(localStorage.getItem(fallbackKey)).toBe(lateRaw);
      } finally {
        localStorage.removeItem(fallbackKey);
      }
    },
  );
  it('does not reopen an acknowledged record from an identical unacknowledged fallback mirror', async () => {
    vi.spyOn(service as unknown as { refreshConflictCount(): Promise<void> }, 'refreshConflictCount')
      .mockResolvedValue();
    const settled: ConflictRecord = {
      ...conflict('Settled decision'), localVersion: 4, acknowledged: true,
    };
    expect(await service.saveConflict(settled)).toBe(true);
    const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
    const fallbackRaw = JSON.stringify({ ...settled, acknowledged: false });
    localStorage.setItem(fallbackKey, fallbackRaw);
    const target = service as unknown as {
      commitConflictRecord(
        db: IDBDatabase,
        scopedRecord: ConflictRecord & { scopedId: string },
        ownerUserId: string,
      ): Promise<boolean>;
    };
    const commitSpy = vi.spyOn(target, 'commitConflictRecord');

    try {
      expect(await service.getConflict(projectId)).toBeNull();
      expect(await service.getAllConflicts()).toEqual([]);
      const resolved = await service.getConflict(projectId, { includeResolved: true });
      expect(resolved?.acknowledged).toBe(true);
      expect(commitSpy).not.toHaveBeenCalled();
      expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);
    } finally {
      commitSpy.mockRestore();
      localStorage.removeItem(fallbackKey);
    }
  });
  it('reopens an acknowledged record when a fallback carries a genuinely new pending conflict', async () => {
    vi.spyOn(service as unknown as { refreshConflictCount(): Promise<void> }, 'refreshConflictCount')
      .mockResolvedValue();
    await service.saveConflict({
      ...conflict('Settled decision'), localVersion: 4, acknowledged: true,
    });
    const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
    const fallbackRaw = JSON.stringify({
      ...conflict('Genuinely new fallback conflict'),
      localVersion: 5,
      conflictedAt: '2026-12-03T00:06:00.000Z',
      acknowledged: false,
    });
    localStorage.setItem(fallbackKey, fallbackRaw);

    try {
      const visible = await service.getConflict(projectId);
      expect(visible?.acknowledged).toBe(false);
      expect(visible?.localProject.name).toBe('Genuinely new fallback conflict');
      expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);
    } finally {
      localStorage.removeItem(fallbackKey);
    }
  });
  it.each(['single', 'list'] as const)(
    'retains fallback and skips writes once %s promotion is already materialized',
    async mode => {
      vi.spyOn(service as unknown as { refreshConflictCount(): Promise<void> }, 'refreshConflictCount')
        .mockResolvedValue();
      await service.saveConflict(conflict('Indexed base'));
      const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
      const fallbackRaw = JSON.stringify({
        ...conflict('Fallback newer'),
        localVersion: 2,
        conflictedAt: '2026-12-03T00:03:00.000Z',
      });
      localStorage.setItem(fallbackKey, fallbackRaw);
      const target = service as unknown as {
        commitConflictRecord(
          db: IDBDatabase,
          scopedRecord: ConflictRecord & { scopedId: string },
          ownerUserId: string,
        ): Promise<boolean>;
      };
      const commitSpy = vi.spyOn(target, 'commitConflictRecord');

      try {
        const first = mode === 'single'
          ? await service.getConflict(projectId)
          : (await service.getAllConflicts())[0] ?? null;
        expect(first?.localVersion).toBe(2);
        expect(commitSpy).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);

        commitSpy.mockClear();
        const second = mode === 'single'
          ? await service.getConflict(projectId)
          : (await service.getAllConflicts())[0] ?? null;
        expect(second?.localVersion).toBe(2);
        expect(commitSpy).not.toHaveBeenCalled();
        expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);
      } finally {
        commitSpy.mockRestore();
        localStorage.removeItem(fallbackKey);
      }
    },
  );
  it('never deletes a fallback write that arrives after a stale getItem result', async () => {
    vi.spyOn(service as unknown as { refreshConflictCount(): Promise<void> }, 'refreshConflictCount')
      .mockResolvedValue();
    await service.saveConflict(conflict('Base before race'));
    const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
    const staleRaw = JSON.stringify({
      ...conflict('Old mirror'), localVersion: 2, conflictedAt: '2026-12-03T00:04:00.000Z',
    });
    const lateRaw = JSON.stringify({
      ...conflict('Cross-context late write'),
      localVersion: 3, conflictedAt: '2026-12-03T00:05:00.000Z',
    });
    const target = service as unknown as {
      commitConflictRecord(
        db: IDBDatabase,
        scopedRecord: ConflictRecord & { scopedId: string },
        ownerUserId: string,
      ): Promise<boolean>;
    };
    const commit = target.commitConflictRecord.bind(target);
    const originalGetItem = localStorage.getItem.bind(localStorage);
    const originalSetItem = localStorage.setItem.bind(localStorage);
    const originalRemoveItem = localStorage.removeItem.bind(localStorage);
    let commitFinished = false;
    let fallbackRemoveAttempts = 0;
    localStorage.setItem(fallbackKey, staleRaw);
    const getItemSpy = vi.spyOn(localStorage, 'getItem').mockImplementation(key => {
      const value = originalGetItem(key);
      return key === fallbackKey && commitFinished ? staleRaw : value;
    });
    const removeItemSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation(key => {
      if (key === fallbackKey) {
        fallbackRemoveAttempts += 1;
        originalSetItem(key, lateRaw);
      }
      originalRemoveItem(key);
    });
    const commitSpy = vi.spyOn(target, 'commitConflictRecord').mockImplementationOnce(async (...args) => {
      const committed = await commit(...args);
      originalSetItem(fallbackKey, lateRaw);
      commitFinished = true;
      return committed;
    });

    try {
      await service.getConflict(projectId);
      expect(commitFinished).toBe(true);
      expect(fallbackRemoveAttempts).toBe(0);
      expect(originalGetItem(fallbackKey)).toBe(lateRaw);
    } finally {
      getItemSpy.mockRestore();
      removeItemSpy.mockRestore();
      commitSpy.mockRestore();
      originalRemoveItem(fallbackKey);
    }
  });

  it('preserves new fallback evidence across explicit delete validation and reopens it once', async () => {
    vi.spyOn(service as unknown as { refreshConflictCount(): Promise<void> }, 'refreshConflictCount')
      .mockResolvedValue();
    const oldRecord: ConflictRecord = {
      ...conflict('Authorized old conflict'), localVersion: 1, conflictedAt: timestamp,
    };
    expect(await service.saveConflict(oldRecord)).toBe(true);
    const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
    const staleRaw = JSON.stringify(oldRecord);
    const lateRecord: ConflictRecord = {
      ...conflict('Concurrent delete evidence'),
      localVersion: 2,
      conflictedAt: '2026-12-03T00:04:00.000Z',
      acknowledged: false,
    };
    const lateRaw = JSON.stringify(lateRecord);
    localStorage.setItem(fallbackKey, lateRaw);
    const originalGetItem = localStorage.getItem.bind(localStorage);
    const originalRemoveItem = localStorage.removeItem.bind(localStorage);
    let fallbackRemoveAttempts = 0;
    const getItemSpy = vi.spyOn(localStorage, 'getItem').mockImplementation(key => (
      key === fallbackKey ? staleRaw : originalGetItem(key)
    ));
    const removeItemSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation(key => {
      if (key === fallbackKey) fallbackRemoveAttempts += 1;
      originalRemoveItem(key);
    });
    const target = service as unknown as {
      commitConflictRecord(
        db: IDBDatabase,
        scopedRecord: ConflictRecord & { scopedId: string },
        ownerUserId: string,
      ): Promise<boolean>;
    };
    let commitSpy: ReturnType<typeof vi.spyOn> | null = null;

    try {
      expect(await service.deleteConflict(projectId, owner, { expectedRecord: oldRecord })).toBe(true);
      expect(fallbackRemoveAttempts).toBe(0);
      expect(originalGetItem(fallbackKey)).toBe(lateRaw);
      getItemSpy.mockRestore();
      removeItemSpy.mockRestore();

      commitSpy = vi.spyOn(target, 'commitConflictRecord');
      const visible = await service.getConflict(projectId);
      expect(visible?.acknowledged).toBe(false);
      expect(visible?.localProject.name).toBe('Concurrent delete evidence');
      expect(localStorage.getItem(fallbackKey)).toBe(lateRaw);
      expect(commitSpy).toHaveBeenCalledTimes(1);

      commitSpy.mockClear();
      const repeated = await service.getConflict(projectId);
      expect(repeated?.localProject.name).toBe('Concurrent delete evidence');
      expect(commitSpy).not.toHaveBeenCalled();
      expect(localStorage.getItem(fallbackKey)).toBe(lateRaw);
    } finally {
      getItemSpy.mockRestore();
      removeItemSpy.mockRestore();
      commitSpy?.mockRestore();
      originalRemoveItem(fallbackKey);
    }
  });
  it('preserves a fallback write arriving during explicit acknowledgement and reopens it once', async () => {
    vi.spyOn(service as unknown as { refreshConflictCount(): Promise<void> }, 'refreshConflictCount')
      .mockResolvedValue();
    const { identity } = await beginDecision();
    const reservation = { ...identity, reservationId: 'ack-interleave', reservedAt: timestamp };
    expect(await service.reserveProjectConflictLocalHandoff(reservation)).toEqual({
      status: 'committed', reservationId: reservation.reservationId,
    });
    for (const [expectedState, nextState] of [
      ['reserved', 'effects-applied'], ['effects-applied', 'complete'],
    ] as const) {
      expect(await service.advanceProjectConflictLocalHandoff({
        ...reservation, expectedState, nextState, transitionedAt: timestamp,
      })).toEqual({ status: 'committed' });
    }
    const staleMirror = (await service.getConflict(projectId))!;
    const fallbackKey = `nanoflow.conflict.${owner}.${projectId}`;
    localStorage.setItem(fallbackKey, JSON.stringify(staleMirror));
    const lateRaw = JSON.stringify({
      ...conflict('Concurrent acknowledgement evidence'),
      localVersion: 2,
      conflictedAt: '2026-12-03T00:06:00.000Z',
      acknowledged: false,
    });
    const originalGetItem = localStorage.getItem.bind(localStorage);
    const originalRemoveItem = localStorage.removeItem.bind(localStorage);
    let fallbackRemoveAttempts = 0;
    const removeItemSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation(key => {
      if (key === fallbackKey) fallbackRemoveAttempts += 1;
      originalRemoveItem(key);
    });
    const target = service as unknown as {
      deleteCompletedProjectConflictLocalHandoffUntracked(
        input: Parameters<ConflictStorageService['deleteCompletedProjectConflictLocalHandoff']>[0],
      ): Promise<{ status: string }>;
      commitConflictRecord(
        db: IDBDatabase,
        scopedRecord: ConflictRecord & { scopedId: string },
        ownerUserId: string,
      ): Promise<boolean>;
    };
    const complete = target.deleteCompletedProjectConflictLocalHandoffUntracked.bind(target);
    const completeSpy = vi.spyOn(target, 'deleteCompletedProjectConflictLocalHandoffUntracked')
      .mockImplementationOnce(async input => {
        const result = await complete(input);
        localStorage.setItem(fallbackKey, lateRaw);
        return result;
      });
    let commitSpy: ReturnType<typeof vi.spyOn> | null = null;

    try {
      expect(await service.deleteCompletedProjectConflictLocalHandoff({
        ...identity, reservationId: reservation.reservationId,
      })).toEqual({ status: 'committed' });
      expect(fallbackRemoveAttempts).toBe(0);
      expect(originalGetItem(fallbackKey)).toBe(lateRaw);
      removeItemSpy.mockRestore();
      completeSpy.mockRestore();

      commitSpy = vi.spyOn(target, 'commitConflictRecord');
      const visible = await service.getConflict(projectId);
      expect(visible?.acknowledged).toBe(false);
      expect(visible?.localHandoff).toBeUndefined();
      expect(visible?.retiredLocalHandoffs).toContainEqual(expect.objectContaining(identity));
      expect(visible?.localProject.name).toBe('Concurrent acknowledgement evidence');
      expect(localStorage.getItem(fallbackKey)).toBe(lateRaw);
      expect(commitSpy).toHaveBeenCalledTimes(1);

      commitSpy.mockClear();
      const repeated = await service.getConflict(projectId);
      expect(repeated?.localProject.name).toBe('Concurrent acknowledgement evidence');
      expect(commitSpy).not.toHaveBeenCalled();
      expect(localStorage.getItem(fallbackKey)).toBe(lateRaw);
    } finally {
      removeItemSpy.mockRestore();
      completeSpy.mockRestore();
      commitSpy?.mockRestore();
      originalRemoveItem(fallbackKey);
    }
  });
});
