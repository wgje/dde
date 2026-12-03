import {TestBed} from '@angular/core/testing';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {DemoFeedbackPreviewComponent} from './demo-feedback-preview.component';
import {SyncStatusComponent} from '../shared/components/sync-status.component';
import {PwaInstallPromptBannerComponent} from '../shared/components/pwa-install-prompt-banner.component';
async function render(state:string){for(const [type,names]of [[SyncStatusComponent,['compact','embedded']],[PwaInstallPromptBannerComponent,['top']]]as Array<[unknown,string[]]>){const d=(type as {ɵcmp:{inputs:Record<string,unknown>}}).ɵcmp;d.inputs={...d.inputs};for(const n of names)d.inputs[n]=[n,1,null];}await TestBed.configureTestingModule({imports:[DemoFeedbackPreviewComponent]}).compileComponents();const f=TestBed.createComponent(DemoFeedbackPreviewComponent);f.componentRef.setInput('state',state);f.detectChanges();if(!state.startsWith('parking')) await f.whenStable();f.detectChanges();return f;}
describe('real feedback safe fixtures',()=>{
 afterEach(()=>{vi.restoreAllMocks();TestBed.resetTestingModule();});
 it.each(['sync','sync-expired','sync-paused','sync-restored','sync-frozen','sync-review','sync-review-embedded','sync-exported','sync-compact','toast','toast-info','pwa','parking-reminder','parking-eviction'])('mounts ready %s without actual remote services',async state=>{const f=await render(state);expect(f.nativeElement.querySelector('[data-testid=demo-feedback-preview]')).toBeTruthy();expect(f.nativeElement.textContent.trim().length).toBeGreaterThan(0);f.destroy();});
 it.each(['sync-expired','sync-paused'])('renders retained account and honest session status in %s',async state=>{
  const f=await render(state);const text=f.nativeElement.textContent as string;
  expect(f.componentInstance.memory.currentUserId()).toBe('preview-user');
  expect(text).not.toContain('登录后继续');expect(text).not.toContain('数据已保存到云端');
  expect(text).toContain(state==='sync-expired'?'登录已过期':'云同步暂停');
  expect(f.nativeElement.querySelector('[data-testid=sync-status-indicator]').classList.contains('bg-amber-500')).toBe(true);f.destroy();
 });
 it('result link is a static restored fixture without real authentication',async()=>{const f=await render('sync-restored');expect(f.componentInstance.memory.currentUserId()).toBe('preview-user');expect(f.nativeElement.textContent).not.toContain('登录后');expect(f.nativeElement.querySelector('[data-testid=sync-status-indicator]').classList.contains('bg-green-500')).toBe(true);f.destroy();});
 it('frozen retry button reports the actual paused result without cloud writes',async()=>{const f=await render('sync-frozen');const network=vi.spyOn(globalThis,'fetch');f.nativeElement.querySelector('[data-testid=sync-retry-storage]').click();await f.whenStable();f.detectChanges();expect(f.nativeElement.textContent).toContain('存储待恢复');expect(f.componentInstance.memory.queueFrozen()).toBe(true);expect(network).not.toHaveBeenCalled();f.destroy();});
 it('embedded review fixture has the same safety export as the full panel',async()=>{const f=await render('sync-review-embedded');expect(f.nativeElement.textContent).toContain('3 项待核对');expect(f.nativeElement.textContent).not.toContain('已保存到云端');expect(f.nativeElement.querySelector('[data-testid=sync-status-export-safety-package-legacy-review]')).toBeTruthy();f.destroy();});
 it('real install button only executes the memory prompt',async()=>{const f=await render('pwa');const network=vi.spyOn(globalThis,'fetch');const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('安装应用'));expect(button).toBeTruthy();button!.click();await f.whenStable();f.detectChanges();expect(f.componentInstance.memory.promptVisible()).toBe(false);expect(network).not.toHaveBeenCalled();f.destroy();});
 it('real parking action updates only the memory reminder result',async()=>{const f=await render('parking-reminder');const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('切换到此任务'));expect(button).toBeTruthy();button!.click();await Promise.resolve();await Promise.resolve();f.detectChanges();expect(f.componentInstance.memory.result()).toContain('虚拟任务');f.destroy();});
 it('real toast action changes virtual result and dismisses',async()=>{const f=await render('toast');const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('查看结果'));expect(button).toBeTruthy();button!.click();await f.whenStable();f.detectChanges();expect(f.componentInstance.memory.messages()).toHaveLength(0);expect(f.componentInstance.memory.result()).toContain('虚拟结果');f.destroy();});
 it.each(['sync-frozen','sync-review'])('exposes safety evidence export for %s without remote writes',async state=>{
  const f=await render(state);
  const text=f.nativeElement.textContent as string;
  expect(text).toContain(state==='sync-frozen'?'队列持久化状态尚未确认':'3 个旧版离线同步项待核对');
  if(state==='sync-frozen') { expect(text).toContain('持久化状态尚未确认');
  expect(text).not.toContain('关闭页面可能丢失'); expect(text).not.toContain('storage_failure'); }
  expect(text).toContain('导出安全包');
  f.destroy();
 });
 it('safety export acts only on memory and result link does not execute an export',async()=>{
  const f=await render('sync-review');
  const network=vi.spyOn(globalThis,'fetch');
  const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('导出安全包'))!;
  expect(button).toBeTruthy();button.click();await f.whenStable();f.detectChanges();
  expect(f.nativeElement.textContent).toContain('安全包导出已模拟');
  expect(network).not.toHaveBeenCalled();f.destroy();TestBed.resetTestingModule();
  const result=await render('sync-exported');
  expect(result.nativeElement.textContent).toContain('未读取真实数据或下载文件');result.destroy();
 });
});