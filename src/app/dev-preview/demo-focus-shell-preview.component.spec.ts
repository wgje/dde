import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach,describe,expect,it,vi } from 'vitest';
import { DemoFocusShellPreviewComponent } from './demo-focus-shell-preview.component';
import { GateOverlayComponent } from '../features/focus/components/gate/gate-overlay.component';
import { FocusSessionTriggerComponent } from '../features/focus/components/focus-session-trigger.component';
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
});
