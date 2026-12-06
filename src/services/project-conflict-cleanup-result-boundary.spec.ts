import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProject, createProjectOperationServiceSpecContext } from './project-operation.test-harness';

describe('public conflict resolution cleanup result boundary',()=>{
  afterEach(()=>vi.restoreAllMocks());
  it.each(['false','throw'] as const)('does not report resolution complete after cleanup %s',async failureMode=>{
    const ctx=createProjectOperationServiceSpecContext();
    const id=crypto.randomUUID();const local=createProject({id,version:1}),remote=createProject({id,version:2});
    const conflict={projectId:id,ownerUserId:'local-user',localProject:local,remoteProject:remote,
      localVersion:1,remoteVersion:2,conflictedAt:'2026-12-06T00:00:00Z',remoteSnapshotFresh:true};
    ctx.mockProjectState.getProjectWithCurrentData.mockReturnValue(local);
    ctx.mockConflictStorage.getConflict.mockResolvedValue(conflict);
    if(failureMode==='throw')ctx.mockConflictStorage.deleteConflict.mockRejectedValue(new Error('synthetic transaction abort'));
    else ctx.mockConflictStorage.deleteConflict.mockResolvedValue(false);
    ctx.mockSyncCoordinator.resolveConflict.mockResolvedValue({ok:true,value:remote});
    ctx.mockSyncCoordinator.conflictData.mockReturnValue({projectId:id,local,remote,conflictedAt:conflict.conflictedAt});
    const result=await ctx.service.resolveConflict(id,'remote');
    expect(ctx.mockConflictStorage.deleteConflict).toHaveBeenCalled();
    expect(result,'failed durable cleanup is not a completed user action').toBe(false);
    expect(ctx.mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
  });
});
