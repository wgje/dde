import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { By } from '@angular/platform-browser';
import { DashboardModalComponent } from '../shared/modals/dashboard-modal.component';
import { DemoDashboardPreviewComponent } from './demo-dashboard-preview.component';

async function render(state: string) {
  await TestBed.configureTestingModule({ imports: [DemoDashboardPreviewComponent] }).compileComponents();
  const fixture = TestBed.createComponent(DemoDashboardPreviewComponent);
  fixture.componentRef.setInput('state', state);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return fixture;
}

describe('DemoDashboardPreviewComponent', () => {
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