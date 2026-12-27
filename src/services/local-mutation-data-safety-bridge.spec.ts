import { boundQueueBackupLocalMutationJournal, queueBackupLocalMutationEntryRow } from './queue-backup-local-mutation-entry-store';
import { CANONICAL_VALUE_BUDGET, canonicalizePersistedValue } from './action-queue-identity.helpers';
import { LOCAL_MUTATION_RECOVERY_DIGEST_BUDGET } from './local-mutation-data-safety-bridge';
import { Injector, runInInjectionContext } from '@angular/core';
import { LoggerService } from './logger.service';
import { QueueBackupService } from './queue-backup.service';
import { QUEUE_BACKUP_LOCAL_MUTATION_HOT_WINDOW } from './queue-backup-local-mutation-entry-store';
import { IDBFactory, IDBObjectStore as FakeObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportDataSafetyPackageFromIndexedDb, restoreDataSafetyPackageToIndexedDb } from './data-safety-indexeddb-adapter';
import { openDatabase, openQueueBackupDatabase, putStoreValue, getAllStoreValues } from './data-safety-indexeddb-adapter.spec-helpers';
import { QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import { createQueueBackupLocalMutationIntent, createQueueBackupLocalMutationSnapshotMarker, emptyQueueBackupLocalMutationJournal, planPrepareQueueBackupLocalMutationJournal } from './queue-backup-local-mutation-journal';
import { buildDataSafetyExportPackage } from './data-safety-package';
import type { QueuedAction } from './action-queue.types';
let owner: string; let db: IDBDatabase; let queueDb: IDBDatabase; let authority: SnapshotDurableAuthority;
beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear(); owner = crypto.randomUUID();
  db = await openDatabase('local-mutation-data-safety-test'); queueDb = await openQueueBackupDatabase();
  authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory });
});
afterEach(() => { db.close(); queueDb.close(); authority.close(); vi.unstubAllGlobals(); localStorage.clear(); });
async function preparedJournal(withUndefined = false) {
  const projectId = crypto.randomUUID(); const candidateId = crypto.randomUUID();
  const action = { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'project', entityId: projectId,
    payload: { project: { id: projectId, name: 'original content', tasks: [], connections: [] }, sourceUserId: owner }, timestamp: 10, retryCount: 0 } as unknown as QueuedAction;
  if (withUndefined) Object.assign(action.payload, { optionalEvidence: undefined });
  const built = await createQueueBackupLocalMutationIntent({ ownerUserId: owner, operationIds: [action.operationId], projectIds: [projectId], actionIds: [action.id], actions: [action],
    touchedEntities: [{ entityType: 'project', entityId: projectId, before: null, after: action.payload, structuralReceiptBindings: [] }], structuralReceiptBindings: [], baseline: 'original', timestamp: 10, expectedSnapshot: { candidateId } });
  const planned = planPrepareQueueBackupLocalMutationJournal(emptyQueueBackupLocalMutationJournal(), built.intent, built.intentIdentity, new Date().toISOString());
  const marker = createQueueBackupLocalMutationSnapshotMarker(built.intentIdentity, built.payloadBinding);
  const savedAt = '2026-12-07T00:00:00.000Z';
  await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: marker }) });
  await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, { id: `queue-backup:${owner}`, ownerUserId: owner, actions: [], savedAt, localMutationJournal: planned.journal });
  return { action, built, candidateId, journal: planned.journal };
}
async function exported() {
  const pkg = await exportDataSafetyPackageFromIndexedDb(db, { ownerUserId: owner, exportedAt: new Date().toISOString(), app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 } });
  expect(pkg.localState.localMutationRecovery).toBeDefined();
  return pkg;
}
describe('real DataSafety export of prepared mutation evidence', () => {
  it('uses a bounded digest budget large enough for a complete recovery export', () => {
    expect(LOCAL_MUTATION_RECOVERY_DIGEST_BUDGET.maxBytes).toBe(128 * 1024 * 1024);
    expect(LOCAL_MUTATION_RECOVERY_DIGEST_BUDGET.maxBytes).toBeGreaterThan(CANONICAL_VALUE_BUDGET.maxBytes);
  });
  it.each([42, [['missing', 'leaf']], [['journal'], ['journal']]])('retains malformed imported undefined paths without blocking export: %j', async paths => {
    await preparedJournal(true);
    const bridge = await import('./local-mutation-data-safety-bridge');
    const recovery = (await exported()).localState.localMutationRecovery!;
    const evidence = { ...recovery.evidence[0], undefinedPaths: paths };
    const row = { id: '__local-mutation-inspect:' + encodeURIComponent(owner) + ':' + evidence.binding,
      kind: 'local-mutation-inspect', ownerUserId: owner, evidence };
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, row);
    const next = await bridge.exportLocalMutationRecoveryEvidence(owner);
    expect(next?.evidence).toHaveLength(1);
    expect(next?.unreadableImports).toEqual([row]);
  });
  it('preserves persisted Date and negative zero identity through download and inspect-only restore', async () => {
    const original = await preparedJournal();
    const journal = structuredClone(original.journal);
    Object.assign(journal, { rawDateEvidence: new Date('2026-12-18T00:00:00.000Z'), rawNumberEvidence: -0 });
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, { id: 'queue-backup:' + owner, ownerUserId: owner, actions: [],
      savedAt: 'typed-evidence', localMutationJournal: journal });
    const bridge = await import('./local-mutation-data-safety-bridge');
    const recovery = JSON.parse(JSON.stringify(await bridge.exportLocalMutationRecoveryEvidence(owner)));
    expect(recovery.evidence[0].persistedTypes).toHaveLength(2);
    expect(await bridge.collectLocalMutationRecoveryValidationErrors(recovery, owner)).toEqual([]);
    await bridge.restoreLocalMutationRecoveryEvidence(owner, recovery);
    const next = JSON.parse(JSON.stringify(await bridge.exportLocalMutationRecoveryEvidence(owner)));
    expect(await bridge.collectLocalMutationRecoveryValidationErrors(next, owner)).toEqual([]);
  });
  it('keeps explicit undefined identity evidence valid after a downloaded JSON round trip', async () => {
    await preparedJournal(true);
    const bridge = await import('./local-mutation-data-safety-bridge');
    const recovery = (await exported()).localState.localMutationRecovery!;
    const downloaded = JSON.parse(JSON.stringify(recovery));
    expect(await bridge.collectLocalMutationRecoveryValidationErrors(downloaded, owner)).toEqual([]);
    await bridge.restoreLocalMutationRecoveryEvidence(owner, downloaded);
    const next = await bridge.exportLocalMutationRecoveryEvidence(owner);
    expect(await bridge.collectLocalMutationRecoveryValidationErrors(JSON.parse(JSON.stringify(next)), owner)).toEqual([]);
  });
  it('exports original non-runnable actions and reserved candidate bytes through the actual package adapter', async () => {
    const original = await preparedJournal(); const pkg = await exported();
    const recovery = pkg.localState.localMutationRecovery;
    expect(recovery).toBeDefined(); expect(recovery!.ownerUserId).toBe(owner); expect(recovery!.evidence).toHaveLength(1);
    expect(recovery!.evidence[0].journal).toEqual(original.journal);
    expect(recovery!.evidence[0].snapshotAuthority?.candidates[0].candidateId).toBe(original.candidateId);
    expect(pkg.localState.actionQueue).toEqual([]);
    expect(pkg.replayPlan.steps).toEqual(expect.arrayContaining([expect.objectContaining({
      source: 'localMutationJournal', operationId: original.action.operationId, entityId: original.action.entityId, replayable: false,
    })]));
  });
  it('restores inspect-only evidence idempotently without making actions runnable or promoting snapshots', async () => {
    const original = await preparedJournal(); const pkg = await exported(); const bridge = await import('./local-mutation-data-safety-bridge');
    const recovery = pkg.localState.localMutationRecovery!;
    await bridge.restoreLocalMutationRecoveryEvidence(owner, recovery);
    await bridge.restoreLocalMutationRecoveryEvidence(owner, recovery);
    // Remove only this synthetic live journal: the imported copy must survive independently.
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, { id: `queue-backup:${owner}`, ownerUserId: owner, actions: [], savedAt: 'after-import' });
    const next = await bridge.exportLocalMutationRecoveryEvidence(owner);
    expect(next!.evidence).toHaveLength(1); expect(next!.evidence[0].journal).toEqual(original.journal);
    expect((await authority.exportOwner(owner)).current).toBeNull();
    const record = await new Promise<{actions: QueuedAction[] }>(resolve => { const tx = queueDb.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly'); const req = tx.objectStore(QUEUE_BACKUP_STORE_NAME).get(`queue-backup:${owner}`); tx.oncomplete = () => resolve(req.result); });
    expect(record.actions).toEqual([]);
  });
  it('round-trips the public package restore while leaving imported history non-runnable', async () => {
    const original = await preparedJournal(); const pkg = await exported();
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, { id: `queue-backup:${owner}`, ownerUserId: owner, actions: [], savedAt: 'fresh-target' });
    const restored = await restoreDataSafetyPackageToIndexedDb(db, pkg);
    expect(restored.errors).toEqual([]); expect(restored.success).toBe(true);
    const next = await exported(); expect(next.localState.actionQueue).toEqual([]);
    expect(next.localState.localMutationRecovery!.evidence[0].journal).toEqual(original.journal);
    expect((await authority.exportOwner(owner)).current).toBeNull();
  });
  it('fails the public restore preflight for a tampered inner binding even with a fresh valid outer checksum', async () => {
    await preparedJournal(); const pkg = await exported(); const recovery = structuredClone(pkg.localState.localMutationRecovery!);
    recovery.evidence[0].binding = `sha256:${'f'.repeat(64)}`;
    const forged = buildDataSafetyExportPackage({ exportedAt: pkg.exportedAt, ownerUserId: owner, app: pkg.app, localData: pkg.localData,
      localState: { ...pkg.localState, localMutationRecovery: recovery }, syncSnapshot: pkg.syncSnapshot, replayLog: pkg.replayLog, lastWriteExplain: pkg.lastWriteExplain });
    const before = await getAllStoreValues(queueDb, QUEUE_BACKUP_STORE_NAME);
    const result = await restoreDataSafetyPackageToIndexedDb(db, forged);
    expect(result.success).toBe(false); expect(result.errors.some(error => error.includes('local mutation recovery'))).toBe(true);
    expect(await getAllStoreValues(queueDb, QUEUE_BACKUP_STORE_NAME)).toEqual(before);
  });
  it('restores the exact inspect-only evidence set when a later package restore step fails', async () => {
    await preparedJournal();
    const firstRecovery = (await exported()).localState.localMutationRecovery!;
    const bridge = await import('./local-mutation-data-safety-bridge');
    await bridge.restoreLocalMutationRecoveryEvidence(owner, firstRecovery);

    await preparedJournal();
    const pkg = await exported();
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, {
      id: `__local-mutation-inspect:${encodeURIComponent(owner)}:corrupt-row`,
      kind: 'local-mutation-inspect',
      schemaVersion: 99,
      ownerUserId: owner,
      evidence: { originalPayload: 'retain corrupt row bytes' },
    });
    const before = await getAllStoreValues<Record<string, unknown>>(queueDb, QUEUE_BACKUP_STORE_NAME);
    expect(before.filter(row => row['kind'] === 'local-mutation-inspect')).toHaveLength(2);

    const originalSetItem = localStorage.setItem.bind(localStorage);
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(function (
      this: typeof localStorage,
      key: string,
      value: string,
    ) {
      if (key === `nanoflow.data-safety-audit.${owner}`) {
        throw new Error('simulated post-import restore failure');
      }
      return originalSetItem(key, value);
    });
    const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);
    setItemSpy.mockRestore();

    expect(result.success).toBe(false);
    const after = await getAllStoreValues<Record<string, unknown>>(queueDb, QUEUE_BACKUP_STORE_NAME);
    expect(after.filter(row => row['kind'] === 'local-mutation-inspect')).toEqual(
      before.filter(row => row['kind'] === 'local-mutation-inspect'),
    );
  });

  it('retains the rollback row cut and expected writes through the durable restore marker round-trip', async () => {
    await preparedJournal();
    const recovery = (await exported()).localState.localMutationRecovery!;
    const localState = await import('./data-safety-indexeddb-local-state');
    const snapshot = await localState.readLocalStateRestoreSnapshot(owner, [], { localMutationRecovery: recovery });
    expect(snapshot.localMutationRecoveryStoreSnapshot?.rows).toEqual([]);
    expect(snapshot.localMutationRecoveryStoreSnapshot?.expectedWrites).toHaveLength(1);
    const marker = await localState.writeDataSafetyRestoreMarker(
      owner,
      { projects: [], tasks: [], connections: [], syncCursors: [], meta: null },
      snapshot,
    );
    try {
      const restored = await localState.readDataSafetyRestoreMarker(owner);
      expect(restored?.localStateSnapshot.localMutationRecoveryStoreSnapshot).toEqual(
        snapshot.localMutationRecoveryStoreSnapshot,
      );
    } finally {
      await localState.clearDataSafetyRestoreMarker(marker);
    }
  });

  it('preserves concurrent valid inspect evidence while rolling back only the expected write set', async () => {
    const bridge = await import('./local-mutation-data-safety-bridge');
    await preparedJournal();
    const recoveryA = (await exported()).localState.localMutationRecovery!;
    await bridge.restoreLocalMutationRecoveryEvidence(owner, recoveryA);

    await preparedJournal();
    const recoveryB = (await exported()).localState.localMutationRecovery!;
    const snapshot = await bridge.captureLocalMutationRecoveryStoreSnapshot(owner, recoveryB);
    const snapshotIds = (snapshot.rows as Array<{ id: string }>).map(row => row.id);
    const expectedIds = (snapshot.expectedWrites as Array<{ id: string }>).map(row => row.id);
    expect(snapshotIds).toHaveLength(1);
    expect(expectedIds).toHaveLength(1);
    await bridge.restoreLocalMutationRecoveryEvidence(owner, recoveryB);

    await preparedJournal();
    const recoveryC = (await exported()).localState.localMutationRecovery!;
    await bridge.restoreLocalMutationRecoveryEvidence(owner, recoveryC);
    const beforeRollback = (await getAllStoreValues<Record<string, unknown>>(queueDb, QUEUE_BACKUP_STORE_NAME))
      .filter(row => row['kind'] === 'local-mutation-inspect');
    const concurrentRows = beforeRollback.filter(row => (
      !snapshotIds.includes(row['id'] as string) && !expectedIds.includes(row['id'] as string)
    ));
    expect(concurrentRows).toHaveLength(1);

    await bridge.restoreLocalMutationRecoveryStoreSnapshot(owner, snapshot);
    const afterRollback = (await getAllStoreValues<Record<string, unknown>>(queueDb, QUEUE_BACKUP_STORE_NAME))
      .filter(row => row['kind'] === 'local-mutation-inspect');
    const expectedPreserved = beforeRollback
      .filter(row => snapshotIds.includes(row['id'] as string) || concurrentRows.some(concurrent => concurrent['id'] === row['id']))
      .sort((left, right) => String(left['id']).localeCompare(String(right['id'])));
    expect(afterRollback.sort((left, right) => String(left['id']).localeCompare(String(right['id']))))
      .toEqual(expectedPreserved);
  });

  it('fails closed without deleting evidence when an expected restore row was rebound before rollback', async () => {
    const bridge = await import('./local-mutation-data-safety-bridge');
    await preparedJournal();
    const recovery = (await exported()).localState.localMutationRecovery!;
    const snapshot = await bridge.captureLocalMutationRecoveryStoreSnapshot(owner, recovery);
    const expectedRow = (snapshot.expectedWrites as Array<Record<string, unknown>>)[0]!;
    const expectedId = expectedRow['id'] as string;
    await bridge.restoreLocalMutationRecoveryEvidence(owner, recovery);

    const reboundRow = {
      ...expectedRow,
      evidence: { originalPayload: 'concurrent rebound bytes' },
    };
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, reboundRow);
    const externalRow = {
      id: `__local-mutation-inspect:${encodeURIComponent(owner)}:external-row`,
      kind: 'local-mutation-inspect',
      schemaVersion: 1,
      ownerUserId: owner,
      evidence: { originalPayload: 'preserve concurrent bytes' },
    };
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, externalRow);

    await expect(bridge.restoreLocalMutationRecoveryStoreSnapshot(owner, snapshot))
      .rejects.toThrow(/changed during rollback/);
    const rows = (await getAllStoreValues<Record<string, unknown>>(queueDb, QUEUE_BACKUP_STORE_NAME))
      .filter(row => row['kind'] === 'local-mutation-inspect');
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row['id'] === expectedId)).toEqual(reboundRow);
    expect(rows.find(row => row['id'] === externalRow.id)).toEqual(externalRow);
  });

  it('rolls back the entire inspect-only import on real transaction abort', async () => {
    await preparedJournal(); const recovery = (await exported()).localState.localMutationRecovery!;
    const bridge = await import('./local-mutation-data-safety-bridge'); const originalPut = FakeObjectStore.prototype.put;
    vi.spyOn(FakeObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      const request = originalPut.call(this, value, key);
      if (value && typeof value === 'object' && 'kind' in value && value.kind === 'local-mutation-inspect') this.transaction.abort();
      return request;
    });
    await expect(bridge.restoreLocalMutationRecoveryEvidence(owner, recovery)).rejects.toBeDefined();
    const rows = await getAllStoreValues<Record<string, unknown>>(queueDb, QUEUE_BACKUP_STORE_NAME);
    expect(rows.some(row => row['kind'] === 'local-mutation-inspect')).toBe(false);
  });
  it('detects same-binding altered evidence before any inspect import is written', async () => {
    await preparedJournal(); const recovery = (await exported()).localState.localMutationRecovery!; const altered = structuredClone(recovery);
    const journal = altered.evidence[0].journal as { entries: Array<{ intent: { actions: Array<{payload:unknown}> } }> };
    journal.entries[0].intent.actions[0].payload = { changed: true };
    const bridge = await import('./local-mutation-data-safety-bridge');
    await expect(bridge.restoreLocalMutationRecoveryEvidence(owner, altered)).rejects.toThrow();
    expect((await bridge.exportLocalMutationRecoveryEvidence(owner))!.evidence).toHaveLength(1);
  });
  it('rejects cross-owner evidence without reinterpreting IDs', async () => {
    await preparedJournal(); const recovery = (await exported()).localState.localMutationRecovery!; const bridge = await import('./local-mutation-data-safety-bridge');
    await expect(bridge.restoreLocalMutationRecoveryEvidence(crypto.randomUUID(), recovery)).rejects.toThrow();
    expect(await bridge.collectLocalMutationRecoveryValidationErrors(recovery, crypto.randomUUID())).not.toEqual([]);
  });
  it('keeps malformed journal bytes exportable but refuses their restoration as valid evidence', async () => {
    await preparedJournal(); const raw = { schemaVersion: 99, originalPayload: 'retain me' };
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, { id: `queue-backup:${owner}`, ownerUserId: owner, actions: [], savedAt: 'saved', localMutationJournal: raw });
    const pkg = await exported(); expect(pkg.localState.localMutationRecovery!.evidence[0].journal).toEqual(raw);
    const bridge = await import('./local-mutation-data-safety-bridge');
    expect(await bridge.collectLocalMutationRecoveryValidationErrors(pkg.localState.localMutationRecovery, owner)).not.toEqual([]);
  });
  it('exports and restores every per-entry historical intent beyond the bounded hot window', async () => {
    const original = await preparedJournal();
    const injector = Injector.create({ providers: [QueueBackupService, { provide: LoggerService, useValue: { category: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }] });
    const queue = runInInjectionContext(injector, () => injector.get(QueueBackupService));
    const ids = [original.action.id];
    for (let index = 0; index < QUEUE_BACKUP_LOCAL_MUTATION_HOT_WINDOW + 5; index += 1) {
      const intent = structuredClone(original.built.intent);
      const action = { ...intent.actions[0], id: crypto.randomUUID(), operationId: crypto.randomUUID() };
      const next = { ...intent, actions: [action], actionIds: [action.id], operationIds: [action.operationId],
        timestamp: index + 100, expectedSnapshot: { candidateId: crypto.randomUUID() } };
      expect((await queue.prepareLocalMutationJournal(owner, next)).status).toBe('prepared'); ids.push(action.id);
    }
    const pkg = await exported();
    const evidence = pkg.localState.localMutationRecovery!.evidence[0];
    const journal = evidence.journal as { entries: Array<{ intent: { actionIds: string[] } }> };
    expect(journal.entries).toHaveLength(ids.length);
    expect(journal.entries.flatMap(entry => entry.intent.actionIds).sort()).toEqual(ids.sort());
    const bridge = await import('./local-mutation-data-safety-bridge');
    expect(await bridge.collectLocalMutationRecoveryValidationErrors(pkg.localState.localMutationRecovery, owner)).toEqual([]);
    await bridge.restoreLocalMutationRecoveryEvidence(owner, pkg.localState.localMutationRecovery);
    const rows = await getAllStoreValues<Record<string, unknown>>(queueDb, QUEUE_BACKUP_STORE_NAME);
    const imported = rows.find(row => row['kind'] === 'local-mutation-inspect');
    expect(imported?.['evidence']).toEqual(evidence);
    expect(await queue.restoreQueue(owner)).toEqual([]);
  }, 10000);

  it('retains corrupt row bytes for forensic export instead of silently dropping them from the full history', async () => {
    const original = await preparedJournal(); const row = queueBackupLocalMutationEntryRow(owner, original.journal.entries[0]);
    const corrupt = { ...row, kind: 'malformed-row', originalPayload: 'retain original raw row' };
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, corrupt);
    const evidence = (await exported()).localState.localMutationRecovery!.evidence[0];
    expect(evidence.sourceJournal?.entryRows).toEqual([corrupt]);
    const bridge = await import('./local-mutation-data-safety-bridge');
    expect(await bridge.collectLocalMutationRecoveryValidationErrors({ schemaVersion: 1, ownerUserId: owner, evidence: [evidence] }, owner)).not.toEqual([]);
  });
  it('rejects divergent row/header evidence even if an attacker recomputes its content hash', async () => {
    const original = await preparedJournal();
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, queueBackupLocalMutationEntryRow(owner, original.journal.entries[0]));
    await putStoreValue(queueDb, QUEUE_BACKUP_STORE_NAME, { id: `queue-backup:${owner}`, ownerUserId: owner, actions: [], savedAt: 'saved', localMutationJournal: boundQueueBackupLocalMutationJournal(original.journal) });
    const recovery = (await exported()).localState.localMutationRecovery!;
    const evidence = recovery.evidence[0];
    const row = evidence.sourceJournal!.entryRows[0] as { entry: { blockedReason: string | null } };
    row.entry.blockedReason = 'forged divergent history';
    const bytes = new TextEncoder().encode(canonicalizePersistedValue({ journal: evidence.journal, snapshotAuthority: evidence.snapshotAuthority, sourceJournal: evidence.sourceJournal }));
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    evidence.binding = `sha256:${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')}`;
    const bridge = await import('./local-mutation-data-safety-bridge');
    expect(await bridge.collectLocalMutationRecoveryValidationErrors(recovery, owner)).not.toEqual([]);
    await expect(bridge.restoreLocalMutationRecoveryEvidence(owner, recovery)).rejects.toThrow();
  });

});
