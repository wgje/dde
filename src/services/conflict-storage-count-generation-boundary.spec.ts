import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { ConflictStorageService } from './conflict-storage.service';
import { LoggerService } from './logger.service';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}

describe('conflict count publication generation',()=>{
  afterEach(()=>vi.restoreAllMocks());
  function harness(){
    const log={debug:vi.fn(),info:vi.fn(),warn:vi.fn(),error:vi.fn()};
    const initial=vi.spyOn(ConflictStorageService.prototype,'refreshConflictCount').mockResolvedValue();
    let owner='owner-a';let generation=0;
    const injector=Injector.create({providers:[ConflictStorageService,
      {provide:AuthService,useValue:{currentUserId:()=>owner,captureAuthIdentityFence:()=>`identity-${generation}`}},
      {provide:LoggerService,useValue:{category:()=>log}}]}) as Injector & { destroy(): void };
    const service=runInInjectionContext(injector,()=>injector.get(ConflictStorageService));
    initial.mockRestore();
    return {service,injector,auth:injector.get(AuthService),setOwner:(value:string)=>{if(owner!==value)generation++;owner=value;}};
  }
  it('does not let an older refresh overwrite the latest count for the same owner',async()=>{
    const {service,injector}=harness();const old=deferred<number>(),latest=deferred<number>();
    vi.spyOn(service,'getConflictCount').mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    try{const first=service.refreshConflictCount();const second=service.refreshConflictCount();
      latest.resolve(0);await second;expect(service.conflictCount()).toBe(0);
      old.resolve(7);await first;expect(service.conflictCount()).toBe(0);
    }finally{injector.destroy();}
  });
  it('does not publish another owner count after switching identity',async()=>{
    const {service,injector,setOwner}=harness();const old=deferred<number>();
    vi.spyOn(service,'getConflictCount').mockReturnValueOnce(old.promise);
    try{const first=service.refreshConflictCount();setOwner('owner-b');old.resolve(7);await first;
      expect(service.conflictCount()).toBe(0);
    }finally{injector.destroy();}
  });
  it('rejects an A-B-A retired identity even when the owner string returns to A',async()=>{
    const {service,injector,setOwner}=harness();const old=deferred<number>();
    vi.spyOn(service,'getConflictCount').mockReturnValueOnce(old.promise);
    try{const first=service.refreshConflictCount();setOwner('owner-b');setOwner('owner-a');old.resolve(9);await first;
      expect(service.conflictCount()).toBe(0);
    }finally{injector.destroy();}
  });

  it('does not publish a count when the captured auth identity is unavailable',async()=>{
    const {service,injector,auth}=harness();
    vi.spyOn(auth,'captureAuthIdentityFence').mockImplementation(()=>{throw new Error('synthetic unavailable fence');});
    vi.spyOn(service,'getConflictCount').mockResolvedValue(7);
    try{await service.refreshConflictCount();expect(service.conflictCount()).toBe(0);}
    finally{injector.destroy();}
  });

});
