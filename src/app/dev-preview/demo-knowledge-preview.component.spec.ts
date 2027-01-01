import {TestBed} from '@angular/core/testing';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {DemoKnowledgeMemory, DemoKnowledgePreviewComponent} from './demo-knowledge-preview.component';
import {KnowledgeAnchorComponent} from '../shared/components/knowledge-anchor/knowledge-anchor.component';
import {KnowledgeAnchorPopoverComponent} from '../shared/components/knowledge-anchor/knowledge-anchor-popover.component';
async function render(state:string){
  for(const [type,names] of [[KnowledgeAnchorComponent,['taskId','isMobile','editable','manageable','compact','previewMode']],[KnowledgeAnchorPopoverComponent,['link']]] as Array<[unknown,string[]]>){const d=(type as {ɵcmp:{inputs:Record<string,unknown>}}).ɵcmp;d.inputs={...d.inputs};for(const n of names)d.inputs[n]=[n,1,null];}
  await TestBed.configureTestingModule({imports:[DemoKnowledgePreviewComponent]}).compileComponents();
  const f=TestBed.createComponent(DemoKnowledgePreviewComponent);f.componentRef.setInput('state',state);f.detectChanges();await f.whenStable();f.detectChanges();return f;
}
describe('virtual real knowledge block',()=>{
 afterEach(()=>{vi.restoreAllMocks();TestBed.resetTestingModule();});
 it('shows bound chip and full real popover text without a root overlay',async()=>{const f=await render('preview');expect(f.nativeElement.textContent).toContain('虚拟思源文档');expect(f.nativeElement.textContent).toContain('虚拟思源块正文');expect(f.nativeElement.textContent).toContain('子块一');expect(f.nativeElement.querySelector('app-knowledge-anchor-popover')).toBeTruthy();});
 it('open bound block displays the virtual preview and never fetches',async()=>{const f=await render('bound');const network=vi.spyOn(globalThis,'fetch');const chip=f.nativeElement.querySelector('[data-testid=knowledge-anchor-chip]') as HTMLButtonElement | null;expect(chip).toBeTruthy();chip!.click();f.detectChanges();await f.whenStable();f.detectChanges();expect(f.nativeElement.textContent).toContain('虚拟思源块正文');expect(network).not.toHaveBeenCalled();});
 it('mounts the real link icon and leaves the dialog closed on the bound example',async()=>{
   const f=await render('bound');
   expect(f.nativeElement.querySelector('app-knowledge-anchor .knowledge-anchor-chip svg')).toBeTruthy();
   expect(f.nativeElement.querySelector('dialog')).toBeNull();
 });
 it.each(['mobile-bound-dark', 'mobile-sheet-dark', 'mobile-menu-dark'])('opens %s directly without starting a request', async state => {
   const request = vi.spyOn(DemoKnowledgeMemory.prototype, 'preview');
   const open = vi.spyOn(DemoKnowledgeMemory.prototype, 'openLink');
   const write = vi.spyOn(Storage.prototype, 'setItem');
   const f = await render(state);
   const root = f.nativeElement as HTMLElement;
   expect(root.querySelector('app-knowledge-anchor .knowledge-anchor-chip')).toBeTruthy();
   expect(!!root.querySelector('dialog[open] .anchor-sheet')).toBe(state === 'mobile-sheet-dark');
   expect(!!root.querySelector('dialog[open] .anchor-menu')).toBe(state === 'mobile-menu-dark');
   expect(request).not.toHaveBeenCalled();
   expect(open).not.toHaveBeenCalled();
   expect(write).not.toHaveBeenCalled();
   if (state === 'mobile-menu-dark') {
     root.querySelector<HTMLButtonElement>('.anchor-cancel')!.click();
     f.detectChanges();
     expect(root.querySelector('dialog')).toBeNull();
     const previous = f.componentInstance.memory.links()[0].id;
     f.destroy();
     TestBed.resetTestingModule();
     const next = await render(state);
     expect(next.nativeElement.querySelector('dialog[open] .anchor-menu')).toBeTruthy();
     expect(next.componentInstance.memory.links()[0].id).not.toBe(previous);
   }
 });
 it('unbound sample exposes the outlined SiYuan link field',async()=>{
   const f=await render('unbound');
   const input=f.nativeElement.querySelector('[data-testid="knowledge-anchor-input"]') as HTMLInputElement;
   const field=input?.closest('label.nf-outlined-field') as HTMLElement | null;
   expect(input).toBeTruthy();
   expect(input.classList.contains('nf-outlined-field-control')).toBe(true);
   expect(field?.classList.contains('knowledge-anchor-field')).toBe(true);
   expect(field?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('思源链接');
 });
 it('unbound sample marks the submit button for the text-editor palette and themes dark chips by color mode',async()=>{
   const f=await render('unbound');
   const submit=f.nativeElement.querySelector('form button[type="submit"]') as HTMLButtonElement | null;
   expect(submit?.classList.contains('knowledge-anchor-submit')).toBe(true);
   const styles=((KnowledgeAnchorComponent as unknown as {ɵcmp:{styles:string[]}}).ɵcmp.styles??[]).join('\n');
   expect(styles).toMatch(/data-color-mode=.?dark.?\]?\)?[^{]*knowledge-anchor-chip/);
 });
 it('unbound sample can bind and remove using memory only',async()=>{const f=await render('unbound');expect(f.componentInstance.memory.links()).toHaveLength(0);await f.componentInstance.memory.bindSiyuanBlock();f.detectChanges();expect(f.componentInstance.memory.links()).toHaveLength(1);await f.componentInstance.memory.removeLink(f.componentInstance.memory.links()[0].id);expect(f.componentInstance.memory.links()).toHaveLength(0);});
});