import { Injector } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import type { DeadLetterItem } from '../../services/action-queue.types';
import { QueueBackupService } from '../../services/queue-backup.service';
import { LoggerService } from '../../services/logger.service';

function originalItem(): DeadLetterItem {
  const taskId = crypto.randomUUID();
  return { action: { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update',
    entityType: 'task', entityId: taskId, payload: { projectId: crypto.randomUUID(), task: {
      id: taskId, title: 'original', content: 'must remain recoverable', parentId: null, stage: 1,
      order: 0, rank: 1, status: 'active', x: 0, y: 0, displayId: '1', createdDate: '2026-12-06T00:00:00.000Z',
    } }, timestamp: 10, localCommittedAt: 10, retryCount: 1, syncState: 'dead_letter' },
    failedAt: '2026-12-06T00:00:01.000Z', reason: 'old failure' };
}
function fixture() {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [QueueBackupService,
    { provide: LoggerService, useValue: { category: () => logger } }] });
  return { injector, backup: injector.get(QueueBackupService) };
}

function destroyFixtureInjector(injector: Injector): void {
  if (!('destroy' in injector) || typeof injector.destroy !== 'function') throw new TypeError('fixture injector is not destroyable');
  injector.destroy();
}

describe('durable dead-letter staging original temporal baseline', () => {
  it('control: a later retry of the exact original action retains its original failure evidence', async () => {
    const { injector, backup } = fixture(); const owner = crypto.randomUUID(); const old = originalItem();
    try {
      expect(await backup.appendDeadLettersStrictly([old], owner)).toEqual([old]);
      const retry = { ...old, reason: 'later failure', failedAt: '2026-12-06T00:00:02.000Z' };
      expect(await backup.appendDeadLettersStrictly([retry], owner)).toEqual([old]);
      expect(await backup.restoreDeadLetters(owner)).toEqual([old]);
    } finally { destroyFixtureInjector(injector); }
  });
  it.each(['timestamp', 'localCommittedAt'] as const)('cannot acknowledge another %s as the old recovery record', async field => {
    const { injector, backup } = fixture(); const owner = crypto.randomUUID(); const old = originalItem();
    try {
      expect(await backup.appendDeadLettersStrictly([old], owner)).toEqual([old]);
      const incoming = { ...old, action: { ...old.action, [field]: 20 } };
      expect(await backup.appendDeadLettersStrictly([incoming], owner)).toBeNull();
      expect(await backup.restoreDeadLetters(owner)).toEqual([old]);
    } finally { destroyFixtureInjector(injector); }
  });
});
