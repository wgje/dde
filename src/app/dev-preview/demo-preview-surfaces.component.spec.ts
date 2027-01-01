import { TestBed } from '@angular/core/testing';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DemoPreviewSurfacesComponent } from './demo-preview-surfaces.component';
import { DemoPreviewMemoryService } from './demo-preview-memory.service';
import { DockEngineService } from '../../services/dock-engine.service';
import { ProjectStateService } from '../../services/project-state.service';
import * as demoOrigin from '../../utils/demo-workspace-origin';
import { GateService } from '../../services/gate.service';

describe('DemoPreviewSurfacesComponent memory isolation', () => {
  function render(widget: string, state = 'default') {
    TestBed.configureTestingModule({ imports: [DemoPreviewSurfacesComponent] });
    const fixture = TestBed.createComponent(DemoPreviewSurfacesComponent);
    fixture.componentRef.setInput('widget', widget);
    fixture.componentRef.setInput('state', state);
    fixture.detectChanges();
    TestBed.flushEffects();
    fixture.detectChanges();
    return fixture;
  }
  it('keeps follower export reachable without enabling shared Focus writes', () => {
    const fixture = render('focus', 'follower-recovery');
    const backdrop = fixture.nativeElement.querySelector('[data-testid="dock-v3-focus-backdrop"]') as HTMLElement;
    expect(backdrop.classList.contains('active')).toBe(true);
    expect(backdrop.style.pointerEvents).toBe('none');
    (fixture.nativeElement.querySelector('[data-testid="follower-recovery-export"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="follower-recovery-result"]')).not.toBeNull();
    const template = readFileSync(resolve(__dirname, '../features/parking/parking-dock.component.html'), 'utf8');
    expect(template).toContain('[backdropInteractive]="canMutateDock()"');
    fixture.destroy();
  });
  it('shows the follower export result without performing an export', () => {
    const fixture = render('focus', 'follower-exported');
    expect(fixture.nativeElement.querySelector('[data-testid="follower-recovery-result"]')).not.toBeNull();
    expect(fixture.componentInstance.followerRecoveryExported()).toBe(false);
    fixture.destroy();
  });
  it('scopes the parameter grid and neutral setting controls to settings leaves only', () => {
    for (const leaf of ['appearance', 'focus', 'routines', 'transfer', 'siyuan', 'backup']) {
      const source = readFileSync(resolve(__dirname, `../shared/modals/settings-modal-${leaf}.component.ts`), 'utf8');
      expect(source).toContain("styleUrls: ['./settings-section-layout.css']");
    }
    const textSource = readFileSync(resolve(__dirname, '../features/text/components/text-stages.component.ts'), 'utf8');
    expect(textSource).not.toContain('settings-section-layout.css');
  });
  it('keeps help taps separate from setting switches in the mobile settings fixture', () => {
    const fixture = render('settings', 'layout-mobile');
    const host = fixture.nativeElement as HTMLElement;
    const section = host.querySelector('app-settings-modal-focus')!;
    const toggle = section.querySelector('[role="switch"]')!;
    const before = toggle.getAttribute('aria-checked');
    (section.querySelector('app-settings-help-label button') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-checked')).toBe(before);
    expect(section.querySelector('app-settings-help-label button')?.getAttribute('aria-expanded')).toBe('true');
  });
  it('renders the real appearance settings and updates only its local state', () => {
    const fixture = render('settings');
    expect(fixture.nativeElement.querySelector('app-settings-modal-appearance')).not.toBeNull();
    const darkButton = Array.from(fixture.nativeElement.querySelectorAll('button')).find(button => (button as HTMLElement).textContent?.includes('深色')) as HTMLButtonElement;
    darkButton.click(); fixture.detectChanges();
    expect(fixture.componentInstance.colorMode()).toBe('dark');
  });
  it('renders the real status HUD using memory providers instead of root services', () => {
    const fixture = render('status');
    const memory = fixture.debugElement.injector.get(DemoPreviewMemoryService);
    expect(fixture.debugElement.injector.get(DockEngineService)).toBe(memory);
    expect(fixture.nativeElement.querySelector('app-dock-status-machine')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('正在写方案');
  });
  it('shows the leader Focus scrim before collapse and without it in the ready result', () => {
    const before = render('focus', 'leader-collapse-before');
    const beforeScene = before.nativeElement.querySelector('[data-testid="dock-v3-focus-scene"]') as HTMLElement;
    const beforeBackdrop = before.nativeElement.querySelector('[data-testid="dock-v3-focus-backdrop"]') as HTMLElement;
    expect(beforeScene.getAttribute('data-scrim')).toBe('on');
    expect(beforeBackdrop.style.pointerEvents).toBe('auto');
    before.destroy();
    TestBed.resetTestingModule();

    const result = render('focus', 'leader-collapse-result');
    const resultScene = result.nativeElement.querySelector('[data-testid="dock-v3-focus-scene"]') as HTMLElement;
    const resultBackdrop = result.nativeElement.querySelector('[data-testid="dock-v3-focus-backdrop"]') as HTMLElement;
    expect(resultScene.getAttribute('data-scrim')).toBe('off');
    expect(resultBackdrop.style.pointerEvents).toBe('none');
    expect((result.nativeElement.querySelector('app-dock-focus-scene') as HTMLElement).classList.contains('quiet-presentation')).toBe(true);
    result.destroy();
  });

  it('renders the real Gate card with local virtual content', () => {
    const fixture = render('gate');
    expect(fixture.debugElement.injector.get(GateService)).toBe(fixture.componentInstance.memory);
    expect(fixture.nativeElement.textContent).toContain('记下一个想法');
  });
  it('restores a virtual deleted task without root project state', async () => {
    const fixture = render('recovery');
    const memory = fixture.componentInstance.memory;
    expect(fixture.debugElement.injector.get(ProjectStateService)).toBe(memory);
    expect(fixture.nativeElement.querySelector('app-trash-modal')).not.toBeNull();
    const deleted = memory.deletedTasks()[0];
    const restore = fixture.nativeElement.querySelector('button[title="恢复任务"]') as HTMLButtonElement;
    expect(restore).not.toBeNull();
    restore.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(memory.deletedTasks()).toHaveLength(0);
  });
  it('supports the registry aliases and a ready-made restored result', () => {
    const fixture = render('recovery', 'restored');
    expect(fixture.componentInstance.memory.deletedTasks()).toHaveLength(0);
    expect(fixture.componentInstance.memory.tasks().some(task => task.title === '待恢复的演示任务' && !task.deletedAt)).toBe(true);
  });
  it('shows a rejected recovery without removing the deleted task', async () => {
    const fixture = render('recovery', 'failed');
    const memory = fixture.componentInstance.memory;
    (fixture.nativeElement.querySelector('button[title="恢复任务"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(memory.deletedTasks()).toHaveLength(1);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toContain('任务连线已变化，请重新打开恢复计划核对。');
    });
  });
  it('shows the connection refusal on initial mount and retains the deleted task', () => {
    const fixture = render('recovery', 'restore-connection-changed');
    expect(fixture.nativeElement.querySelector('app-trash-modal')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('任务连线已变化，请重新打开恢复计划核对。');
    expect(fixture.componentInstance.memory.deletedTasks()).toHaveLength(1);
  });
  it('renders real daily-slot actions and changes only local progress', async () => {
    const fixture = render('focus', 'daily');
    expect(fixture.nativeElement.querySelector('app-dock-daily-slot')).not.toBeNull();
    const complete = fixture.nativeElement.querySelector('button[aria-label="完成日常任务: 喝一杯水"]') as HTMLButtonElement;
    expect(complete).not.toBeNull();
    complete.click(); await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.availableDailySlots()[0].todayCompletedCount).toBe(2);
  });
  it('opens the real daily-slot add form directly from the ready state', () => {
    const fixture = render('focus', 'daily-add');
    const title = fixture.nativeElement.querySelector('[data-testid="dock-v3-daily-title-input"]') as HTMLInputElement;
    const count = fixture.nativeElement.querySelector('[data-testid="dock-v3-daily-count-input"]') as HTMLInputElement;
    expect(count.inputMode).toBe('numeric');
    title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-daily-title-input"]')).toBe(title);
    expect(title).toBeTruthy();
    expect(count).toBeTruthy();
    expect(title.closest('label.nf-outlined-field')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('日常任务');
    expect(title.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(count.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('每日');
    expect(count.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(count.parentElement?.querySelector('.daily-count-unit')?.textContent?.trim()).toBe('次');
  });
  it('shows daily-completed result without issuing a completion action', () => {
    const fixture = render('focus', 'daily-completed');
    expect(fixture.componentInstance.memory.availableDailySlots()[0].todayCompletedCount).toBe(3);
    expect(fixture.nativeElement.querySelector('button[aria-label="完成日常任务: 喝一杯水"]')).toBeNull();
  });
  it('mounts real fragment scene and daily tasks within a contained surface', () => {
    const fixture = render('focus', 'fragment');
    expect(fixture.nativeElement.querySelector('app-dock-focus-scene')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-dock-daily-slot')).not.toBeNull();
  });
  it('uses extracted real focus preference switches with local state', () => {
    const fixture = render('settings', 'focus');
    const toggle = fixture.nativeElement.querySelector('[data-testid="settings-gate-toggle"]') as HTMLButtonElement;
    toggle.click(); fixture.detectChanges();
    expect(fixture.componentInstance.focusPreferences().gateEnabled).toBe(false);
  });
  it('renders outlined routine title and count fields on first render', () => {
    const fixture = render('settings', 'routines');
    const title = fixture.nativeElement.querySelector('.settings-routine-title') as HTMLElement;
    const count = fixture.nativeElement.querySelector('.settings-routine-count') as HTMLElement;
    expect(title.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('日常任务');
    expect(title.querySelector('input')?.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(count.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('次数');
    expect(count.querySelector('input')?.classList.contains('nf-outlined-field-control')).toBe(true);
  });
  it('uses extracted real routine controls with local progress', async () => {
    const fixture = render('settings', 'routines');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button')).find(button => (button as HTMLElement).textContent?.includes('计 1 次')) as HTMLButtonElement;
    button.click(); await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.availableDailySlots()[0].todayCompletedCount).toBe(2);
  });
  it('does not read or write Storage in the default direct-preview mode', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    read.mockClear(); write.mockClear();
    const fixture = render('settings', 'focus');
    expect(read).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    fixture.destroy(); read.mockRestore(); write.mockRestore();
  });
  it('persists ordinary demo edits only when given an explicit key', () => {
    const origin = vi.spyOn(demoOrigin, 'isDevelopmentDemoWorkspace').mockReturnValue(true);
    const fixture = render('settings', 'focus');
    fixture.componentRef.setInput('persistentKey', 'settings');
    fixture.detectChanges(); TestBed.flushEffects(); fixture.detectChanges();
    fixture.componentInstance.toggleFocus('gateEnabled');
    fixture.detectChanges(); TestBed.flushEffects(); fixture.detectChanges();
    const saved = JSON.parse(localStorage.getItem('nanoflow.demo-preview.settings') ?? '{}');
    expect(saved.focusPreferences.gateEnabled).toBe(false);
    fixture.destroy();
    const second = TestBed.createComponent(DemoPreviewSurfacesComponent);
    second.componentRef.setInput('widget', 'settings'); second.componentRef.setInput('state', 'focus'); second.componentRef.setInput('persistentKey', 'settings');
    second.detectChanges(); TestBed.flushEffects(); second.detectChanges();
    expect(second.componentInstance.focusPreferences().gateEnabled).toBe(false);
    second.destroy(); localStorage.removeItem('nanoflow.demo-preview.settings'); origin.mockRestore();
  });
  it.each(['layout', 'layout-mobile'])('mounts the full real settings grid at a constrained width (%s)', state => {
    const read = vi.spyOn(Storage.prototype, 'getItem');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = render('settings', state);
    const surface = fixture.nativeElement.querySelector('.settings-layout') as HTMLElement;
    const body = surface.querySelector('[data-testid="settings-modal-preview-body"]') as HTMLElement;
    const sections = [...body.children].filter((child): child is HTMLElement => child instanceof HTMLElement && child.matches('app-settings-modal-appearance, app-settings-modal-transfer, app-settings-modal-siyuan, app-settings-modal-focus, app-settings-modal-routines, app-settings-modal-backup'));
    expect(surface.querySelector('[data-testid="settings-modal-preview-header"]')?.textContent).toContain('系统设置');
    const account = surface.querySelector('[data-testid="settings-preview-account"]') as HTMLElement;
    const dashboard = surface.querySelector('[data-testid="settings-preview-dashboard"]') as HTMLElement;
    expect(account.textContent).toContain('预览模式');
    expect(account.classList.contains('border-b')).toBe(true);
    expect(account.classList.contains('bg-white')).toBe(false);
    expect(account.classList.contains('rounded-xl')).toBe(false);
    expect(dashboard.textContent).toContain('系统仪表盘');
    expect(dashboard.classList.contains('bg-slate-100/70')).toBe(true);
    expect(dashboard.classList.contains('border')).toBe(true);
    expect(dashboard.classList.contains('shadow-sm')).toBe(false);
    expect(surface.querySelector('[data-testid="settings-modal-preview-footer"]')?.textContent).toContain('完成');
    expect(body.classList.contains('settings-modal-preview-body')).toBe(true);
    expect(sections.map(section => section.tagName.toLowerCase())).toEqual([
      'app-settings-modal-appearance', 'app-settings-modal-transfer', 'app-settings-modal-siyuan',
      'app-settings-modal-focus', 'app-settings-modal-routines', 'app-settings-modal-backup',
    ]);
    expect(surface.classList.contains('settings-layout-mobile')).toBe(state === 'layout-mobile');
    expect(fixture.nativeElement.querySelectorAll('app-settings-modal-appearance, app-settings-modal-transfer, app-settings-modal-siyuan, app-settings-modal-focus, app-settings-modal-routines, app-settings-modal-backup')).toHaveLength(6);
    for (const host of sections) {
      const section = host.querySelector(':scope > section') as HTMLElement;
      const contents = section.querySelector(':scope > .settings-section-body') as HTMLElement;
      expect(section.classList.contains('settings-section')).toBe(true);
      expect(section.classList.contains('border-t')).toBe(true);
      expect(section.classList.contains('space-y-1')).toBe(true);
      expect(section.querySelector(':scope > h3')?.classList.contains('text-[11px]')).toBe(true);
      expect(contents).not.toBeNull();
      for (const element of [section, contents]) {
        for (const cardClass of ['bg-white', 'dark:bg-stone-800', 'rounded-xl', 'border', 'shadow-sm']) {
          expect(element.classList.contains(cardClass)).toBe(false);
        }
      }
    }
    expect(fixture.nativeElement.querySelectorAll('.settings-transfer-actions')).toHaveLength(4);
    expect(fixture.nativeElement.querySelector('.settings-routines-add-row')).not.toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    fixture.destroy();
    read.mockRestore(); write.mockRestore();
  });
  it('keeps secondary settings copy hidden until a feature name is activated', () => {
    const fixture = render('settings', 'layout');
    const labels = [...fixture.nativeElement.querySelectorAll('app-settings-help-label')].slice(0, 4) as HTMLElement[];
    expect(labels.length).toBeGreaterThanOrEqual(4);
    expect(labels.every(label => label.querySelector('button')?.getAttribute('aria-expanded') === 'false')).toBe(true);
    const trigger = labels[1].querySelector('button') as HTMLButtonElement;
    trigger.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    trigger.click(); fixture.detectChanges();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(labels[1].querySelector('[role=\"tooltip\"]')?.getAttribute('aria-hidden')).toBe('false');
    fixture.destroy();
  });
  it('uses the real data-transfer section without opening a file chooser', () => {
    const fixture = render('settings', 'data');
    const fileRead = vi.spyOn(HTMLInputElement.prototype, 'click');
    const button = fixture.nativeElement.querySelector('[data-testid="settings-data-safety-restore"]') as HTMLButtonElement;
    const deviceOriginal = fixture.nativeElement.querySelector('[data-testid="settings-device-local-original-export"]') as HTMLButtonElement;
    expect(deviceOriginal).not.toBeNull();
    expect(deviceOriginal.disabled).toBe(false);
    expect(deviceOriginal.textContent).toContain('设备原件');
    button.click(); fixture.detectChanges(); TestBed.flushEffects(); fixture.detectChanges();
    expect(fixture.componentInstance.restoreStep()).toBe('preview');
    expect(fileRead).not.toHaveBeenCalled();
    fileRead.mockRestore();
  });
  it('walks the real dual-source evidence hold preview without file or storage access', () => {
    const fixture = render('settings', 'retry-hold-preview');
    const fileRead = vi.spyOn(HTMLInputElement.prototype, 'click');
    const summary = fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-summary"]') as HTMLElement;
    const changed = fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-changed"]') as HTMLElement;
    const details = fixture.nativeElement.querySelector('details') as HTMLElement;
    const exportButton = fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-export"]') as HTMLButtonElement;
    expect(summary.textContent).toContain('两个来源均已读取');
    expect(summary.textContent).toContain('待核对差异 2 项');
    expect(details.textContent).toContain('IDB 2');
    expect(details.textContent).toContain('共同 1');
    expect(details.textContent).toContain('同操作 1');
    expect(changed.textContent).toContain('actionQueueSupersessions');
    expect(exportButton.classList.contains('min-h-11')).toBe(true);
    expect(exportButton.classList.contains('min-w-11')).toBe(true);
    (fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-import"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(fileRead).not.toHaveBeenCalled();
    expect(fixture.componentInstance.retryHoldStep()).toBe('preview');
    (fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-confirm"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    const result = fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-result"]') as HTMLElement;
    expect(result.textContent).toContain('未写回待同步队列');
    expect(fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-reexport"]')).not.toBeNull();
    fileRead.mockRestore();
    fixture.destroy();
  });
  it('shows the dual-source hold result directly without performing restore', () => {
    const fixture = render('settings', 'retry-hold-done');
    const result = fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-result"]') as HTMLElement;
    expect(result.textContent).toContain('未写回待同步队列');
    expect(fixture.componentInstance.retryHoldStep()).toBe('done');
    expect(fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-confirm"]')).toBeNull();
    fixture.destroy();
  });
  it('walks the saved dual-source hold list from the collapsed entry to checked export', () => {
    const fixture = render('settings', 'retry-hold-saved-before');
    const fileRead = vi.spyOn(HTMLInputElement.prototype, 'click');
    const toggle = fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-saved-toggle"]') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.classList.contains('min-h-11')).toBe(true);
    expect(toggle.classList.contains('min-w-11')).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-saved-panel"]')).toBeNull();

    toggle.click(); fixture.detectChanges(); TestBed.flushEffects(); fixture.detectChanges();
    const panel = fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-saved-panel"]') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.querySelectorAll('[data-testid="settings-retry-hold-saved-item"]')).toHaveLength(2);
    expect(panel.textContent).toContain(`sha256:${'1'.repeat(12)}…`);
    expect(panel.textContent).not.toContain('IDB ');
    expect(panel.textContent).not.toContain('差异');

    (panel.querySelector('[data-testid="settings-retry-hold-saved-export"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(panel.querySelector('[data-testid="settings-retry-hold-saved-notice"]')?.textContent).toContain('已核对并导出原包（虚拟）');
    (panel.querySelector('[data-testid="settings-retry-hold-saved-load-more"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(panel.querySelectorAll('[data-testid="settings-retry-hold-saved-item"]')).toHaveLength(4);
    expect(panel.querySelector('[data-testid="settings-retry-hold-saved-load-more"]')).toBeNull();
    (panel.querySelector('[data-testid="settings-retry-hold-saved-close"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-saved-panel"]')).toBeNull();
    expect(fileRead).not.toHaveBeenCalled();
    fileRead.mockRestore();
    fixture.destroy();
  });
  it('shows the saved dual-source hold list directly without performing export', () => {
    const fixture = render('settings', 'retry-hold-saved-result');
    const panel = fixture.nativeElement.querySelector('[data-testid="settings-retry-hold-saved-panel"]') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.querySelectorAll('[data-testid="settings-retry-hold-saved-item"]')).toHaveLength(2);
    expect(panel.querySelector('[data-testid="settings-retry-hold-saved-notice"]')).toBeNull();
    expect(fixture.componentInstance.retryHoldSaved()).toMatchObject({
      open: true,
      items: [expect.stringContaining('sha256:'), expect.stringContaining('sha256:')],
      nextCursor: expect.stringContaining('sha256:'),
      notice: '',
    });
    fixture.destroy();
  });
  it('walks the real backup section using virtual list and restore state', () => {
    const fixture = render('settings', 'backup-list');
    expect(fixture.nativeElement.querySelector('app-settings-modal-backup')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('2 KB');
    fixture.componentInstance.selectedBackup.set(0);
    fixture.componentInstance.backupAction('preview'); fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('即将恢复');
    fixture.componentInstance.backupAction('confirm'); fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('虚拟恢复完成');
  });
  it('renders all real SiYuan connection modes without a network request', () => {
    const fixture = render('settings', 'siyuan-cache');
    const mode = fixture.nativeElement.querySelector('[data-testid="siyuan-runtime-mode-select"]') as HTMLSelectElement;
    expect(mode.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('连接方式');
    expect(mode.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="siyuan-base-url-input"]').disabled).toBe(true);
    fixture.componentInstance.siyuanAction('test'); fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('没有网络请求');
  });
  it('mounts the real trash and leaves the example unchanged until the reviewed structure is confirmed', async () => {
    const fixture = render('recovery', 'structure-before');
    const component = fixture.nativeElement.querySelector('app-trash-modal') as HTMLElement;
    const start = component.querySelector('button[title="恢复任务"]') as HTMLButtonElement;
    expect(start).not.toBeNull();
    start.click();
    await fixture.whenStable();
    fixture.detectChanges();
    const plan = await vi.waitFor(() => {
      fixture.detectChanges();
      const renderedPlan = component.querySelector('[data-testid="trash-structure-plan"]') as HTMLElement;
      expect(renderedPlan).not.toBeNull();
      return renderedPlan;
    });
    expect(plan.textContent).toContain('保留的演示子任务');
    expect(fixture.componentInstance.memory.deletedTasks()).toHaveLength(1);
    (plan.querySelector('button') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();
    const memory = fixture.componentInstance.memory;
    await vi.waitFor(() => expect(memory.deletedTasks()).toHaveLength(0));
    const child = memory.tasks().find(task => task.title === '保留的演示子任务')!;
    const root = memory.tasks().find(task => task.title === '待恢复的演示任务')!;
    expect(child).toMatchObject({ parentId: root.id, stage: 2 });
    expect(memory.activeProject().connections).toMatchObject([{ source: root.id, target: child.id }]);
  });

  it('mounts the full restore result without performing a recovery action', () => {
    const fixture = render('recovery', 'structure-restored');
    const memory = fixture.componentInstance.memory;
    const root = memory.tasks().find(task => task.title === '待恢复的演示任务')!;
    const child = memory.tasks().find(task => task.parentId === root.id)!;
    expect(fixture.nativeElement.querySelector('app-trash-modal')).not.toBeNull();
    expect(memory.deletedTasks()).toHaveLength(0);
    expect(memory.activeProject().connections).toMatchObject([{ source: root.id, target: child.id }]);
  });

  it('offers an isolated task recovery when the historic structure is missing', async () => {
    const fixture = render('recovery', 'standalone-before');
    const root = fixture.componentInstance.memory.deletedTasks()[0];
    const start = fixture.nativeElement.querySelector('button[title="恢复任务"]') as HTMLButtonElement;
    start.click();
    const confirm = await vi.waitFor(() => {
      fixture.detectChanges();
      const button = fixture.nativeElement.querySelector('[data-testid="trash-standalone-plan"] button') as HTMLButtonElement;
      expect(button.textContent?.trim()).toBe('仅恢复任务');
      return button;
    });
    confirm.click();
    await vi.waitFor(() => expect(fixture.componentInstance.memory.tasks().find(task => task.id === root.id))
      .toMatchObject({ deletedAt: null, parentId: null, stage: null }));
  });

  it('restores just the root after a child moved and leaves the child at its new parent', async () => {
    const fixture = render('recovery', 'structure-changed');
    const memory = fixture.componentInstance.memory;
    const root = memory.deletedTasks()[0];
    const child = memory.tasks().find(task => task.parentId !== null)!;
    (fixture.nativeElement.querySelector('button[title="恢复任务"]') as HTMLButtonElement).click();
    const plan = await vi.waitFor(() => {
      fixture.detectChanges();
      const plan = fixture.nativeElement.querySelector('[data-testid="trash-standalone-plan"]') as HTMLElement;
      expect(plan?.textContent).toContain('子任务保留当前位置');
      return plan;
    });
    (plan.querySelector('button') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(memory.tasks().find(task => task.id === root.id))
      .toMatchObject({ deletedAt: null, stage: null }));
    expect(memory.tasks().find(task => task.id === child.id)).toBe(child);
  });

  it('shows the root-only result on initial mount without replaying the action', () => {
    const fixture = render('recovery', 'standalone-restored');
    expect(fixture.nativeElement.querySelector('app-trash-modal')).not.toBeNull();
    expect(fixture.componentInstance.memory.deletedTasks()).toHaveLength(0);
    expect(fixture.componentInstance.memory.tasks().some(task => task.parentId !== null)).toBe(true);
  });

  it('starts a new component with a new baseline and does not retain previous edits', async () => {
    const first = render('recovery');
    await first.componentInstance.memory.restoreTask(first.componentInstance.memory.deletedTasks()[0].id);
    first.destroy();
    const second = TestBed.createComponent(DemoPreviewSurfacesComponent);
    expect(second.componentInstance.memory.deletedTasks()).toHaveLength(1);
    expect(second.componentInstance.memory.projectId).not.toBe(first.componentInstance.memory.projectId);
    second.destroy();
  });
});
