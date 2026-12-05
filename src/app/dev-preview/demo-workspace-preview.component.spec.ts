import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoWorkspacePreviewComponent } from './demo-workspace-preview.component';
import { DemoWorkspaceMemory } from './demo-workspace-preview.component';
afterEach(() => TestBed.resetTestingModule());
function render(state = 'default') {
  // Vitest transpilation does not emit Angular signal-input flags; mirror AOT metadata.
  const definition = (DemoWorkspacePreviewComponent as unknown as {ɵcmp:{inputs:Record<string,unknown>}}).ɵcmp;
  definition.inputs = {...definition.inputs,state:['state',1,null]};
  TestBed.configureTestingModule({imports:[DemoWorkspacePreviewComponent]});
  const f = TestBed.createComponent(DemoWorkspacePreviewComponent);
  f.componentRef.setInput('state',state); f.detectChanges(); TestBed.flushEffects(); f.detectChanges(); return f;
}
describe('real Demo controls in memory preview', () => {
  it('mounts the real banner and compact catalog immediately', () => {
    const f = render(); expect(f.nativeElement.querySelector('app-demo-banner')).not.toBeNull();
    expect(f.nativeElement.querySelector('[data-testid="demo-preview-launcher"]')).not.toBeNull();
    expect(f.nativeElement.querySelector('[role="dialog"]')).toBeNull();
  });
  it('uses the real reset button without deleting persistent workspace state', () => {
    const f = render(); const remove=vi.spyOn(localStorage,'clear');
    const buttons=[...f.nativeElement.querySelectorAll('button')] as HTMLButtonElement[];
    buttons.find(b=>b.textContent?.trim()==='重置演示')!.click(); f.detectChanges();
    expect(f.nativeElement.textContent).toContain('新演示已就绪，原数据保留');
    expect(remove).not.toHaveBeenCalled(); remove.mockRestore();
  });
  it('dismisses without writing browser storage or contaminating the next visit', () => {
    const storage = vi.spyOn(localStorage,'setItem');
    const f=render();(f.nativeElement.querySelector('[aria-label="关闭提示"]') as HTMLButtonElement).click();f.detectChanges();
    expect(storage).not.toHaveBeenCalled();storage.mockRestore();f.destroy();
    const fresh=TestBed.createComponent(DemoWorkspacePreviewComponent);fresh.detectChanges();
    expect(fresh.nativeElement.querySelector('[aria-label="关闭提示"]')).not.toBeNull();fresh.destroy();
  });

  it('opens a fresh result state without executing reset', () => {
    const f=render('reset-result'); const reset=vi.spyOn(f.debugElement.injector.get(DemoWorkspaceMemory),'reset');
    expect(f.nativeElement.textContent).toContain('新演示已就绪，原数据保留'); expect(reset).not.toHaveBeenCalled();
  });
});
