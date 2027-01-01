import { TestBed } from '@angular/core/testing';
import { afterEach,describe,expect,it,vi } from 'vitest';
import { DemoControlsPreviewComponent } from './demo-controls-preview.component';
import { DeleteConfirmModalComponent } from '../shared/modals/delete-confirm-modal.component';
describe('shared real controls preview',()=>{
 it.each([
  ['login-ready', 2], ['signup-ready', 3], ['reset-email', 1], ['reset-password', 2],
 ])('mounts labelled outlined account fields for %s', async (state, count) => {
  const network = vi.spyOn(globalThis, 'fetch');
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const view = await render(state);
  try {
   const fields = view.nativeElement.querySelectorAll('.nf-outlined-field');
   expect(fields).toHaveLength(count);
   for (const field of fields) {
    expect(field.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBeTruthy();
    expect(field.querySelector('input.nf-outlined-field-control')).toBeTruthy();
   }
   expect(network).not.toHaveBeenCalled();
   expect(write).not.toHaveBeenCalled();
  } finally { view.destroy(); }
 });
 afterEach(()=>{TestBed.resetTestingModule();vi.restoreAllMocks();});
 async function render(state:string){
  const def=(DeleteConfirmModalComponent as unknown as {ɵcmp:{inputs:Record<string,unknown>}}).ɵcmp;def.inputs={...def.inputs};
  for(const name of ['title','message','itemName','warning'])def.inputs[name]=[name,1,null];
  await TestBed.configureTestingModule({imports:[DemoControlsPreviewComponent]}).compileComponents();
  const view=TestBed.createComponent(DemoControlsPreviewComponent);view.componentRef.setInput('state',state);view.detectChanges();await view.whenStable();view.detectChanges();return view;
 }
 it('one login confirmation removes the actual dialog and leaves no interaction overlay',async()=>{
  const network=vi.spyOn(globalThis,'fetch');const write=vi.spyOn(Storage.prototype,'setItem');
  const view=await render('login-ready');try{
   expect(view.nativeElement.querySelector('[role=dialog]')).toBeTruthy();
   view.nativeElement.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
   view.detectChanges();await view.whenStable();view.detectChanges();
   expect(view.nativeElement.querySelector('app-login-modal')).toBeNull();
   expect(view.nativeElement.querySelector('[role=dialog]')).toBeNull();
   expect(view.nativeElement.textContent).toContain('登录已完成');
   expect(network).not.toHaveBeenCalled();expect(write).not.toHaveBeenCalled();
  }finally{view.destroy();}
 });
 it('direct result state performs no login and ready visits start fresh',async()=>{
  const network=vi.spyOn(globalThis,'fetch');const view=await render('login-complete');try{
   expect(view.nativeElement.querySelector('form')).toBeNull();expect(view.nativeElement.textContent).toContain('登录已完成');
   view.componentRef.setInput('state','login-ready');view.detectChanges();
   expect(view.componentInstance.result()).toBe('');expect(view.nativeElement.querySelector('[role=dialog]')).toBeTruthy();
   expect(network).not.toHaveBeenCalled();
  }finally{view.destroy();}
 });
 it('creates a virtual project using actual form submit and no storage write',async()=>{const write=vi.spyOn(Storage.prototype,'setItem');const view=await render('project-create');try{expect(view.nativeElement.querySelector('[data-testid="project-name-input"]').value).toBe('今天的演示项目');view.nativeElement.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));view.detectChanges();expect(view.nativeElement.textContent).toContain('已创建虚拟项目：今天的演示项目');expect(write).not.toHaveBeenCalled();}finally{view.destroy();}});
 it('mounts outlined project fields with persistent labels', async () => {
  const view = await render('project-create');
  try {
   const fields = view.nativeElement.querySelectorAll('app-new-project-modal .nf-outlined-field');
   expect(fields).toHaveLength(2);
   expect(fields[0].querySelector('.nf-outlined-field-label').textContent).toBe('项目名称');
   expect(fields[0].querySelector('input').getAttribute('aria-label')).toBe('项目名称');
   expect(fields[1].querySelector('textarea').classList.contains('nf-outlined-field-control')).toBe(true);
  } finally { view.destroy(); }
 });
 it('renders real delete confirmation and only changes preview result',async()=>{const write=vi.spyOn(Storage.prototype,'setItem');const view=await render('delete-confirm');try{const buttons=[...view.nativeElement.querySelectorAll('button')] as HTMLButtonElement[];buttons.find(button=>button.textContent?.includes('删除'))!.click();view.detectChanges();expect(view.nativeElement.textContent).toContain('虚拟任务已删除');expect(write).not.toHaveBeenCalled();}finally{view.destroy();}});
 it('closes real config help with its original close button',async()=>{const view=await render('config-help');try{expect(view.nativeElement.textContent).toContain('Supabase 配置指南');view.nativeElement.querySelector('button').click();view.detectChanges();expect(view.nativeElement.textContent).toContain('配置说明已关闭');}finally{view.destroy();}});
 it('real gate action marks a virtual entry without storage or recording',async()=>{const write=vi.spyOn(Storage.prototype,'setItem');const view=await render('gate-actions');try{view.nativeElement.querySelector('[data-testid="gate-read-button"]').click();view.detectChanges();expect(view.nativeElement.textContent).toContain('已标记已读');view.nativeElement.querySelector('[data-testid="gate-complete-button"]').click();view.detectChanges();expect(view.nativeElement.textContent).toContain('已标记完成');expect(write).not.toHaveBeenCalled();}finally{view.destroy();}});
 it('opens manual gate quick input directly from the ready state', async () => {
  const view = await render('gate-quick-input');
  try {
   const input = view.nativeElement.querySelector('[data-testid="gate-quick-input-editor"]') as HTMLTextAreaElement;
   const save = view.nativeElement.querySelector('.panel-footer .solid-btn') as HTMLButtonElement;
   expect(save.disabled).toBe(true);
   expect(save.textContent?.trim()).toBe('保存');
   expect(input).toBeTruthy();
   expect(input.value).toBe('');
   expect(input.classList.contains('nf-outlined-field-control')).toBe(true);
   expect(input.closest('label.nf-outlined-field')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('快速记录');
  } finally { view.destroy(); }
 });
 it('opens pending transcription directly and resets drafts between gate states', async () => {
  const view = await render('gate-transcription');
  try {
   const editor = view.nativeElement.querySelector('[data-testid="gate-transcription-editor"]') as HTMLTextAreaElement;
   expect(editor).toBeTruthy();
   expect(editor.value).toBe('这是待确认的虚拟转写内容。');
   expect(editor.classList.contains('nf-outlined-field-control')).toBe(true);
   expect(editor.closest('label.nf-outlined-field')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('转写内容');
   view.componentRef.setInput('state', 'gate-quick-input');
   view.detectChanges();
   await view.whenStable();
   view.detectChanges();
   const quick = view.nativeElement.querySelector('[data-testid="gate-quick-input-editor"]') as HTMLTextAreaElement;
   expect(quick).toBeTruthy();
   expect(quick.value).toBe('');
   expect(view.nativeElement.querySelector('[data-testid="gate-transcription-editor"]')).toBeNull();
  } finally { view.destroy(); }
 });
});
