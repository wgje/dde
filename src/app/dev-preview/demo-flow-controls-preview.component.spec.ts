import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { By } from '@angular/platform-browser';
import { DemoFlowControlsPreviewComponent } from './demo-flow-controls-preview.component';
import { FlowCascadeAssignDialogComponent } from '../features/flow/components/flow-cascade-assign-dialog.component';
import { FlowBatchDeleteDialogComponent } from '../features/flow/components/flow-batch-delete-dialog.component';
import { FlowDeleteConfirmComponent } from '../features/flow/components/flow-delete-confirm.component';
import { FlowLinkTypeDialogComponent } from '../features/flow/components/flow-link-type-dialog.component';
import { FlowLinkActionMenuComponent } from '../features/flow/components/flow-link-action-menu.component';
import { FlowLinkDeleteHintComponent } from '../features/flow/components/flow-link-delete-hint.component';
import { FlowConnectionEditorComponent } from '../features/flow/components/flow-connection-editor.component';
import { FlowToolbarComponent } from '../features/flow/components/flow-toolbar.component';

describe('DemoFlowControlsPreviewComponent real safe controls', () => {
  afterEach(() => { vi.restoreAllMocks(); TestBed.resetTestingModule(); });
  async function render(state: string) {
    const bindings: Array<[unknown, string[], string[]]> = [
      [FlowCascadeAssignDialogComponent, ['data'], ['confirm','cancel']],
      [FlowBatchDeleteDialogComponent, ['data','isMobile','pending'], ['confirm','cancel']],
      [FlowDeleteConfirmComponent, ['task','keepChildren','hasChildren','isMobile','pending'], ['cancel','confirm','keepChildrenChange']],
      [FlowLinkTypeDialogComponent, ['data'], ['cancel','parentChildLink','crossTreeLink']],
      [FlowLinkActionMenuComponent, ['menu'], ['edit','view','deleteLink','cancel']],
      [FlowLinkDeleteHintComponent, ['hint'], ['confirm','cancel']],
      [FlowConnectionEditorComponent, ['data','position','readOnly','connectionTasks'], ['close','save','modeChange','delete','positionChange','dragStart','openTask']],
      [FlowToolbarComponent, ['isLinkMode','isPaletteOpen','linkSourceTask','isResizingDrawer','drawerHeightVh','isSelectMode','relationDisplayMode','saveToCloudCallback'], ['zoomIn','zoomOut','autoLayout','toggleLinkMode','cancelLinkMode','toggleSidebar','goBackToText','exportPng','exportSvg','exportStrategicReview','saveToCloud','toggleSelectMode','toggleRelationDisplayMode']],
    ];
    for (const [type, inputs, outputs] of bindings) {
      const def = (type as { ɵcmp: { inputs: Record<string,unknown>; outputs: Record<string,string> } }).ɵcmp;
      def.inputs = { ...def.inputs }; def.outputs = { ...def.outputs };
      for (const name of inputs) def.inputs[name] = [name, 1, null];
      for (const name of outputs) def.outputs[name] = name;
    }
    await TestBed.configureTestingModule({ imports: [DemoFlowControlsPreviewComponent] }).compileComponents();
    const fixture = TestBed.createComponent(DemoFlowControlsPreviewComponent);
    fixture.componentRef.setInput('state', state);
    fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
    return fixture;
  }
  it.each(['batch-toolbar','batch-toolbar-mobile','batch-delete','cascade-assign','delete-confirm','link-type','link-action','link-action-parent','link-delete-hint','connection-preview','connection-edit','connection-parent','toolbar','toolbar-mobile','toolbar-link'])('mounts actual control %s without external state', async state => {
    const read = vi.spyOn(Storage.prototype, 'getItem'); const write = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render(state);
    expect(fixture.nativeElement.querySelector('.control-preview').children.length).toBeGreaterThan(0);
    expect(read).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    fixture.destroy();
  });
  it('batch deletion result dismisses its actual confirmation and fresh fixtures restore it', async () => {
    const fixture = await render('batch-delete');
    const modal = fixture.debugElement.query(By.directive(FlowBatchDeleteDialogComponent));
    expect(modal).not.toBeNull();
    const button = Array.from(fixture.nativeElement.querySelectorAll('app-flow-batch-delete-dialog button')).find(node => (node as HTMLElement).textContent?.trim() === '确认删除') as HTMLButtonElement;
    button.click(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-flow-batch-delete-dialog .fixed')).toBeNull();
    fixture.destroy(); TestBed.resetTestingModule();
    const result = await render('batch-delete-result');
    expect(result.nativeElement.querySelector('app-flow-batch-delete-dialog .fixed')).toBeNull();
    expect(result.nativeElement.textContent).toContain('已删除虚拟任务');
    result.destroy(); TestBed.resetTestingModule();
    const fresh = await render('batch-delete');
    expect(fresh.nativeElement.querySelector('app-flow-batch-delete-dialog .fixed')).not.toBeNull();
    fresh.destroy();
  });
  it('mounts reachable mobile navigation without a fixed-height estimate', async () => {
    const fixture = await render('toolbar-mobile');
    const navigation = fixture.nativeElement.querySelector('[data-testid="flow-mobile-navigation"]');
    expect(navigation).not.toBeNull();
    expect(navigation.parentElement.style.top).not.toContain('vh');
    expect(navigation.parentElement.classList.contains('top-2')).toBe(true);
    const menu = navigation.querySelector('[title="打开项目列表"]') as HTMLButtonElement;
    menu.click(); fixture.detectChanges();
    fixture.destroy();
  });
  it('keeps the original compact navigation face inside a separate mobile touch target', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('toolbar-mobile');
    try {
      const navigation = fixture.nativeElement.querySelector('[data-testid="flow-mobile-navigation"]') as HTMLElement;
      const buttons = Array.from(navigation.querySelectorAll('button'));
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        const face = button.querySelector('.flow-mobile-nav-face');
        expect(face, 'the small visible face must not be the enlarged touch target').not.toBeNull();
        expect(face?.classList.contains('p-1.5')).toBe(true);
        expect(face?.classList.contains('min-h-11')).toBe(false);
        expect(button.classList.contains('theme-toolbar-btn')).toBe(false);
        expect(button.classList.contains('flow-mobile-nav-hit')).toBe(true);
        expect(button.getAttribute('type')).toBe('button');
      }
      expect(buttons[1].textContent?.trim()).toBe('文本');
      buttons[0].click(); fixture.detectChanges();
      expect(fixture.componentInstance.memory.message()).toBe('已切换虚拟侧栏');
      buttons[1].click(); fixture.detectChanges();
      expect(fixture.componentInstance.memory.message()).toBe('返回虚拟文本视图');
      expect(network).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    } finally { fixture.destroy(); }
  });
  it('clears a virtual multiple selection with the real toolbar button', async () => {
    const fixture = await render('batch-toolbar');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button')).find(button => (button as HTMLElement).textContent?.includes('取消选择')) as HTMLButtonElement;
    button.click(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.selectionCount()).toBe(0);
    fixture.destroy();
  });
  it('keeps connection edits in memory and initializes another preview freshly', async () => {
    const fixture = await render('connection-edit');
    const editor = fixture.debugElement.query(By.directive(FlowConnectionEditorComponent)).componentInstance as FlowConnectionEditorComponent;
    editor.save.emit({sourceId:fixture.componentInstance.source.id,targetId:fixture.componentInstance.target.id,title:'新标题',description:'新说明'});
    fixture.detectChanges();
    expect(fixture.componentInstance.connection().title).toBe('新标题');
    const next = TestBed.createComponent(DemoFlowControlsPreviewComponent);
    expect(next.componentInstance.connection().title).not.toBe('新标题');
    fixture.destroy(); next.destroy();
  });
  it('renders connection editing with outlined fields and leaves preview mode free of editor chrome', async () => {
    const fixture = await render('connection-edit');
    const connection = fixture.nativeElement.querySelector('app-flow-connection-editor') as HTMLElement;
    expect(connection.querySelector('.flow-connection-card')).not.toBeNull();
    expect(connection.querySelector('.flow-connection-header')).not.toBeNull();
    expect(connection.querySelector('.flow-connection-content--editing')).not.toBeNull();
    const fields = Array.from(connection.querySelectorAll('label.nf-outlined-field'));
    expect(fields).toHaveLength(2);
    expect(fields[0].classList.contains('flow-connection-title-field')).toBe(true);
    expect(fields[1].classList.contains('flow-connection-description-field')).toBe(true);
    expect(fields[0].parentElement?.classList.contains('flow-connection-fields')).toBe(true);
    expect(fields[1].parentElement?.classList.contains('flow-connection-fields')).toBe(true);
    expect(fields.map(field => field.querySelector('.nf-outlined-field-label')?.textContent?.trim())).toEqual([
      '标题（外显）',
      '描述（悬停显示）',
    ]);
    expect(fields.every(field => field.classList.contains('nf-outlined-field--compact'))).toBe(true);
    expect(fields.every(field => field.querySelectorAll('.nf-outlined-field-control').length === 1)).toBe(true);
    expect((fields[0].querySelector('input') as HTMLInputElement).value).toBe('方案完成后开始实现');
    expect((fields[1].querySelector('textarea') as HTMLTextAreaElement).value).toBe('这是一条可编辑的虚拟关联。');
    expect((fields[1].querySelector('textarea') as HTMLTextAreaElement).style.minHeight).toBe('48px');
    fixture.destroy(); TestBed.resetTestingModule();

    const preview = await render('connection-preview');
    expect(preview.nativeElement.querySelectorAll('app-flow-connection-editor .nf-outlined-field')).toHaveLength(0);
    expect(preview.nativeElement.querySelector('app-flow-connection-editor .flow-connection-content--editing')).toBeNull();
    preview.destroy();
  });

});