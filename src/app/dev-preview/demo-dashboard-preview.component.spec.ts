import { ConflictModalComponent } from '../shared/modals/conflict-modal.component';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { By } from '@angular/platform-browser';
import { DashboardModalComponent } from '../shared/modals/dashboard-modal.component';
import { ConflictTaskDiffComponent } from '../shared/components/conflict-task-diff.component';
import { DemoDashboardPreviewComponent } from './demo-dashboard-preview.component';
import { DemoDashboardMemoryService } from './demo-dashboard-preview.providers';

async function render(state: string) {
  await TestBed.configureTestingModule({ imports: [DemoDashboardPreviewComponent], errorOnUnknownProperties: true, errorOnUnknownElements: true }).compileComponents();
  const fixture = TestBed.createComponent(DemoDashboardPreviewComponent);
  fixture.componentRef.setInput('state', state);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return fixture;
}

describe('DemoDashboardPreviewComponent', () => {
  it.each(['decision-pending', 'decision-ready'])('shows only the real resume action for %s without replacing the decision', async state => {
    const network = vi.spyOn(globalThis, 'fetch'); const storage = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render(state);
    try {
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent));
      expect(dashboard).toBeTruthy();
      const before = await fixture.componentInstance.memory.getAllConflicts();
      const choices = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>);
      expect(choices.some(button => /本地覆盖云端|云端覆盖本地|合并保留两边|应用系统建议|逐任务选择/.test(button.textContent ?? ''))).toBe(false);
      const resume = choices.find(button => button.textContent?.trim() === '继续完成原选择');
      expect(resume).toBeTruthy(); resume!.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(fixture.componentInstance.memory.message()).toContain(state === 'decision-pending' ? '原决策尚未完成' : '原决策已完成');
      });
      await fixture.whenStable(); fixture.detectChanges();
      if (state === 'decision-pending') {
        expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
        expect(await fixture.componentInstance.memory.getAllConflicts()).toEqual(before);
        expect(fixture.nativeElement.textContent).toContain('原决策尚未完成');
      } else {
        expect(fixture.componentInstance.memory.conflictCount()).toBe(0);
        expect(fixture.nativeElement.textContent).toContain('原决策已完成');
      }
      expect(network).not.toHaveBeenCalled(); expect(storage).not.toHaveBeenCalled();
    } finally { network.mockRestore(); storage.mockRestore(); }
  });

  it('keeps project-wide overwrite choices collapsed instead of presenting five competing actions', async () => {
    const fixture = await render('conflicts');
    const details = fixture.nativeElement.querySelector('[data-testid="conflict-project-choices"]') as HTMLDetailsElement;
    expect(details).toBeTruthy(); expect(details.open).toBe(false);
    expect(details.textContent).toContain('本地覆盖云端');
    expect(details.textContent).toContain('云端覆盖本地');
    expect(details.textContent).toContain('合并保留两边');
  });

  it('keeps a real conflict button busy until durable settlement returns, then removes the resolved card', async () => {
    const fixture = await render('conflicts');
    let finish!: () => void;
    fixture.componentInstance.memory.holdResolutionUntil(new Promise<void>(resolve => { finish = resolve; }));
    const network = vi.spyOn(globalThis, 'fetch'); const storage = vi.spyOn(Storage.prototype, 'setItem');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.trim() === '\u672c\u5730\u8986\u76d6\u4e91\u7aef')!;
    expect(button).toBeTruthy(); button.click();
    await vi.waitFor(() => {
      fixture.detectChanges(); expect(button.disabled).toBe(true);
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
    });
    finish(); await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.conflictCount()).toBe(0);
    expect(network).not.toHaveBeenCalled(); expect(storage).not.toHaveBeenCalled();
    network.mockRestore(); storage.mockRestore();
  });

  it.each(['resolution', 'resolution-stale'])('mounts the real conflict modal immediately in %s without cloud or storage writes', async state => {
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    try {
      const fixture = await render(state);
      const modal = fixture.debugElement.query(By.directive(ConflictModalComponent));
      expect(modal).toBeTruthy();
      expect(modal.nativeElement.textContent).not.toContain('无需逐项查看也能处理');
      expect(modal.nativeElement.textContent).not.toContain('适合你确认');
      expect(modal.nativeElement.textContent).not.toContain('操作说明');
      expect(modal.nativeElement.querySelector('[data-testid="conflict-resolve-local"]').textContent).toContain('覆盖云端');
      expect(modal.nativeElement.querySelector('[data-testid="conflict-resolve-remote"]').textContent).toContain('放弃本地');
      expect(fixture.nativeElement.textContent).not.toContain('系统已完成逐任务判断');
      expect(fixture.componentInstance.memory.resolutionData?.remoteSnapshotFresh).toBe(state === 'resolution');
      expect(network).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
      await fixture.componentInstance.resolveFixture();
      fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
      expect(fixture.componentInstance.memory.conflictCount()).toBe(0);
      expect(network).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
    } finally { network.mockRestore(); storage.mockRestore(); }
  });

  const diffDefinition = (ConflictTaskDiffComponent as unknown as {
    ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string, string> };
  }).ɵcmp;
  let originalInputs: Record<string, unknown>;
  let originalOutputs: Record<string, string>;
  beforeEach(() => {
    // Vitest JIT does not run Angular's signal input/output compiler transform.
    originalInputs = diffDefinition.inputs; originalOutputs = diffDefinition.outputs;
    diffDefinition.inputs = { ...originalInputs };
    for (const name of ['localTasks', 'remoteTasks', 'selectable', 'recommendations']) {
      diffDefinition.inputs[name] = [name, 1, null];
    }
    diffDefinition.outputs = { ...originalOutputs, selectionChange: 'selectionChange' };
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    diffDefinition.inputs = originalInputs; diffDefinition.outputs = originalOutputs;
  });

  it('shows a reload exit when conflict count remains but details are unavailable', async () => {
    const fixture = await render('conflicts-unavailable');
    expect(fixture.debugElement.query(By.directive(DashboardModalComponent))).toBeTruthy();
    expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
    const unavailable = fixture.nativeElement.querySelector('[data-testid="conflict-details-unavailable"]');
    expect(unavailable).toBeTruthy();
    expect(unavailable.textContent).toContain('不要清除站点数据');
    const reload = unavailable.querySelector('button') as HTMLButtonElement;
    const network = vi.spyOn(globalThis, 'fetch');
    const storageWrite = vi.spyOn(Storage.prototype, 'setItem');
    try {
      reload.click();
      await fixture.whenStable(); fixture.detectChanges();
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
      expect(fixture.nativeElement.querySelector('[data-testid="conflict-details-unavailable"]')).toBeTruthy();
      fixture.componentInstance.memory.restoreConflictReadAccess();
      reload.click();
      await fixture.whenStable(); fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-testid="conflict-details-unavailable"]')).toBeNull();
      expect(fixture.debugElement.query(By.directive(ConflictTaskDiffComponent))).toBeTruthy();
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
      expect(network).not.toHaveBeenCalled();
      expect(storageWrite).not.toHaveBeenCalled();
    } finally { storageWrite.mockRestore(); network.mockRestore(); }
  });

  it('starts each unavailable preview with isolated unread conflict evidence', async () => {
    const first = await render('conflicts-unavailable');
    first.componentInstance.memory.restoreConflictReadAccess();
    first.destroy();
    TestBed.resetTestingModule();
    const next = await render('conflicts-unavailable');
    expect(next.nativeElement.querySelector('[data-testid="conflict-details-unavailable"]')).toBeTruthy();
    expect(next.componentInstance.memory.conflictCount()).toBe(1);
  });

  it('mounts actionable conflict provenance immediately and resolves only the memory fixture', async () => {
    const fixture = await render('conflicts');
    expect(fixture.debugElement.query(By.directive(DashboardModalComponent))).toBeTruthy();
    expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
    const diff = fixture.debugElement.query(By.directive(ConflictTaskDiffComponent));
    expect(diff).toBeTruthy();
    expect(diff.componentInstance.localTasks()).toHaveLength(1);
    expect(diff.componentInstance.remoteTasks()).toHaveLength(1);
    expect(fixture.nativeElement.textContent).toContain('1 个对象');
    expect(fixture.nativeElement.textContent).toContain('5 条记录');
    const evidence = fixture.nativeElement.querySelector('[data-testid=conflict-operation-evidence]') as HTMLDetailsElement;
    expect(evidence).toBeTruthy(); expect(evidence.open).toBe(false);
    expect(fixture.nativeElement.textContent).not.toContain('操作语义：');
    evidence.open = true;
    expect(fixture.nativeElement.textContent).toContain('项任务');
    expect(fixture.nativeElement.textContent).toContain('最新云端：');
    expect(fixture.nativeElement.textContent).toContain('云端保存的更新内容');
    expect(fixture.nativeElement.textContent).not.toContain('历史操作时的云端记录');
    const historyButton = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.includes('展开历史操作证据'));
    expect(historyButton).toBeTruthy();
    historyButton!.click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('历史操作时的云端记录');
    expect(fixture.nativeElement.textContent).toContain('不是本轮最新快照');
    expect(fixture.nativeElement.textContent).toContain('收起历史操作证据');
    expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
    const network = vi.spyOn(globalThis, 'fetch');
    const storageWrite = vi.spyOn(Storage.prototype, 'setItem');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.trim() === '云端覆盖本地');
    expect(button).toBeTruthy();
    button!.click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.conflictCount()).toBe(0);
    expect(network).not.toHaveBeenCalled(); expect(storageWrite).not.toHaveBeenCalled();
    network.mockRestore(); storageWrite.mockRestore();
  });

  it('does not generate recommendations from historical evidence without a fresh remote snapshot', async () => {
    const fixture = await render('conflicts-stale-snapshot');
    const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
    const [conflict] = dashboard.conflictItems();

    expect(conflict.remoteSnapshotFresh).toBe(false);
    expect(conflict.remoteTasks).toEqual([]);
    expect(conflict.autoReport).toBeUndefined();
    expect(dashboard.canApplySuggestedResolution(conflict)).toBe(false);
    expect(fixture.nativeElement.querySelector('[data-testid="conflict-needs-fresh-remote"]')).toBeTruthy();
    expect(fixture.nativeElement.textContent).not.toContain('应用系统建议');
  });

  it('opens the resolved result without performing a resolution action', async () => {
    const action = vi.spyOn(DemoDashboardMemoryService.prototype, 'resolveConflict');
    const fixture = await render('resolved');
    expect(fixture.debugElement.query(By.directive(DashboardModalComponent))).toBeTruthy();
    expect(fixture.componentInstance.memory.conflictCount()).toBe(0);
    expect(action).not.toHaveBeenCalled(); action.mockRestore();
  });
  afterEach(() => TestBed.resetTestingModule());

  it('mounts the real dashboard status tab with local-only normal state', async () => {
    const fixture = await render('status');
    expect(fixture.debugElement.query(By.directive(DashboardModalComponent))).toBeTruthy();
    expect(fixture.nativeElement.textContent).toContain('系统仪表盘');
    expect(fixture.nativeElement.textContent).toContain('数据保存在本地');
    expect(fixture.componentInstance.memory.currentUserId()).toBeNull();
  });

  it('shows the queue fixture immediately and the real retry button changes only memory', async () => {
    const fixture = await render('queue');
    const storageWrite = vi.spyOn(Storage.prototype, 'setItem');
    const network = vi.spyOn(globalThis, 'fetch');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.includes('立即同步'));
    expect(button).toBeTruthy();
    expect(fixture.componentInstance.memory.queueSize()).toBe(2);
    button!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance.memory.queueSize()).toBe(0);
    expect(fixture.nativeElement.textContent).toContain('所有操作已同步完成');
    expect(storageWrite).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    storageWrite.mockRestore(); network.mockRestore();
  });

  it('fresh component instances restore the sample after a local interaction', async () => {
    const first = await render('queue');
    await first.componentInstance.memory.processQueue();
    expect(first.componentInstance.memory.queueSize()).toBe(0);
    first.destroy();
    TestBed.resetTestingModule();
    const second = await render('queue');
    expect(second.componentInstance.memory.queueSize()).toBe(2);
  });
  it('renders a ready real failed-operation row and dismisses the clicked action', async () => {
    const fixture = await render('failures');
    expect(fixture.nativeElement.textContent).toContain('演示保存失败');
    expect(fixture.nativeElement.textContent).not.toContain('NaN');
    const selected=fixture.componentInstance.memory.deadLetterQueue()[0];
    const dismiss=vi.spyOn(fixture.componentInstance.memory,'dismissDeadLetter');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.trim() === '忽略');
    expect(button).toBeTruthy(); button!.click(); await fixture.whenStable(); fixture.detectChanges();
    expect(dismiss).toHaveBeenCalledWith(selected.action.id,selected);
    expect(fixture.componentInstance.memory.deadLetterSize()).toBe(0);
    expect(fixture.nativeElement.textContent).toContain('队列为空');
  });
  it('renders a direct result state without performing any dismissal', async () => {
    const fixture = await render('dismissed');
    expect(fixture.componentInstance.memory.deadLetterSize()).toBe(0);
    expect(fixture.nativeElement.textContent).toContain('队列为空');
  });
  it('retains the real failed row when dismissal is not saved', async () => {
    const fixture = await render('dismiss-failed');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.trim() === '忽略');
    button!.click(); await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.deadLetterSize()).toBe(1);
    expect(fixture.nativeElement.textContent).toContain('失败记录已保留');
  });

  it('fresh failed-record visits restore the virtual sample and never call durable storage or network',async()=>{
    const fixture=await render('failures');
    const network=vi.spyOn(globalThis,'fetch');const writes=vi.spyOn(Storage.prototype,'setItem');
    const selected=fixture.componentInstance.memory.deadLetterQueue()[0];
    fixture.componentInstance.memory.dismissDeadLetter(selected.action.id);
    expect(fixture.componentInstance.memory.deadLetterSize()).toBe(0);
    fixture.componentRef.setInput('state','dismissed');fixture.detectChanges();
    fixture.componentRef.setInput('state','failures');fixture.detectChanges();
    expect(fixture.componentInstance.memory.deadLetterSize()).toBe(1);
    expect(network).not.toHaveBeenCalled();expect(writes).not.toHaveBeenCalled();
    network.mockRestore();writes.mockRestore();
  });

});
