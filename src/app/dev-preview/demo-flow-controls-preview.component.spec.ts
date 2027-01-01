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
  it.each(['batch-toolbar','batch-toolbar-mobile','batch-delete','cascade-assign','delete-confirm','link-type','link-action','link-action-parent','link-delete-hint','connection-preview','connection-edit','connection-edit-reclassified','connection-parent','toolbar','toolbar-mobile','toolbar-link'])('mounts actual control %s without external state', async state => {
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
    expect(navigation.classList.contains('gap-0')).toBe(true);
    expect(navigation.classList.contains('gap-2')).toBe(false);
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
  it('emits the selected relation kind from the real link-type dialog', async () => {
    const fixture = await render('link-type');
    const dialog = fixture.debugElement.query(By.directive(FlowLinkTypeDialogComponent));
    const buttons = Array.from(dialog.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>);
    const dependency = buttons.find(button => button.textContent?.trim() === '任务依赖');
    expect(dependency).toBeDefined();
    dependency?.click();
    expect(fixture.componentInstance.memory.message()).toBe('已建立虚拟任务依赖');
    const reference = buttons.find(button => button.textContent?.trim() === '关联引用');
    expect(reference).toBeDefined();
    reference?.click();
    expect(fixture.componentInstance.memory.message()).toBe('已建立虚拟关联引用');
    fixture.destroy();
  });

  it('labels a persisted connection as an association instead of a tree edge', async () => {
    const fixture = await render('link-action');
    try {
      expect(fixture.nativeElement.textContent).toContain('关联');
      expect(fixture.nativeElement.textContent).not.toContain('跨树连接');
      expect(Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
        .some((button) => button.textContent?.trim() === '编辑')).toBe(true);
    } finally { fixture.destroy(); }
  });

  it('opens the real association editor from the menu', async () => {
    const before = await render('link-action');
    const edit = Array.from(before.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(button => button.textContent?.trim() === '编辑');
    edit?.click();
    before.detectChanges();
    expect(before.debugElement.query(By.directive(FlowConnectionEditorComponent))).not.toBeNull();
    expect(before.componentInstance.connection().mode).toBe('edit');
    before.destroy();
  });

  it('renders the association editor result directly', async () => {
    const result = await render('link-action-edit-result');
    expect(result.debugElement.query(By.directive(FlowConnectionEditorComponent))).not.toBeNull();
    expect(result.componentInstance.connection().mode).toBe('edit');
    result.destroy();
  });

  it('keeps the derived hierarchy action separate from a stored connection', async () => {
    const fixture = await render('link-action-parent');
    try {
      expect(fixture.nativeElement.textContent).toContain('父子关系');
      expect(fixture.nativeElement.textContent).toContain('解除');
      expect(fixture.nativeElement.textContent).not.toContain('编辑');
    } finally { fixture.destroy(); }
  });

  it('labels deletion of a persisted connection as removing an association', async () => {
    const fixture = await render('link-delete-hint');
    try {
      expect(fixture.nativeElement.textContent).toContain('删除关联');
    } finally { fixture.destroy(); }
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
    const description = fields[1].querySelector('textarea')!;
    description.focus();
    description.select();
    description.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
    expect(description.selectionEnd).toBeGreaterThan(description.selectionStart);
    description.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(description.selectionStart).toEqual(description.selectionEnd);
    expect(description.isConnected).toBe(true);
    expect(fields.every(field => field.querySelectorAll('.nf-outlined-field-control').length === 1)).toBe(true);
    expect((fields[0].querySelector('input') as HTMLInputElement).value).toBe('方案完成后开始实现');
    expect((fields[1].querySelector('textarea') as HTMLTextAreaElement).value).toBe('这是一条可编辑的虚拟关联。');
    expect(description.getAttribute('rows')).toBe('3');
    expect(Array.from(document.querySelectorAll('style'), style => style.textContent).join('\n')).toContain('min-height: 5.5rem');
    fixture.destroy(); TestBed.resetTestingModule();

    const preview = await render('connection-preview');
    expect(preview.nativeElement.querySelectorAll('app-flow-connection-editor .nf-outlined-field')).toHaveLength(0);
    expect(preview.nativeElement.querySelector('app-flow-connection-editor .flow-connection-content--editing')).toBeNull();
    preview.destroy();
  });


  it('opens an unclassified relation with both classification buttons unselected', async () => {
    const fixture = await render('connection-edit-unclassified');
    expect(fixture.nativeElement.querySelector('app-flow-connection-editor')).not.toBeNull();
    const buttons = Array.from(fixture.nativeElement.querySelectorAll(
      '[data-testid="connection-relation-kind"] button[aria-pressed="false"]',
    ));
    expect(buttons).toHaveLength(2);
    expect(fixture.componentInstance.connection().relationKind).toBeUndefined();
  });

  it('renders the reclassified result state without performing an action', async () => {
    const fixture = await render('connection-edit-reclassified');
    try {
      const pressed = fixture.nativeElement.querySelector('[data-testid="connection-relation-kind"] button[aria-pressed="true"]');
      expect(pressed?.textContent?.trim()).toBe('依赖');
      expect(fixture.componentInstance.memory.message()).toBe('');
    } finally {
      fixture.destroy();
    }
  });

  it('reclassifies an existing association only after an explicit click', async () => {
    const fixture = await render('connection-edit');
    try {
      const editor = fixture.debugElement.query(By.directive(FlowConnectionEditorComponent)).componentInstance as FlowConnectionEditorComponent;
      expect(fixture.componentInstance.connection().relationKind).toBe('reference');

      const dependency = Array.from(
        fixture.nativeElement.querySelectorAll('[data-testid="connection-relation-kind"] button') as NodeListOf<HTMLButtonElement>,
      ).find(button => button.textContent?.trim() === '依赖');
      expect(dependency).toBeDefined();
      dependency!.click();
      editor.exitEditMode();
      fixture.detectChanges();

      expect(fixture.componentInstance.connection().relationKind).toBe('dependency');
      expect(fixture.componentInstance.memory.message()).toBe('虚拟关联已保存');
    } finally {
      fixture.destroy();
    }
  });
});