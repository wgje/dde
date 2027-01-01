import { readFileSync } from 'node:fs';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach,describe,expect,it,vi } from 'vitest';
import { DemoTextListsPreviewComponent } from './demo-text-lists-preview.component';
import { TextUnassignedComponent } from '../features/text/components/text-unassigned.component';
import { TextUnfinishedComponent } from '../features/text/components/text-unfinished.component';
import { MobileTodoDrawerComponent } from '../features/flow/components/mobile-todo-drawer.component';
describe('real text list preview widgets',()=>{
 afterEach(()=>{TestBed.resetTestingModule();vi.restoreAllMocks();});
 async function render(state:string){
  const bindings:Array<[unknown,string[],string[]]>=[
   [TextUnassignedComponent,['isMobile','draggingTaskId'],['taskClick','createUnassigned','dragStart','dragEnd','touchStart','touchMove','touchEnd','touchCancel','openLinkedTask']],
   [TextUnfinishedComponent,['isMobile'],['jumpToTask']],
   [MobileTodoDrawerComponent,['isDropTargetActive','draggingTaskId','hasActiveDragSession'],['centerOnNode','createUnassigned','taskClick','taskDragStart','taskDrop','taskTouchStart','taskTouchMove','taskTouchEnd','taskTouchCancel','swipeToSwitch']],
  ];for(const[type,inputs,outputs]of bindings){const def=(type as {ɵcmp:{inputs:Record<string,unknown>;outputs:Record<string,string>}}).ɵcmp;def.inputs={...def.inputs};def.outputs={...def.outputs};for(const name of inputs)def.inputs[name]=[name,1,null];for(const name of outputs)def.outputs[name]=name;}
  await TestBed.configureTestingModule({imports:[DemoTextListsPreviewComponent]}).compileComponents();const view=TestBed.createComponent(DemoTextListsPreviewComponent);view.componentRef.setInput('state',state);view.detectChanges();await view.whenStable();view.detectChanges();return view;
 }
 it.each(['unassigned','unassigned-mobile','unassigned-edit','unfinished','unfinished-mobile','delete-single','delete-children','mobile-todo','mobile-todo-collapsed'])('renders actual list/dialog branch %s',async state=>{const view=await render(state);try{expect(view.nativeElement.textContent.length).toBeGreaterThan(10);}finally{view.destroy();}});
 it('mobile Flow drawer headers expose contour-bound toggle state without leaking the header press into the title text',async()=>{
  const view=await render('mobile-todo');try{
   const headers=Array.from(view.nativeElement.querySelectorAll('app-mobile-todo-drawer .mobile-todo-header')) as HTMLButtonElement[];
   expect(headers.length).toBe(2);
   expect(new Set(headers.map(header=>header.getAttribute('aria-controls'))).size).toBe(2);
   for(const header of headers){
    expect(header.getAttribute('type')).toBe('button');
    expect(header.getAttribute('aria-expanded')).not.toBeNull();
    const panel=view.nativeElement.querySelector('#'+header.getAttribute('aria-controls')) as HTMLElement;
    expect(panel).not.toBeNull();
    const before=header.getAttribute('aria-expanded');
    header.click();view.detectChanges();
    const after=header.getAttribute('aria-expanded');
    expect(after).not.toBe(before);
    expect(panel).not.toBeNull();
    header.click();view.detectChanges();
    expect(header.getAttribute('aria-expanded')).toBe(before);
   }
  }finally{view.destroy();}
 }); it('mobile Flow collapsed fixture initializes both real drawer sections without invoking toggles',async()=>{
  const view=await render('mobile-todo-collapsed');try{
   const drawer=view.debugElement.query(By.directive(MobileTodoDrawerComponent)).componentInstance as MobileTodoDrawerComponent;
   await Promise.resolve();view.detectChanges();
   expect(drawer.isUnfinishedOpen()).toBe(false);
   expect(drawer.isUnassignedOpen()).toBe(false);
   const headers=Array.from(view.nativeElement.querySelectorAll('app-mobile-todo-drawer .mobile-todo-header')) as HTMLButtonElement[];
   expect(headers.map(header=>header.getAttribute('aria-expanded'))).toEqual(['false','false']);
   expect(view.nativeElement.querySelector('app-mobile-todo-drawer #unassignedPalette')).toBeNull();
  }finally{view.destroy();}
 }); it('real unfinished complete removes an item locally without browser storage',async()=>{const write=vi.spyOn(Storage.prototype,'setItem');const view=await render('unfinished');try{const before=view.componentInstance.memory.task().content;view.nativeElement.querySelector('button[title="点击完成"]').click();view.detectChanges();expect(view.componentInstance.memory.task().content).not.toBe(before);expect(view.componentInstance.memory.task().content).toContain('- [x] 看看');expect(write).not.toHaveBeenCalled();}finally{view.destroy();}});
 it('delete keep-children checkbox and confirmation use real events',async()=>{const view=await render('delete-children');try{const box=view.nativeElement.querySelector('[data-testid="keep-children-checkbox"]');box.dispatchEvent(new Event('change'));view.detectChanges();view.nativeElement.querySelector('[data-testid="confirm-delete-btn"]').click();view.detectChanges();expect(view.nativeElement.textContent).toContain('保留子任务');}finally{view.destroy();}});
 it('real unassigned create event adds visible memory task',async()=>{const view=await render('unassigned');try{const component=view.debugElement.query(By.directive(TextUnassignedComponent)).componentInstance as TextUnassignedComponent;expect(component).toBeTruthy();view.nativeElement.querySelector('[data-testid="add-task-btn"]').click();view.detectChanges();expect(view.nativeElement.textContent).toContain('刚创建的待分配任务');}finally{view.destroy();}});
 it('real unfinished header keeps the existing expand and collapse behavior',async()=>{const view=await render('unfinished');try{const header=view.nativeElement.querySelector('app-text-unfinished header') as HTMLElement;expect(header).toBeTruthy();expect(view.nativeElement.querySelector('button[title="点击完成"]').classList.contains('w-4')).toBe(true);header.click();view.detectChanges();expect(view.nativeElement.querySelector('button[title="点击完成"]')).toBeNull();header.click();view.detectChanges();expect(view.nativeElement.querySelector('button[title="点击完成"]')).toBeTruthy();}finally{view.destroy();}});
 it.each(['unfinished-mobile','unassigned-mobile'])('mobile list %s preserves its original compact spacing',async state=>{const view=await render(state);try{const section=view.nativeElement.querySelector('.text-list-section');expect(section.classList.contains('mx-2')).toBe(true);expect(section.classList.contains('is-touch-layout')).toBe(false);}finally{view.destroy();}});
 it.each(['unfinished','unfinished-mobile','unassigned','unassigned-mobile'])('mounts the shared filled disclosure in %s without a preliminary click',async state=>{const view=await render(state);try{const icon=view.nativeElement.querySelector('.text-pane-disclosure svg');expect(icon?.getAttribute('fill')).toBe('currentColor');expect(icon?.getAttribute('stroke')).toBeNull();if(state.startsWith('unassigned'))expect(view.nativeElement.querySelector('.text-pane-create')?.textContent).toContain('新建');}finally{view.destroy();}});

 it.each(['unfinished','unfinished-mobile','unassigned','unassigned-mobile'])('mounts the original section surface with a shared summary row in %s',async state=>{const view=await render(state);try{expect(view.nativeElement.querySelector('.text-list-heading')).not.toBeNull();expect(view.nativeElement.querySelector('.text-pane-create')?.getAttribute('class')||'').not.toContain('gradient');}finally{view.destroy();}});

 it('paints press feedback on the outer card contour and isolates nested actions',()=>{
  const css=readFileSync('src/app/features/text/components/text-pane-controls.css','utf8');
  expect(css).toContain('-webkit-tap-highlight-color: transparent');
  expect(css).toContain('isolation: isolate');
  expect(css).toContain('inset: -1px');
  expect(css).toContain('border-radius: inherit');
  expect(css).toContain('pointer-events: none');
  expect(css).toContain('.text-list-section .text-list-heading:active { transform: none; }');
  expect(css).toContain('.unfinished-section:has(> .text-list-heading:active):not(:has(.text-pane-create:active))::after');
  expect(css).toContain('.unassigned-section > .text-list-surface:has(> .text-list-heading:active):not(:has(.text-pane-create:active))::after');
  expect(css).not.toContain('.text-list-heading::before');
 });
 it.each([
  ['unassigned','app-text-unassigned .unassigned-section > .text-list-surface > .text-list-heading'],
  ['unfinished','app-text-unfinished .unfinished-section > .text-list-heading'],
 ])('feedback contour selector matches the real %s DOM shape',async(state,selector)=>{
  const view=await render(state);
  try{expect(view.nativeElement.querySelector(selector)).not.toBeNull();}
  finally{view.destroy();}
 });
 it.each(['unfinished','unfinished-mobile','unassigned','unassigned-mobile'])('preserves independent disclosure and child actions in %s',async state=>{
  const view=await render(state);try{
   const header=view.nativeElement.querySelector('.text-list-heading') as HTMLElement;
   expect(header.getAttribute('aria-expanded')).toBe('true');
   header.click();view.detectChanges();expect(header.getAttribute('aria-expanded')).toBe('false');
   header.click();view.detectChanges();expect(header.getAttribute('aria-expanded')).toBe('true');
   const create=view.nativeElement.querySelector('[data-testid="add-task-btn"]') as HTMLButtonElement|null;
   if(create){create.click();view.detectChanges();expect(header.getAttribute('aria-expanded')).toBe('true');expect(view.nativeElement.textContent).toContain('刚创建的待分配任务');}
  }finally{view.destroy();}
 });

 it('real unassigned edit state uses separate rounded outlined title and body fields without a preliminary click',async()=>{
  const view=await render('unassigned-edit');try{
   const titleInput=view.nativeElement.querySelector('[data-testid="task-title-input"]') as HTMLInputElement|null;
   const contentEditor=view.nativeElement.querySelector('[data-testid="task-content-editor"]') as HTMLTextAreaElement|null;
   const titleField=titleInput?.closest('label.nf-outlined-field') as HTMLElement|null;
   const contentField=contentEditor?.closest('label.nf-outlined-field') as HTMLElement|null;
   const editForm=titleField?.closest('.text-unassigned-edit-form') as HTMLElement|null;
   const editCard=titleField?.closest('.text-unassigned-edit-card') as HTMLElement|null;
   expect(editForm).not.toBeNull();
   titleInput!.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', isComposing: true, bubbles: true}));
   titleInput!.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', isComposing: true, bubbles: true}));
   view.detectChanges();
   expect(view.nativeElement.querySelector('.text-unassigned-edit-form')).toBe(editForm);
   expect(editCard).not.toBeNull();
   expect(contentField).not.toBeNull();
   expect(titleField).not.toBe(contentField);
   expect(titleField?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('任务名称');
   expect(contentField?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('任务内容');
   expect(titleInput?.classList.contains('nf-outlined-field-control')).toBe(true);
   expect(contentEditor?.classList.contains('nf-outlined-field-control')).toBe(true);
   expect(view.nativeElement.querySelector('[data-testid="save-task-btn"]')).not.toBeNull();
   const css=readFileSync('src/app/features/text/components/text-unassigned.component.ts','utf8');
   expect(css).toContain('row-gap: 1rem');
   expect(css).toContain('border-radius: var(--nf-field-radius, 8px)');
   expect(css).toContain('--nf-field-surface: #fffdf9');
   expect(css).toContain('--nf-field-surface: #24211f');
   expect(css).toContain('--nf-field-focus: #9d633e');
   expect(css).toContain('--nf-field-focus: #c7ab8b');
   expect(css).toContain('--nf-field-control-height: 2.5rem');
   expect(css).toContain('--nf-field-control-height: 5rem');
   expect(css).toContain('--nf-field-control-height: 2.625rem');
   expect(css).not.toContain('--nf-field-textarea-height: 7.5rem');
  }finally{view.destroy();}
 });

});
