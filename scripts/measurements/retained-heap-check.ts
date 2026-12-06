import '@angular/compiler';
import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { LoggerService } from '../../src/services/logger.service';
import { QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME, QueueBackupService, type QueueBackupRecord } from '../../src/services/queue-backup.service';
import type { QueuedAction } from '../../src/services/action-queue.types';
import { SnapshotDurableAuthority } from '../../src/services/offline-snapshot-durable-authority';
import {
  createQueueBackupLocalMutationIntent, createQueueBackupLocalMutationSnapshotMarker,
  type QueueBackupLocalMutationIntentInput,
} from '../../src/services/queue-backup-local-mutation-journal';

(globalThis as any).indexedDB = new IDBFactory();

class TestLogger { category() { return { debug() {}, info() {}, warn() {}, error() {} }; } }

function fixture() {
  const injector = Injector.create({ providers: [QueueBackupService, { provide: LoggerService, useClass: TestLogger }] });
  return runInInjectionContext(injector, () => injector.get(QueueBackupService));
}
function smallEdit(owner: string, projectId: string, index: number): QueueBackupLocalMutationIntentInput {
  const id = crypto.randomUUID(); const operationId = crypto.randomUUID();
  const queued = { id, operationId, type: 'update', entityType: 'project', entityId: projectId,
    payload: { project: { id: projectId, name: `e${index}`, tasks: [], connections: [] }, sourceUserId: owner },
    timestamp: index, retryCount: 0 } as unknown as QueuedAction;
  return { operationIds: [operationId], ownerUserId: owner, projectIds: [projectId], actionIds: [id],
    actions: [queued], touchedEntities: [{ entityType: 'task', entityId: crypto.randomUUID(),
      before: { title: 'a' }, after: { title: `a${index}` }, structuralReceiptBindings: [] }],
    structuralReceiptBindings: [], baseline: `rev-${index}`, timestamp: index,
    expectedSnapshot: { candidateId: crypto.randomUUID() } };
}
const gcNow = async (): Promise<number> => { (globalThis as any).gc?.(); (globalThis as any).gc?.(); await new Promise(r => setTimeout(r, 20)); return Math.round(process.memoryUsage().heapUsed / 1048576); };

async function main() {
  const service = fixture();
  const owner = crypto.randomUUID(); const projectId = crypto.randomUUID();
  const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory, ownerUserId: owner });
  for (let index = 0; index < 1000; index++) {
    const input = smallEdit(owner, projectId, index);
    const built = await createQueueBackupLocalMutationIntent(input);
    const candidateId = input.expectedSnapshot.candidateId;
    const marker = createQueueBackupLocalMutationSnapshotMarker(built.intentIdentity, built.payloadBinding);
    const savedAt = `2026-12-07T00:00:00.${String(index % 1000).padStart(3, '0')}Z`;
    const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: marker });
    const reserved = await authority.reserve({ id: candidateId, ownerUserId: owner, savedAt, payload });
    await authority.commit({ ownerUserId: owner, candidateId });
    const prepared = await service.prepareLocalMutationJournal(owner, input);
    if (prepared.status !== 'prepared') throw new Error('prepare ' + prepared.status);
    const binding = { ownerUserId: owner, candidateId, ordinal: reserved.ordinal,
      intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding };
    const sealed = await service.activateLocalMutationJournal(owner,
      { intentIdentity: built.intentIdentity, payloadBinding: built.payloadBinding },
      binding, await authority.issueLocalMutationProof(binding));
    if (sealed.status !== 'activated') throw new Error('seal ' + sealed.status);
    await service.updateQueueStrictly(owner, () => []);
    if (index % 200 === 0) console.log('HEAP ' + index + ' -> ' + await gcNow() + 'MB');
  }
  console.log('AFTER_GC ' + await gcNow() + 'MB gc=' + typeof (globalThis as any).gc);
  const full = await service.readCompleteLocalMutationJournal(owner);
  console.log('HISTORY ' + (full?.entries.length ?? -1));
  authority.close();
}
main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
