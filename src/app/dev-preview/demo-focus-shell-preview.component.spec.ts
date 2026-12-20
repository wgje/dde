import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach,describe,expect,it,vi } from 'vitest';
import { DemoFocusShellPreviewComponent } from './demo-focus-shell-preview.component';
import { GateOverlayComponent } from '../features/focus/components/gate/gate-overlay.component';
import { StartupGateHandoffReadinessService } from '../../services/startup-gate-handoff-readiness.service';
import { FocusSessionTriggerComponent } from '../features/focus/components/focus-session-trigger.component';
import { LoginModalComponent } from '../shared/modals/login-modal.component';
describe('safe actual Focus shell previews',()=>{
 afterEach(()=>{TestBed.resetTestingModule();vi.restoreAllMocks();});
 async function render(state:string){const def=(GateOverlayComponent as unknown as {ɵcmp:{inputs:Record<string,unknown>}}).ɵcmp;def.inputs={...def.inputs,lockBodyScroll:['lockBodyScroll',0,null]};const previewDef=(DemoFocusShellPreviewComponent as unknown as {ɵcmp:{inputs:Record<string,unknown>;declaredInputs:Record<string,unknown>}}).ɵcmp;previewDef.declaredInputs={...previewDef.declaredInputs,state:'state'};previewDef.inputs={...previewDef.inputs,state:['state',0,null]};await TestBed.configureTestingModule({imports:[DemoFocusShellPreviewComponent]}).compileComponents();const view=TestBed.createComponent(DemoFocusShellPreviewComponent);view.componentRef.setInput('state',state);view.detectChanges();await view.whenStable();view.detectChanges();return view;}
 it('real trigger uses local output without sending global Dock event',async()=>{const dispatch=vi.spyOn(window,'dispatchEvent');const view=await render('trigger');try{expect(view.debugElement.query(By.directive(FocusSessionTriggerComponent))).not.toBeNull();view.nativeElement.querySelector('[data-testid="focus-session-trigger"]').click();view.detectChanges();expect(view.nativeElement.textContent).toContain('已进入虚拟专注模式');expect(dispatch.mock.calls.some(([event])=>event.type==='dock-focus-session-toggle')).toBe(false);}finally{view.destroy();}});
 it('real gate overlay keeps parent page scroll and handles local actions without storage',async()=>{document.body.style.overflow='auto';const write=vi.spyOn(Storage.prototype,'setItem');const view=await render('gate-overlay');try{expect(view.nativeElement.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();expect(view.nativeElement.textContent).toContain('沉积之门');expect(document.body.style.overflow).toBe('auto');view.nativeElement.querySelector('[data-testid="gate-read-button"]').click();view.detectChanges();expect(view.nativeElement.textContent).toContain('虚拟想法已标记已读');view.nativeElement.querySelector('[data-testid="gate-complete-button"]').click();view.detectChanges();expect(view.nativeElement.textContent).toContain('沉积完成');expect(write).not.toHaveBeenCalled();}finally{view.destroy();expect(document.body.style.overflow).toBe('auto');document.body.style.overflow='';}});
 it('completion result directly renders existing gate completion view',async()=>{const view=await render('gate-complete');try{expect(view.nativeElement.textContent).toContain('沉积完成');expect(view.nativeElement.querySelector('[data-testid="gate-overlay"]')).toBeNull();}finally{view.destroy();}});
 it('recovery export before state calls the in-memory exporter once without mutating the gate item',async()=>{const write=vi.spyOn(Storage.prototype,'setItem');const view=await render('gate-recovery-export-before');try{const stub=view.componentInstance.recoveryExport;const before=view.componentInstance.memory.currentEntry();const button=view.nativeElement.querySelector('[data-testid="gate-recovery-export"]');expect(button).not.toBeNull();expect(button.getAttribute('data-exporting')).toBe('false');expect(view.nativeElement.textContent).toContain('导出恢复包');button.click();await view.whenStable();view.detectChanges();expect(stub.calls).toBe(1);expect(view.componentInstance.memory.currentEntry()).toEqual(before);expect(view.nativeElement.textContent).toContain(before.content);expect(button.getAttribute('data-exporting')).toBe('false');expect(write).not.toHaveBeenCalled();}finally{view.destroy();}});
 it('recovery export result mounts read-only and never exports on open',async()=>{const write=vi.spyOn(Storage.prototype,'setItem');const view=await render('gate-recovery-export-result');try{expect(view.componentInstance.recoveryExport.calls).toBe(0);expect(view.nativeElement.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();expect(view.nativeElement.querySelector('[data-testid="gate-recovery-export"]')).not.toBeNull();expect(view.nativeElement.textContent).toContain('恢复包已导出（预览不写入文件）');expect(view.nativeElement.textContent).toContain('把昨天留下的想法整理成今天的一步。');expect(write).not.toHaveBeenCalled();}finally{view.destroy();}});
 it('raw evidence states mount the real Gate and never export on open or mutate the entry',async()=>{
  const write=vi.spyOn(Storage.prototype,'setItem');
  for(const state of ['gate-raw-evidence-before','gate-raw-evidence-result']){
   const view=await render(state);
   try{
    expect(view.debugElement.query(By.directive(GateOverlayComponent))).not.toBeNull();
    const stub=view.componentInstance.recoveryExport;
    expect(stub.rawCalls).toBe(0);
    const entry=view.componentInstance.memory.currentEntry();
    const button=view.nativeElement.querySelector('[data-testid="gate-raw-evidence-export"]');
    expect(button).not.toBeNull();
    if(state==='gate-raw-evidence-result')expect(view.nativeElement.textContent).toContain('仅供检查，不能直接恢复');
    button.click();await view.whenStable();view.detectChanges();
    expect(stub.rawCalls).toBe(1);expect(stub.calls).toBe(0);
    expect(view.componentInstance.memory.currentEntry()).toEqual(entry);
    expect(write).not.toHaveBeenCalled();
   }finally{view.destroy();TestBed.resetTestingModule();}
  }
 });

 it('real Gate export buttons expose bounded feedback without mutating the entry',async()=>{
  const write=vi.spyOn(Storage.prototype,'setItem');
  const network=vi.spyOn(globalThis,'fetch');
  const download=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>undefined);
  const createObjectURL=typeof URL.createObjectURL==='function'?vi.spyOn(URL,'createObjectURL'):null;
  const scenarios=[
   {state:'gate-recovery-export-before',selector:'[data-testid="gate-recovery-export"]',expected:'恢复包已导出（预览不写入文件）'},
   {state:'gate-raw-evidence-before',selector:'[data-testid="gate-raw-evidence-export"]',expected:'原始证据已导出（仅供检查，不能直接恢复）'},
  ] as const;
  for(const scenario of scenarios){
   const view=await render(scenario.state);
   try{
    const stub=view.componentInstance.recoveryExport;
    const entry=view.componentInstance.memory.currentEntry();
    const status=view.nativeElement.querySelector('[role="status"]') as HTMLElement|null;
    const button=view.nativeElement.querySelector(scenario.selector) as HTMLButtonElement|null;
    expect(status).not.toBeNull();
    expect(button).not.toBeNull();
    expect(status!.hidden).toBe(true);
    expect(status!.closest('.focus-shell-preview')).toBeNull();
    expect(getComputedStyle(status!).position).toBe('fixed');
    button!.click();
    expect(stub.exporting()).toBe(true);
    view.detectChanges();
    expect(button!.disabled).toBe(true);
    await view.whenStable();
    view.detectChanges();
    expect(stub.exporting()).toBe(false);
    expect(button!.disabled).toBe(false);
    expect(status!.hidden).toBe(false);
    expect(status!.textContent?.trim()).toBe(scenario.expected);
    expect(view.componentInstance.memory.currentEntry()).toEqual(entry);
    expect(view.nativeElement.textContent).toContain(entry.content);
   }finally{view.destroy();TestBed.resetTestingModule();}
  }
  expect(write).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  expect(createObjectURL?.mock.calls.length??0).toBe(0);
 });

 it('auth modal before state shows the expired login entry and opens a real modal',async()=>{
  const view=await render('gate-auth-modal-before');
  try{
   expect(view.nativeElement.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
   const entry=view.nativeElement.querySelector('[data-testid="gate-login-entry"]') as HTMLButtonElement|null;
   expect(entry).not.toBeNull();
   expect(view.debugElement.query(By.directive(LoginModalComponent))).toBeNull();
   entry!.click(); view.detectChanges(); await view.whenStable(); view.detectChanges();
   expect(view.debugElement.query(By.directive(LoginModalComponent))).not.toBeNull();
   expect(view.componentInstance.memory.openLoginCalls).toBe(1);
   expect(view.componentInstance.memory.currentEntry().content).toContain('把昨天留下的想法');
  }finally{view.destroy();}
 });
 it('auth modal result state mounts the modal directly without logging in',async()=>{
  const view=await render('gate-auth-modal-result');
  try{
   expect(view.nativeElement.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
   expect(view.debugElement.query(By.directive(LoginModalComponent))).not.toBeNull();
   expect(view.componentInstance.memory.openLoginCalls).toBe(0);
   expect(view.componentInstance.memory.loginEvents()).toBe('');
   const modal=view.nativeElement.querySelector('[data-testid="login-modal"]') as HTMLElement;
   expect(modal).not.toBeNull();
   expect(modal.closest('.focus-shell-preview')).toBeNull();
   const layer=view.nativeElement.querySelector('.focus-shell-auth-layer') as HTMLElement;
   expect(layer.parentElement).toBe(view.nativeElement);
   expect(layer.contains(view.nativeElement.querySelector('.focus-shell-preview')!)).toBe(false);
  }finally{view.destroy();}
 });
 it('modal input and cancel leave the gate item and gate state intact',async()=>{
  const view=await render('gate-auth-modal-before');
  try{
   const entry=view.nativeElement.querySelector('[data-testid="gate-login-entry"]') as HTMLButtonElement;
   expect(entry).not.toBeNull();
   entry.click(); view.detectChanges(); await view.whenStable(); view.detectChanges();
   expect(view.nativeElement.querySelector('[data-testid="login-modal"]')).not.toBeNull();
   const before=view.componentInstance.memory.currentEntry();
   const email=view.nativeElement.querySelector('input') as HTMLInputElement|null;
   expect(email).not.toBeNull();
   email!.value='preview@example.test';
   email!.dispatchEvent(new Event('input',{bubbles:true}));
   view.detectChanges();
   expect(view.nativeElement.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
   expect(view.componentInstance.memory.currentEntry()).toEqual(before);
   const cancel=[...view.nativeElement.querySelectorAll('button')].find(button=>button.textContent?.trim()==='取消') as HTMLButtonElement|undefined;
   expect(cancel).toBeTruthy();
   cancel!.click(); view.detectChanges();
   expect(view.nativeElement.querySelector('[data-testid="login-modal"]')).toBeNull();
   expect(view.nativeElement.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
   expect(view.componentInstance.memory.currentEntry()).toEqual(before);
   expect(view.componentInstance.memory.loginEvents()).toBe('');
  }finally{view.destroy();}
 });

 it('real gate fixture reports presentation after its overlay element mounts',async()=>{
  const presentation=vi.spyOn(StartupGateHandoffReadinessService.prototype,'markGatePresented').mockImplementation(()=>{});
  const view=await render('gate-overlay');
  try{
   expect(view.nativeElement.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
   expect(presentation).toHaveBeenCalledTimes(1);
  }finally{presentation.mockRestore();view.destroy();}
 });

});
