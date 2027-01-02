import type {DeadLetterItem} from '../../services/action-queue.types';
import {By} from '@angular/platform-browser';
import {TestBed} from '@angular/core/testing';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {DemoFeedbackPreviewComponent} from './demo-feedback-preview.component';
import {SyncStatusComponent} from '../shared/components/sync-status.component';
import {PwaInstallPromptBannerComponent} from '../shared/components/pwa-install-prompt-banner.component';
import {RECOVERABLE_SYNC_ERROR_MESSAGES} from '../../config/sync.config';
async function render(state:string){for(const [type,names]of [[SyncStatusComponent,['compact','embedded','sidebarSummary']],[PwaInstallPromptBannerComponent,['top']]]as Array<[unknown,string[]]>){const d=(type as {ɵcmp:{inputs:Record<string,unknown>}}).ɵcmp;d.inputs={...d.inputs};for(const n of names)d.inputs[n]=[n,1,null];}const syncDefinition=(SyncStatusComponent as unknown as {ɵcmp:{outputs:Record<string,string>}}).ɵcmp;syncDefinition.outputs={...syncDefinition.outputs,openQueueCenter:'openQueueCenterEvent',openConflictCenter:'openConflictCenterEvent'};await TestBed.configureTestingModule({imports:[DemoFeedbackPreviewComponent]}).compileComponents();const f=TestBed.createComponent(DemoFeedbackPreviewComponent);f.componentRef.setInput('state',state);f.detectChanges();if(!state.startsWith('parking')) await f.whenStable();f.detectChanges();return f;}
describe('real feedback safe fixtures',()=>{
  it('全屏时收起安装提示，退出全屏后恢复，不记为用户关闭', async () => {
    const view = await render('pwa-android');
    const original = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    const dismiss = vi.spyOn(view.componentInstance.memory, 'dismissPrompt');
    let active: Element | null = document.documentElement;
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => active });
    try {
      document.dispatchEvent(new Event('fullscreenchange'));
      view.detectChanges();
      expect(view.nativeElement.textContent).not.toContain('应用列表');
      active = null;
      document.dispatchEvent(new Event('fullscreenchange'));
      view.detectChanges();
      expect(view.nativeElement.textContent).toContain('应用列表');
      expect(dismiss).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(document, 'fullscreenElement', original);
      else Reflect.deleteProperty(document, 'fullscreenElement');
      view.destroy();
    }
  });
  it('全屏被拒的结果页只展示安装指引，不调用浏览器全屏', async () => {
    const initial = document.fullscreenElement;
    const view = await render('pwa-fullscreen-denied');
    expect(view.nativeElement.querySelector('app-toast-container [data-testid="toast-stack"]')).toBeTruthy();
    expect(view.nativeElement.textContent).toContain('浏览器未允许全屏');
    expect(view.nativeElement.textContent).toContain('应用列表');
    expect(document.fullscreenElement).toBe(initial);
    view.destroy();
  });
  it('Android 安装说明使用真实横幅，关闭和重置仅影响当前预览', async () => {
    const view = await render('pwa-android');
    expect(view.debugElement.query(By.directive(PwaInstallPromptBannerComponent))).toBeTruthy();
    expect(view.nativeElement.textContent).toContain('安装应用');
    expect(view.nativeElement.textContent).toContain('应用列表');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const prompt = vi.spyOn(view.componentInstance.memory, 'promptInstall');
    view.nativeElement.querySelector('[aria-label="关闭安装提示"]').click();
    view.detectChanges();
    expect(view.nativeElement.textContent).not.toContain('应用列表');
    expect(prompt).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    view.componentInstance.memory.reset('pwa-android');
    view.detectChanges();
    expect(view.nativeElement.textContent).toContain('应用列表');
    view.destroy();
  });
  it('mounts the real mobile offline indicator on first render without a second notice', async () => {
    const fixture = await render('mobile-offline-startup');
    expect(fixture.nativeElement.querySelector('app-offline-banner [data-testid="offline-indicator"]')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[data-testid="toast-stack"]')).toBeNull();
    expect(fixture.componentInstance.memory.result()).toBe('');
    fixture.destroy();
  });
 it('renders the compact toast stack and hands manual sync to the result panel without replay',async()=>{const f=await render('toast-success');expect(f.nativeElement.querySelector('[data-testid=toast-stack]')).toBeTruthy();expect(f.nativeElement.textContent).toContain('任务已保存');f.destroy();TestBed.resetTestingModule();const s=await render('sync-review-embedded');const sync=s.debugElement.query(By.directive(SyncStatusComponent)).componentInstance as SyncStatusComponent;const processQueue=vi.spyOn(s.componentInstance.memory,'processQueue');s.componentInstance.memory.conflictCount.set(1);s.componentInstance.memory.hasUnresolvedConflicts.set(true);await sync.retryAll();s.detectChanges();expect(s.componentInstance.memory.conflictCount()).toBe(1);expect(s.componentInstance.memory.result()).toContain('同步结果面板');expect(processQueue).not.toHaveBeenCalled();s.destroy();});
 afterEach(()=>{vi.restoreAllMocks();TestBed.resetTestingModule();});
 it.each(['update-deferred','update-deferred-result','sync','sync-expired','sync-paused','sync-upgrade-required','sync-restored','sync-frozen','sync-review','sync-review-embedded','mobile-sync-review','sync-panel-result','sync-exported','sync-compact','toast','toast-info','pwa','parking-reminder','parking-eviction'])('mounts ready %s without actual remote services',async state=>{const f=await render(state);expect(f.nativeElement.querySelector('[data-testid=demo-feedback-preview]')).toBeTruthy();expect(f.nativeElement.textContent.trim().length).toBeGreaterThan(0);f.destroy();});
 it.each(['sync-expired','sync-paused'])('renders retained account and honest session status in %s',async state=>{
  const f=await render(state);const text=f.nativeElement.textContent as string;
  expect(f.componentInstance.memory.currentUserId()).toBe('preview-user');
  expect(text).not.toContain('登录后继续');expect(text).not.toContain('数据已保存到云端');
  expect(text).toContain(state==='sync-expired'?'登录已过期':'云同步暂停');
  expect(f.nativeElement.querySelector('[data-testid=sync-status-indicator]').classList.contains('bg-amber-500')).toBe(true);f.destroy();
 });
 it('result link is a static restored fixture without real authentication',async()=>{const f=await render('sync-restored');expect(f.componentInstance.memory.currentUserId()).toBe('preview-user');expect(f.nativeElement.textContent).not.toContain('登录后');expect(f.nativeElement.querySelector('[data-testid=sync-status-indicator]').classList.contains('bg-green-500')).toBe(true);f.destroy();});
 it('frozen recovery button opens the result panel without cloud or direct queue writes',async()=>{const f=await render('sync-frozen');const network=vi.spyOn(globalThis,'fetch');const processQueue=vi.spyOn(f.componentInstance.memory,'processQueue');f.nativeElement.querySelector('[data-testid=sync-retry-storage]').click();await f.whenStable();f.detectChanges();expect(f.nativeElement.textContent).toContain('同步结果面板入口');expect(f.componentInstance.memory.queueFrozen()).toBe(true);expect(processQueue).not.toHaveBeenCalled();expect(network).not.toHaveBeenCalled();f.destroy();});
 it('mobile sidebar summary shows one actionable status row without diagnostic panels',async()=>{const f=await render('mobile-sync-review');const summary=f.nativeElement.querySelector('[data-testid=sync-status-sidebar-summary]') as HTMLButtonElement|null;expect(summary).not.toBeNull();expect(summary!.classList.contains('sidebar-summary')).toBe(true);
    const style = getComputedStyle(summary!);
    expect(parseFloat(style.height)).toBeCloseTo(44, 0);
    expect(style.borderTopWidth).toBe('0px');
    expect(['transparent', 'rgba(0, 0, 0, 0)']).toContain(style.backgroundColor);
    expect(summary!.textContent).toContain('4 项待核对');
    const label = summary!.querySelector('.sidebar-summary-label') as HTMLElement;
    expect(parseFloat(getComputedStyle(label).fontSize)).toBeCloseTo(13, 0);
    expect(getComputedStyle(label).fontWeight).toBe('500');
    expect(f.nativeElement.querySelector('[data-testid=sync-status-export-safety-package-legacy-review]')).toBeNull();f.destroy();});
 it('shows owner-scoped retry backlog in the mobile sidebar row when the cached counter is stale',async()=>{
  const f=await render('mobile-sync-review');const sync=f.debugElement.query(By.directive(SyncStatusComponent)).componentInstance as SyncStatusComponent;const memory=f.componentInstance.memory;
  memory.legacyReviewCount.set(0);memory.deadLetterQueue.set([]);memory.accountId.set('preview-user');memory.syncState.update(value=>({...value,pendingCount:0}));memory.setRetryQueueProjection('ready',2);f.detectChanges();
  const summary=f.nativeElement.querySelector('[data-testid=sync-status-sidebar-summary]') as HTMLButtonElement;
  expect(memory.getOwnerItemsSnapshot('preview-user').status).toBe('ready');expect(sync.pendingCount()).toBe(0);expect(sync.retryQueuePendingCount()).toBe(2);expect(sync.pendingSyncTotal()).toBe(2);expect(sync.sidebarSummaryText()).toBe('2 项待同步');
  expect(summary.textContent).toContain('2 项待同步');expect(summary.querySelector('.sidebar-summary-dot')?.classList.contains('bg-stone-400')).toBe(true);
  memory.setRetryQueueProjection('unknown');f.detectChanges();expect(sync.sidebarSummaryText()).toBe('本地队列待确认');expect(summary.textContent).toContain('本地队列待确认');f.destroy();
 });
 it('counts one task during an exact queue handoff and still counts divergent evidence separately', async () => {
  const f = await render('sync-compact');
  const sync = f.debugElement.query(By.directive(SyncStatusComponent)).componentInstance as SyncStatusComponent;
  const memory = f.componentInstance.memory;
  expect(sync.actionQueuePendingCount()).toBe(1);
  expect(sync.retryQueuePendingCount()).toBe(1);
  expect(sync.detailedStatus()).toBe('1 项待同步');

  const [source] = memory.pendingActions();
  memory.pendingActions.set([{ ...source, operationId: crypto.randomUUID() }]);
  f.detectChanges();
  expect(sync.detailedStatus()).toBe('2 项待同步');

  const [retry] = memory.retryQueueSnapshot().items;
  const successor = { ...source, operationId: crypto.randomUUID() };
  const reservation = {
    token: crypto.randomUUID(), ownerUserId: 'preview-user', entityType: 'task' as const,
    entityId: successor.entityId, actionId: successor.id, actionOperationId: successor.operationId,
    retryItems: [{ id: retry.id, operationId: retry.operationId }],
  };
  memory.pendingActions.set([{ ...successor, retryQueueSupersessions: [reservation] }]);
  memory.retryQueueSnapshot.set({ status: 'ready', items: [{ ...retry, actionQueueSupersessions: [reservation] }] });
  f.detectChanges();
  expect(sync.pendingSyncTotal()).toBe(1);

  memory.pendingActions.set([]);
  f.detectChanges();
  expect(sync.pendingCount()).toBe(1);
  expect(sync.detailedStatus()).toBe('1 项待同步');
  f.destroy();
 });
 it('shows quiet background waiting when the notice is stale and active background while processing',async()=>{
  const f=await render('mobile-sync-review');const memory=f.componentInstance.memory;const sync=f.debugElement.query(By.directive(SyncStatusComponent)).componentInstance as SyncStatusComponent;
  memory.legacyReviewCount.set(0);memory.deadLetterQueue.set([]);memory.accountId.set('preview-user');memory.syncState.update(value=>({...value,pendingCount:0,isSyncing:false,backgroundSyncNotice:RECOVERABLE_SYNC_ERROR_MESSAGES.PARTIAL_RETRY_HANDOFF}));f.detectChanges();
  const summary=f.nativeElement.querySelector('[data-testid=sync-status-sidebar-summary]') as HTMLButtonElement;
  expect(sync.isBackgroundRetrying()).toBe(false);expect(sync.sidebarSummaryText()).toBe('后台同步待确认');expect(summary.textContent).toContain('后台同步待确认');expect(summary.textContent).not.toContain('后台同步中');expect(summary.textContent).not.toContain('已保存到云端');
  memory.isProcessing.set(true);f.detectChanges();expect(sync.isBackgroundRetrying()).toBe(true);expect(sync.sidebarSummaryText()).toBe('后台同步中');expect(summary.textContent).toContain('后台同步中');f.destroy();
 }); it('embedded review fixture has the same safety export as the full panel',async()=>{const f=await render('sync-review-embedded');expect(f.nativeElement.textContent).toContain('3 项待核对');expect(f.nativeElement.textContent).not.toContain('已保存到云端');expect(f.nativeElement.querySelector('[data-testid=sync-status-export-safety-package-legacy-review]')).toBeTruthy();f.destroy();});
 it('real install button only executes the memory prompt',async()=>{const f=await render('pwa');const network=vi.spyOn(globalThis,'fetch');const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('安装应用'));expect(button).toBeTruthy();button!.click();await f.whenStable();f.detectChanges();expect(f.componentInstance.memory.promptVisible()).toBe(false);expect(network).not.toHaveBeenCalled();f.destroy();});
 it('real parking action updates only the memory reminder result',async()=>{const f=await render('parking-reminder');const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('切换到此任务'));expect(button).toBeTruthy();button!.click();await Promise.resolve();await Promise.resolve();f.detectChanges();expect(f.componentInstance.memory.result()).toContain('虚拟任务');f.destroy();});
 it('real toast action changes virtual result and dismisses',async()=>{const f=await render('toast');const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('查看结果'));expect(button).toBeTruthy();button!.click();await f.whenStable();f.detectChanges();expect(f.componentInstance.memory.messages()).toHaveLength(0);expect(f.componentInstance.memory.result()).toContain('虚拟结果');f.destroy();});
 it.each(['sync-frozen','sync-review'])('exposes safety evidence export for %s without remote writes',async state=>{
  const f=await render(state);
  const text=f.nativeElement.textContent as string;
  expect(text).toContain(state==='sync-frozen'?'队列持久化状态尚未确认':'3 个旧版离线同步项待核对');
  if(state==='sync-frozen') { expect(text).toContain('持久化状态尚未确认');
  expect(text).not.toContain('关闭页面可能丢失'); expect(text).not.toContain('storage_failure'); }
  expect(text).toContain('完整恢复包');
  f.destroy();
 });
 it('upgrade-required sync state exposes one safe update action without refreshing',async()=>{const f=await render('sync-upgrade-required');const text=f.nativeElement.textContent as string;expect(text).not.toContain('登录后继续');expect(text).not.toContain('云同步暂停');expect(text).toContain('需要更新应用');const cta=f.nativeElement.querySelector('[data-testid=sync-update-required-cta]') as HTMLButtonElement;expect(cta).toBeTruthy();cta.click();await f.whenStable();f.detectChanges();expect(f.componentInstance.memory.result()).toContain('安全更新入口');f.destroy();});
 it('safety export acts only on memory and result link does not execute an export',async()=>{
  const f=await render('sync-review');
  const network=vi.spyOn(globalThis,'fetch');
  const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('完整恢复包'))!;
  expect(button).toBeTruthy();button.click();await f.whenStable();f.detectChanges();
  expect(f.nativeElement.textContent).toContain('完整恢复包已模拟');
  expect(network).not.toHaveBeenCalled();f.destroy();TestBed.resetTestingModule();
  const result=await render('sync-exported');
  expect(result.nativeElement.textContent).toContain('未读取真实数据或下载文件');result.destroy();
 });
 it.each(['sync','sync-compact','sync-upgrade-required','toast','toast-info','update-ready','update-applied','pwa','parking-reminder','parking-eviction'])('mounts ready %s without actual remote services',async state=>{const f=await render(state);expect(f.nativeElement.querySelector('[data-testid=demo-feedback-preview]')).toBeTruthy();expect(f.nativeElement.textContent.trim().length).toBeGreaterThan(0);f.destroy();});
 it.each(['update-ready','update-asset-recovery'])('real %s action stays in memory and fresh ready resets',async state=>{const fetchSpy=vi.spyOn(globalThis,'fetch');const setItemSpy=vi.spyOn(Storage.prototype,'setItem');const f=await render(state);const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('立即刷新'));expect(button).toBeTruthy();button!.click();await f.whenStable();f.detectChanges();expect(f.componentInstance.memory.result()).toContain('更新已暂缓');expect(f.nativeElement.textContent).not.toContain('立即刷新');expect(fetchSpy).not.toHaveBeenCalled();expect(setItemSpy).not.toHaveBeenCalled();f.componentInstance.memory.reset(state);f.detectChanges();expect(f.componentInstance.memory.result()).toBe('');expect(f.nativeElement.textContent).toContain('立即刷新');f.destroy();});
 it('applied update result is ready without executing an action',async()=>{const f=await render('update-applied');expect(f.nativeElement.textContent).toContain('新版本已应用');expect(f.nativeElement.textContent).not.toContain('立即刷新');f.destroy();});
 it('real install button only executes the memory prompt',async()=>{const f=await render('pwa');const network=vi.spyOn(globalThis,'fetch');const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('安装应用'));expect(button).toBeTruthy();button!.click();await f.whenStable();f.detectChanges();expect(f.componentInstance.memory.promptVisible()).toBe(false);expect(network).not.toHaveBeenCalled();f.destroy();});
 it('real parking action updates only the memory reminder result',async()=>{const f=await render('parking-reminder');const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('切换到此任务'));expect(button).toBeTruthy();button!.click();await Promise.resolve();await Promise.resolve();f.detectChanges();expect(f.componentInstance.memory.result()).toContain('虚拟任务');f.destroy();});
 it('real toast action changes virtual result and dismisses',async()=>{const f=await render('toast');const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('查看结果'));expect(button).toBeTruthy();button!.click();await f.whenStable();f.detectChanges();expect(f.componentInstance.memory.messages()).toHaveLength(0);expect(f.componentInstance.memory.result()).toContain('虚拟结果');f.destroy();});
 it('sync failed-row action passes complete selected evidence to the real component',async()=>{const f=await render('sync-failures');const component=f.debugElement.query(By.directive(SyncStatusComponent)).componentInstance as SyncStatusComponent;expect(component.showDeadLetters()).toBe(true);f.detectChanges();const selected=f.componentInstance.memory.deadLetterQueue()[0];const dismiss=vi.spyOn(f.componentInstance.memory,'dismissDeadLetter');const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.trim()==='忽略'||b.title==='忽略'||b.title==='放弃');expect(button).toBeTruthy();button!.click();await f.whenStable();f.detectChanges();expect(dismiss).toHaveBeenCalledWith(selected.action.id,selected);expect(f.componentInstance.memory.deadLetterSize()).toBe(0);f.destroy();});
 it('sync panel result state shows the handoff outcome without executing a queue',async()=>{const f=await render('sync-panel-result');const processQueue=vi.spyOn(f.componentInstance.memory,'processQueue');expect(f.nativeElement.textContent).toContain('同步结果面板入口（演示），未执行队列');expect(processQueue).not.toHaveBeenCalled();f.destroy();});
 it('links protected records from the real panel to the queue and never chooses an arbitrary record',async()=>{
  const f=await render('sync-failures');
  const memory=f.componentInstance.memory;
  const base=memory.deadLetterQueue()[0];
  memory.deadLetterQueue.set([{...base,reason:'remote-newer', action:{...base.action,entityType:'focus-session'}}]);
  f.detectChanges();
  const review=f.nativeElement.querySelector('[data-testid=sync-status-review-conflicts]') as HTMLButtonElement;
  expect(review.textContent).toContain('1 项待核对');
  expect(f.nativeElement.textContent).not.toContain('0 个失败操作');
  expect(f.nativeElement.querySelector('button[title="重试"]')).toBeNull();
  review.click(); f.detectChanges();
  expect(memory.result()).toContain('同步结果面板入口');
  expect(memory.deadLetterQueue()).toHaveLength(1);
  f.destroy();
 });
 it('ready sync-failures fixture excludes focus and task replay conflicts from 7 actionable failures',async()=>{
  const f=await render('sync-failures');
  const sync=f.debugElement.query(By.directive(SyncStatusComponent)).componentInstance as SyncStatusComponent;
  const memory=f.componentInstance.memory;const base=memory.deadLetterQueue()[0];
  const preserved: DeadLetterItem={...base,reason:'remote-newer',action:{...base.action,entityType:'focus-session',lastError:undefined}};
  const taskReplay: DeadLetterItem={...base,reason:'operation_id_payload_mismatch',action:{...base.action,entityType:'task',id:'preview-task-replay',operationId:'preview-task-replay-operation',entityId:'preview-task-replay-entity',lastError:'SYNC_TASK_REPLAY_IDENTITY_CONFLICT | isolated'}};
  const ordinary: DeadLetterItem[]=Array.from({length:7},(_,i): DeadLetterItem=>({...base,action:{...base.action,id:`preview-ordinary-${i}`,operationId:`preview-operation-${i}`,entityId:`preview-entity-${i}`}}));
  memory.deadLetterQueue.set([preserved,taskReplay,...ordinary]);memory.deadLetterSize.set(9);sync.showDeadLetters.set(true);f.detectChanges();
  const text=f.nativeElement.textContent as string;
  expect(sync.deadLetterCounts()).toEqual({total:9,preservedRemoteFocusConflicts:1,actionableFailures:7});
  expect(sync.preservedRemoteFocusConflictCount()).toBe(1);
  expect(sync.detailedStatus()).toBe('7 个操作失败');expect(text).toContain('7 个失败操作');expect(text).not.toContain('8 个失败操作');
  memory.legacyReviewCount.set(2);f.detectChanges();expect(f.nativeElement.textContent).toContain('2 个旧版离线同步项待核对');f.destroy();
 });
 it('sync result state mounts without performing an action',async()=>{const f=await render('sync-cleared');expect(f.componentInstance.memory.deadLetterSize()).toBe(0);expect(f.debugElement.query(By.directive(SyncStatusComponent))).toBeTruthy();f.destroy();});
 it('retry-queue inspect before/result fixtures export only on click and never on result open',async()=>{
  const createObjectURL=vi.fn((_blob:Blob)=>'blob:retry-raw');const click=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>undefined);const network=vi.spyOn(globalThis,'fetch');vi.stubGlobal('URL',{createObjectURL,revokeObjectURL:vi.fn()});
  try{
   const before=await render('sync-raw-inspect');expect(before.componentInstance.memory.deadLetterSize()).toBe(1);expect(before.componentInstance.memory.result()).toBe('');expect(createObjectURL).not.toHaveBeenCalled();expect(click).not.toHaveBeenCalled();
   const button=Array.from(before.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(item=>item.textContent?.includes('完整恢复包'));expect(button).toBeTruthy();button!.click();await before.whenStable();await Promise.resolve();before.detectChanges();
   expect(click).toHaveBeenCalledOnce();expect(createObjectURL).toHaveBeenCalledOnce();expect(before.componentInstance.memory.result()).toContain('原始证据已导出（读取不完整）');expect(before.componentInstance.memory.result()).toContain('仅供检查，不能直接恢复');
   const downloaded=createObjectURL.mock.calls[0]?.[0] as Blob;expect(await downloaded.text()).toContain('"restorable": false');expect(network).not.toHaveBeenCalled();before.destroy();
   createObjectURL.mockClear();click.mockClear();TestBed.resetTestingModule();
   const result=await render('sync-raw-inspect-result');expect(result.componentInstance.memory.result()).toContain('原始证据已导出（读取不完整）');expect(result.nativeElement.textContent).toContain('仅供检查，不能直接恢复');expect(createObjectURL).not.toHaveBeenCalled();expect(click).not.toHaveBeenCalled();expect(network).not.toHaveBeenCalled();result.destroy();
  }finally{click.mockRestore();vi.unstubAllGlobals();}
 });

});
describe('update feedback deferral preview',()=>{
 afterEach(()=>{TestBed.resetTestingModule();});
 it('keeps the real toast interaction in memory and reports a deferral without network',async()=>{
  const f=await render('update-ready');const network=vi.spyOn(globalThis,'fetch');
  const button=Array.from(f.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.includes('立即刷新'));
  expect(button).toBeTruthy();button!.click();await f.whenStable();f.detectChanges();
  expect(f.nativeElement.textContent).toContain('更新已暂缓');expect(f.componentInstance.memory.messages()[0]?.type).toBe('warning');
  expect(network).not.toHaveBeenCalled();network.mockRestore();f.destroy();
 });
});
