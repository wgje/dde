import { describe, expect, it } from 'vitest';
import type { Project, TaskStructureRecoveryReceipt } from '../models';
import type { ExportTask } from './export.service';
import { sanitizeProjectForExport } from './export-build.utils';
import { convertExportTaskToTask } from './import-task-conversion.helpers';
import { planTaskStructureRecovery } from './task-structure-recovery';
import { sanitizeTask } from '../utils/validation';

describe('convertExportTaskToTask', () => {
  const now = '2026-06-09T00:00:00.000Z';

  function createExportTask(overrides: Partial<ExportTask> = {}): ExportTask {
    return {
      id: 'task-1',
      title: 'Imported task',
      content: '',
      stage: 0,
      parentId: null,
      order: 0,
      rank: 10000,
      status: 'active',
      x: 0,
      y: 0,
      displayId: '1',
      createdAt: '2026-06-08T00:00:00.000Z',
      ...overrides,
    };
  }

  it('preserves a local structure token and maps receipt post tokens with IDs', () => {
    const token = crypto.randomUUID();
    const childToken = crypto.randomUUID();
    const restored = convertExportTaskToTask(createExportTask({
      structureToken: token,
      deletedAt: now,
      deletedMeta: {
        parentId: null, stage: 1, order: 0, rank: 10000, x: 0, y: 0,
        structureRecovery: {
          version: 1, operationId: crypto.randomUUID(), kind: 'keep-children-recovery',
          ownerUserId: crypto.randomUUID(), projectId: 'p', projectGeneration: 0,
          deletedTaskId: 'task-1', createdAt: now, tasks: [], connections: [],
          witness: { taskIds: ['child'], auditUpdatedAt: { child: now }, postStructureTokens: { child: childToken } },
        },
      },
    }));
    expect(restored.structureToken).toBe(token);
    expect(restored.deletedMeta?.structureRecovery?.witness.postStructureTokens).toEqual({ child: childToken });
  });

  it('preserves exact object identity when restoring exported metadata', () => {
    const restored = convertExportTaskToTask(createExportTask({ attachments: [{
      id: 'same-attachment', name: 'file.txt', size: 2, mimeType: 'text/plain',
      storageGeneration: '11111111-1111-4111-8111-111111111111', deletedAt: '2026-06-08T00:00:00.000Z',
    }] }));
    expect(restored.attachments?.[0]).toMatchObject({ id: 'same-attachment',
      storageGeneration: '11111111-1111-4111-8111-111111111111', deletedAt: '2026-06-08T00:00:00.000Z' });
  });

  it('maps task and parent ids while preserving completed timestamp fallback', () => {
    const idMap = new Map([
      ['task-1', 'new-task-1'],
      ['parent-1', 'new-parent-1'],
    ]);
    const task = convertExportTaskToTask(
      createExportTask({
        parentId: 'parent-1',
        status: 'completed',
        updatedAt: '2026-06-08T01:00:00.000Z',
      }),
      { idMap, now }
    );

    expect(task).toEqual(expect.objectContaining({
      id: 'new-task-1',
      parentId: 'new-parent-1',
      completedAt: '2026-06-08T01:00:00.000Z',
      updatedAt: now,
    }));
  });

  it('normalizes planning fields, parking metadata, and attachment metadata', () => {
    const futureReminder = {
      reminderAt: '2026-06-10T00:00:00.000Z',
      snoozeCount: 0,
      maxSnoozeCount: 3,
    };
    const expiredReminder = {
      reminderAt: '2026-06-08T00:00:00.000Z',
      snoozeCount: 0,
      maxSnoozeCount: 3,
    };

    const taskWithFutureReminder = convertExportTaskToTask(
      createExportTask({
        expected_minutes: 30,
        cognitive_load: 'high',
        wait_minutes: 5,
        parkingMeta: {
          state: 'parked',
          parkedAt: '2026-06-08T02:00:00.000Z',
          lastVisitedAt: '2026-06-08T03:00:00.000Z',
          contextSnapshot: {
            savedAt: '2026-06-08T03:00:00.000Z',
            contentHash: 'hash',
            viewMode: 'text',
            cursorPosition: null,
            scrollAnchor: null,
            structuralAnchor: null,
            flowViewport: null,
          },
          reminder: futureReminder,
          pinned: false,
        },
        attachments: [{
          id: 'attachment-1',
          name: 'doc.pdf',
          size: 10,
          mimeType: 'application/pdf',
          url: 'https://example.com/doc.pdf',
          createdAt: '2026-06-08T04:00:00.000Z',
        }],
      }),
      { now }
    );

    expect(taskWithFutureReminder).toEqual(expect.objectContaining({
      expected_minutes: 30,
      cognitive_load: 'high',
      wait_minutes: 5,
      parkingMeta: expect.objectContaining({
        lastVisitedAt: now,
        contextSnapshot: null,
        reminder: futureReminder,
      }),
      attachments: [{
        id: 'attachment-1',
        name: 'doc.pdf',
        size: 10,
        mimeType: 'application/pdf',
        type: 'document',
        url: '',
        thumbnailUrl: undefined,
        createdAt: '2026-06-08T04:00:00.000Z',
      }],
    }));

    const taskWithExpiredReminder = convertExportTaskToTask(
      createExportTask({
        expected_minutes: 'invalid' as unknown as number,
        cognitive_load: 'medium' as unknown as 'high',
        wait_minutes: null,
        parkingMeta: {
          state: 'parked',
          parkedAt: '2026-06-08T02:00:00.000Z',
          lastVisitedAt: null,
          contextSnapshot: null,
          reminder: expiredReminder,
          pinned: false,
        },
      }),
      { now }
    );

    expect(taskWithExpiredReminder).toEqual(expect.objectContaining({
      expected_minutes: null,
      cognitive_load: null,
      wait_minutes: null,
      parkingMeta: expect.objectContaining({
        lastVisitedAt: now,
        reminder: null,
      }),
    }));
  });

  it('keeps remapped import receipt evidence on its original identity and marks it non-restorable', () => {
    const idMap = new Map([
      ['task-1', 'new-task-1'],
      ['parent-1', 'new-parent-1'],
      ['child-1', 'new-child-1'],
      ['root-1', 'new-root-1'],
      ['connection-1', 'new-connection-1'],
    ]);
    const deletedConnections = [{
      id: 'deleted-connection', source: 'parent-1', target: 'child-1', title: 'legacy',
    }];
    const task = convertExportTaskToTask(createExportTask({
      parentId: 'parent-1',
      deletedAt: '2026-06-08T00:00:00.000Z',
      deletedMeta: {
        parentId: 'root-1', stage: 2, order: 4, rank: 500, x: 6, y: 7,
        structureRecovery: {"version":1,"operationId":"operation-1","kind":"keep-children-recovery","ownerUserId":"owner-1","projectId":"project-1","projectGeneration":2,"deletedTaskId":"parent-1","createdAt":"2026-06-08T00:00:00.000Z","tasks":[{"taskId":"child-1","fields":{"parentId":{"before":"parent-1","after":"root-1"},"stage":{"before":3,"after":2},"order":{"before":4,"after":4},"rank":{"before":500,"after":500},"x":{"before":6,"after":6},"y":{"before":7,"after":7},"displayId":{"before":"3,a","after":"2,a"}}}],"connections":[{"id":"connection-1","source":"parent-1","target":"child-1"}],"witness":{"auditUpdatedAt":{"child-1":"2026-06-08T00:00:00.000Z"},"taskIds":["child-1"]}},
      },
      deletedConnections,
    }), { idMap, now });

    expect(task.parentId).toBe('new-parent-1');
    expect(task.deletedConnections).toEqual([{ ...deletedConnections[0], id: 'deleted-connection',
      source: 'new-parent-1', target: 'new-child-1' }]);
    expect(task.deletedMeta).toEqual(expect.objectContaining({
      parentId: 'new-root-1', stage: 2, order: 4, rank: 500, x: 6, y: 7,
      structureRecovery: expect.objectContaining({
        ownerUserId: 'owner-1', projectId: 'project-1', deletedTaskId: 'parent-1',
        tasks: [expect.objectContaining({ taskId: 'child-1', fields: expect.objectContaining({
          parentId: { before: 'parent-1', after: 'root-1' },
        }) })],
        connections: [{ id: 'connection-1', source: 'parent-1', target: 'child-1' }],
        witness: expect.objectContaining({
          auditUpdatedAt: { 'child-1': '2026-06-08T00:00:00.000Z' },
          taskIds: ['child-1'],
        }),
      }),
    }));
    expect(task.deletedMeta?.structureRecovery?.witness.importDisposition).toBe('identity-remapped');
    expect(task.deletedMeta?.structureRecovery?.witness.structuralRevision).toBeUndefined();
    const sanitized = sanitizeTask(task);
    expect(sanitized.deletedMeta?.structureRecovery?.witness.importDisposition).toBe('identity-remapped');
    const copiedProject = { id: 'copied-project', tasks: [sanitized], connections: [] } as unknown as Project;
    const exportedCopy = sanitizeProjectForExport(copiedProject, () => []).tasks[0];
    const reimported = convertExportTaskToTask(exportedCopy, { now });
    expect(reimported.deletedMeta?.structureRecovery).toEqual(sanitized.deletedMeta?.structureRecovery);
    const plan = planTaskStructureRecovery(
      { id: 'project-1', tasks: [], connections: [] } as unknown as Project,
      sanitized.deletedMeta!.structureRecovery!
    );
    expect(plan.ok).toBe(false);
  });

  it('round-trips parking recovery pairs and connection semantics without changing identity', () => {
    const receipt: TaskStructureRecoveryReceipt = {
      version: 1, operationId: 'operation-preserved', kind: 'keep-children-recovery',
      ownerUserId: 'owner-1', projectId: 'project-1', projectGeneration: 2,
      deletedTaskId: 'parent-1', createdAt: '2026-06-08T00:00:00.000Z',
      tasks: [{
        taskId: 'child-1',
        fields: {
          parentId: { before: 'parent-1', after: 'root-1' },
          stage: { before: 3, after: 2 }, order: { before: 4, after: 4 },
          rank: { before: 500, after: 500 }, x: { before: 6, after: 6 }, y: { before: 7, after: 7 },
          displayId: { before: '3,a', after: '2,a' },
          parkingMeta: { before: { bucket: 'later', parkedAt: '2026-06-08T00:00:00.000Z' }, after: null },
        },
      }],
      connections: [{
        id: 'connection-1', source: 'parent-1', target: 'child-1',
        relationKind: 'dependency', identityVersion: 2,
      }],
      witness: { auditUpdatedAt: { 'child-1': null }, taskIds: ['child-1'], changeCounts: { tasks: 1, connections: 1 } },
    };
    const task = convertExportTaskToTask(createExportTask({
      deletedAt: '2026-06-08T00:00:00.000Z',
      deletedMeta: { parentId: null, stage: 1, order: 0, rank: 10000, x: 0, y: 0, structureRecovery: receipt },
    }), { now });

    expect(task.deletedMeta?.structureRecovery?.tasks[0].fields.parkingMeta).toEqual(
      receipt.tasks[0].fields.parkingMeta,
    );
    expect(task.deletedMeta?.structureRecovery?.connections).toEqual(receipt.connections);
    expect(task.deletedMeta?.structureRecovery?.witness.structuralRevision).toBeUndefined();
    const sanitized = sanitizeTask(task);
    expect(sanitized.deletedMeta?.structureRecovery?.tasks[0].fields.parkingMeta).toEqual(
      receipt.tasks[0].fields.parkingMeta,
    );
    expect(sanitized.deletedMeta?.structureRecovery?.connections).toEqual(receipt.connections);
  });
  it('preserves a malformed receipt for export without authorizing legacy recovery', () => {
    const task = convertExportTaskToTask(createExportTask({
      deletedAt: '2026-06-08T00:00:00.000Z',
      deletedMeta: {
        parentId: 'parent-1', stage: 2, order: 4, rank: 500, x: 6, y: 7,
        structureRecovery: { ...{"version":1,"operationId":"operation-1","kind":"keep-children-recovery","ownerUserId":"owner-1","projectId":"project-1","projectGeneration":2,"deletedTaskId":"parent-1","createdAt":"2026-06-08T00:00:00.000Z","tasks":[{"taskId":"child-1","fields":{"parentId":{"before":"parent-1","after":"root-1"},"stage":{"before":3,"after":2},"order":{"before":4,"after":4},"rank":{"before":500,"after":500},"x":{"before":6,"after":6},"y":{"before":7,"after":7},"displayId":{"before":"3,a","after":"2,a"}}}],"connections":[{"id":"connection-1","source":"parent-1","target":"child-1"}],"witness":{"auditUpdatedAt":{"child-1":"2026-06-08T00:00:00.000Z"},"taskIds":["child-1"]}}, tasks: [{ taskId: 'child-1', fields: {} }] },
      } as unknown as ExportTask['deletedMeta'],
    }), { now });

    expect(task.deletedMeta).toEqual(expect.objectContaining({
      parentId: 'parent-1', stage: 2, order: 4, rank: 500, x: 6, y: 7,
    }));
    expect(task.deletedMeta?.structureRecovery).toBeUndefined();
    const evidence = task.deletedMeta?.unverifiedStructureRecovery;
    expect(evidence).toMatchObject({ operationId: 'operation-1', tasks: [{ taskId: 'child-1', fields: {} }] });
    const project = { id: 'imported-project', tasks: [sanitizeTask(task)], connections: [] } as unknown as Project;
    const exported = sanitizeProjectForExport(project, () => []).tasks[0];
    const reimported = convertExportTaskToTask(exported, { now });
    expect(reimported.deletedMeta?.unverifiedStructureRecovery).toEqual(evidence);
  });

  it('preserves exported task attention metadata on import', () => {
    const attentionMeta: ExportTask['attentionMeta'] = {
      items: [{
        id: 'attention-1',
        text: '需要确认验收口径',
        level: 'warning',
        done: false,
        createdAt: '2026-06-08T05:00:00.000Z',
        updatedAt: '2026-06-08T05:00:00.000Z',
      }],
      pinned: true,
      updatedAt: '2026-06-08T05:00:00.000Z',
    };

    const task = convertExportTaskToTask(createExportTask({ attentionMeta }), { now });

    expect(task.attentionMeta).toEqual(attentionMeta);
  });
});
