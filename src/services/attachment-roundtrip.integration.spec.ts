import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Injector, runInInjectionContext } from '@angular/core';
import { AttachmentExportService } from './attachment-export.service';
import { AttachmentImportService } from './attachment-import.service';
import { AttachmentImportResumeService } from './attachment-import-resume.service';
import { AttachmentService } from './attachment.service';
import { AuthService } from './auth.service';
import { SupabaseClientService } from './supabase-client.service';
import { TaskOperationAdapterService } from './task-operation-adapter.service';
import { VirusScanService } from './virus-scan.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import type { Project } from '../models';
import { SCAN_STATUS } from '../config/virus-scan.config';

describe('Attachment Export/Import Roundtrip', () => {
  let exportService: AttachmentExportService;
  let importService: AttachmentImportService;
  let resumeService: AttachmentImportResumeService;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  const mockAttachmentService = {
    uploadFile: vi.fn().mockResolvedValue({
      success: true,
      attachment: {
        id: 'att-1',
        name: 'note.txt',
        type: 'document',
        url: 'https://example.com/uploaded-note.txt',
        mimeType: 'text/plain',
        size: 4,
        createdAt: new Date().toISOString(),
      },
    }),
  };

  const mockAuthService = {
    currentUserId: vi.fn(() => 'user-1'),
  };

  const mockSupabase = {
    isConfigured: false,
    client: vi.fn(),
  };

  const mockTaskOpsAdapter = {
    addTaskAttachment: vi.fn(),
    addTaskAttachmentToProject: vi.fn(() => true),
  };

  const mockVirusScan = {
    checkBeforeDownload: vi.fn(() => Promise.resolve({ success: true })),
  };

  const mockLogger = {
    category: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };

  const mockToast = {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    show: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resumeService = new AttachmentImportResumeService();

    const injector = Injector.create({
      providers: [
        { provide: LoggerService, useValue: mockLogger },
        { provide: ToastService, useValue: mockToast },
        { provide: AttachmentService, useValue: mockAttachmentService },
        { provide: AuthService, useValue: mockAuthService },
        { provide: SupabaseClientService, useValue: mockSupabase },
        { provide: TaskOperationAdapterService, useValue: mockTaskOpsAdapter },
        { provide: VirusScanService, useValue: mockVirusScan },
        { provide: AttachmentImportResumeService, useValue: resumeService },
      ],
    });

    exportService = runInInjectionContext(injector, () => new AttachmentExportService());
    importService = runInInjectionContext(injector, () => new AttachmentImportService());

    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      blob: () => Promise.resolve(new Blob(['demo'], { type: 'text/plain' })),
    } as Response);
  });

  afterEach(async () => {
    fetchSpy.mockRestore();
    await resumeService.clearCheckpointsForTests();
  });

  it('应支持 ZIP 导出后再导入并挂载到任务', async () => {
    const sharedAttachment = {
      id: 'att-1',
      type: 'document' as const,
      name: 'note.txt',
      url: 'https://example.com/note.txt',
      mimeType: 'text/plain',
      size: 4,
      createdAt: new Date().toISOString(),
      scanMetadata: {
        fileId: 'scan-file-1',
        fileHash: 'hash-1',
        scanStatus: SCAN_STATUS.CLEAN,
      },
    };
    const project: Project = {
      id: 'project-1',
      name: 'Project',
      description: '',
      createdDate: new Date().toISOString(),
      tasks: [
        {
          id: 'task-1',
          title: 'Task',
          content: '',
          stage: 1,
          parentId: null,
          order: 0,
          rank: 10000,
          status: 'active',
          x: 0,
          y: 0,
          displayId: '1',
          createdDate: new Date().toISOString(),
          attachments: [sharedAttachment],
        },
        {
          id: 'task-2',
          title: 'Task 2',
          content: '',
          stage: 1,
          parentId: null,
          order: 1,
          rank: 20000,
          status: 'active',
          x: 0,
          y: 0,
          displayId: '2',
          createdDate: new Date().toISOString(),
          attachments: [sharedAttachment],
        },
      ],
      connections: [],
    };
    const project2: Project = {
      ...project,
      id: 'project-2',
      tasks: [
        {
          id: 'task-3',
          title: 'Task 3',
          content: '',
          stage: 1,
          parentId: null,
          order: 0,
          rank: 10000,
          status: 'active',
          x: 0,
          y: 0,
          displayId: '1',
          createdDate: new Date().toISOString(),
          attachments: [sharedAttachment],
        },
      ],
    };

    const exportResult = await exportService.exportAttachments([project, project2]);
    expect(exportResult.success).toBe(true);
    expect(exportResult.blob).toBeDefined();
    expect(exportResult.manifest?.attachments[0]?.taskIds).toEqual(['task-1', 'task-2', 'task-3']);
    expect(exportResult.manifest?.attachments[0]?.projectIds).toEqual(['project-1', 'project-1', 'project-2']);

    const zipData = await exportResult.blob!.arrayBuffer();
    const taskMap = new Map([
      ['task-1', [{ id: 'att-1', name: 'note.txt', size: 4, mimeType: 'text/plain' }]],
      ['task-2', [{ id: 'att-1', name: 'note.txt', size: 4, mimeType: 'text/plain' }]],
      ['task-3', [{ id: 'att-1', name: 'note.txt', size: 4, mimeType: 'text/plain' }]],
    ]);

    const extractedItems = await importService.extractAttachmentsFromZip(zipData, taskMap);
    expect(extractedItems.map(({ projectId, taskId }) => ({ projectId, taskId }))).toEqual([
      { projectId: 'project-1', taskId: 'task-1' },
      { projectId: 'project-1', taskId: 'task-2' },
      { projectId: 'project-2', taskId: 'task-3' },
    ]);

    mockAttachmentService.uploadFile.mockResolvedValueOnce({
      success: true,
      attachment: {
        id: 'uploaded-task-1',
        name: 'note.txt',
        type: 'document',
        url: 'https://example.com/uploaded-task-1.txt',
        mimeType: 'text/plain',
        size: 4,
        createdAt: new Date().toISOString(),
      },
    }).mockResolvedValueOnce({
      success: true,
      attachment: {
        id: 'uploaded-task-2',
        name: 'note.txt',
        type: 'document',
        url: 'https://example.com/uploaded-task-2.txt',
        mimeType: 'text/plain',
        size: 4,
        createdAt: new Date().toISOString(),
      },
    }).mockResolvedValueOnce({
      success: true,
      attachment: {
        id: 'uploaded-task-3',
        name: 'note.txt',
        type: 'document',
        url: 'https://example.com/uploaded-task-3.txt',
        mimeType: 'text/plain',
        size: 4,
        createdAt: new Date().toISOString(),
      },
    });

    const importResult = await importService.importAttachments('project-1', extractedItems);
    expect(importResult.success).toBe(true);
    expect(importResult.imported).toBe(3);
    expect(mockAttachmentService.uploadFile).toHaveBeenCalledTimes(3);
    expect(mockAttachmentService.uploadFile.mock.calls.map(([, projectId, taskId]) => ({ projectId, taskId }))).toEqual([
      { projectId: 'project-1', taskId: 'task-1' },
      { projectId: 'project-1', taskId: 'task-2' },
      { projectId: 'project-2', taskId: 'task-3' },
    ]);
    expect(mockTaskOpsAdapter.addTaskAttachmentToProject).toHaveBeenCalledWith(
      'project-1',
      'task-1',
      expect.objectContaining({ id: 'uploaded-task-1' }),
      expect.objectContaining({ operationId: expect.any(String) }),
    );
    expect(mockTaskOpsAdapter.addTaskAttachmentToProject).toHaveBeenCalledWith(
      'project-1',
      'task-2',
      expect.objectContaining({ id: 'uploaded-task-2' }),
      expect.objectContaining({ operationId: expect.any(String) }),
    );
    expect(mockTaskOpsAdapter.addTaskAttachmentToProject).toHaveBeenCalledWith(
      'project-2',
      'task-3',
      expect.objectContaining({ id: 'uploaded-task-3' }),
      expect.objectContaining({ operationId: expect.any(String) }),
    );
  });

  it('导入中断后同 owner 重开应复用检查点并跳过已完成附件', async () => {
    const items = [
      {
        projectId: 'project-1',
        taskId: 'task-1',
        metadata: { id: 'roundtrip-att-1', name: 'one.txt', size: 3, mimeType: 'text/plain' },
        data: new Blob(['one'], { type: 'text/plain' }),
      },
      {
        projectId: 'project-1',
        taskId: 'task-2',
        metadata: { id: 'roundtrip-att-2', name: 'two.txt', size: 3, mimeType: 'text/plain' },
        data: new Blob(['two'], { type: 'text/plain' }),
      },
    ];
    const identity = await resumeService.buildPackageIdentity('project-1', items);
    const expectedTask2OperationId = 'attachment-import:' + identity.packageDigest + ':1:roundtrip-att-2';
    const observedGenerations = new Map<string, Array<string | undefined>>();
    const observedOperationIds = new Map<string, string[]>();
    let failSecondItem = true;
    mockAttachmentService.uploadFile.mockImplementation(async (
      ...args: Parameters<AttachmentService['uploadFile']>
    ) => {
      const [, , taskId, , options] = args;
      const operationId = options?.operationId ?? '';
      observedOperationIds.set(taskId, [...(observedOperationIds.get(taskId) ?? []), operationId]);
      observedGenerations.set(taskId, [...(observedGenerations.get(taskId) ?? []), options?.storageGeneration]);
      if (taskId === 'task-2' && failSecondItem) {
        return { success: false, error: '进程中断' };
      }
      return {
        success: true,
        attachment: {
          id: 'uploaded-' + taskId,
          name: taskId + '.txt',
          type: 'document',
          url: 'pending://' + taskId,
          mimeType: 'text/plain',
          size: 3,
          createdAt: new Date().toISOString(),
        },
        queuedUpload: {
          actionId: 'action-' + taskId,
          ownerUserId: 'user-1',
          blobKey: 'uploaded-' + taskId,
          operationId,
        },
      };
    });

    const first = await importService.importAttachments('project-1', items);
    expect(first.success).toBe(false);
    expect(first.imported).toBe(1);

    const checkpoint = await resumeService.readCheckpoint('user-1', 'project-1', identity.packageDigest);
    expect(checkpoint?.items.map(item => item.status)).toEqual(['completed', 'failed']);
    expect(checkpoint?.items[1].storageGeneration).toBe(observedGenerations.get('task-2')?.[0]);
    expect(checkpoint?.items[1].storageGeneration).toBeTruthy();

    failSecondItem = false;
    const callsBeforeResume = mockAttachmentService.uploadFile.mock.calls.length;
    const resumed = await importService.importAttachments('project-1', items);

    expect(resumed.success).toBe(true);
    expect(resumed.imported).toBe(2);
    expect(mockAttachmentService.uploadFile.mock.calls.length - callsBeforeResume).toBe(1);
    expect(new Set(observedGenerations.get('task-2')).size).toBe(1);
    expect(observedOperationIds.get('task-2')).toEqual([`${expectedTask2OperationId}:${checkpoint?.items[1].storageGeneration}`, `${expectedTask2OperationId}:${checkpoint?.items[1].storageGeneration}`]);
    expect(await resumeService.readCheckpoint('user-1', 'project-1', identity.packageDigest)).toBeNull();
  });
});
