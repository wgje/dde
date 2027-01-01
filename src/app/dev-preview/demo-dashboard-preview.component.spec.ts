import { ConflictModalComponent } from '../shared/modals/conflict-modal.component';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { By } from '@angular/platform-browser';
import { DashboardModalComponent, RESYNC_UI_TIMEOUT_MS } from '../shared/modals/dashboard-modal.component';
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

/** Angular's whenStable does not track the export promise chain; drain it explicitly. */
async function settleExport(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

describe('DemoDashboardPreviewComponent', () => {
  it('mounts the historical position recovery choice and shows local completion only after a click', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const fixture = await render('queue-position-recovery');
    try {
      const row = fixture.nativeElement.querySelector('[data-testid="historical-position-recovery"]');
      const button = row?.querySelector('button');
      expect(row?.textContent).toContain('检查流程图');
      expect(button?.disabled).toBe(false);
      button!.click();
      await settleExport();
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-testid="historical-position-recovery"]')).toBeNull();
      const result = fixture.nativeElement.querySelector('[data-testid="manual-sync-result"]');
      expect(result?.textContent).toContain('位置已保存');
      expect(network).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
    }
  });

  it('opens the historical recovery result without running the action', async () => {
    const fixture = await render('queue-position-recovery-result');
    try {
      expect(fixture.nativeElement.querySelector('[data-testid="manual-sync-result"]')?.textContent).toContain('位置已保存');
      expect(fixture.nativeElement.querySelector('[data-testid="historical-position-recovery"]')).toBeNull();
    } finally {
      fixture.destroy();
    }
  });

  it('mounts a completed pass with current counts and never replays on a result link', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const fixture = await render('queue-completed-result');
    try {
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
      const banner = fixture.nativeElement.querySelector('[data-testid="manual-sync-result"]');
      expect(banner.textContent).toContain('本次已同步 1 项');
      expect(banner.textContent).not.toContain('另有 1 项');
      expect(banner.querySelector('button')).toBeNull();
      fixture.componentInstance.memory.conflictCount.set(1);
      fixture.detectChanges();
      expect(banner.textContent).toContain('冲突与历史记录待确认');
      expect(banner.querySelector('button')).toBeNull();
      fixture.componentInstance.memory.conflictCount.set(0);
      fixture.detectChanges();
      expect(banner.querySelector('button')).toBeNull();
      expect(dashboard.manualSyncResult()?.title).toBe('本次已同步 1 项');
      expect(network).not.toHaveBeenCalled();
    } finally { fixture.destroy(); network.mockRestore(); }
  });
  it('mounts the real queue waiting stage without starting a replay', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    try {
      const fixture = await render('queue-retrying-dark');
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
      expect(dashboard.activeTab()).toBe('queue');
      expect(dashboard.manualSyncStage()).toBe('正在重试未确认更改…');
      const button = [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.includes('正在重试未确认更改'));
      expect(button?.disabled).toBe(true);
      expect(fixture.componentInstance.memory.queueSize()).toBe(2);
      expect(network).not.toHaveBeenCalled();
      fixture.destroy();
    } finally { network.mockRestore(); }
  });

  it('restores the real resync button after the bounded preview timeout', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const fixture = await render('resync-timeout-before');
    const refresh = vi.spyOn(fixture.componentInstance.memory, 'refreshConflictSnapshot');
    try {
      const button = fixture.nativeElement.querySelector('[data-testid="dashboard-conflict-refresh"]') as HTMLButtonElement;
      expect(button.textContent).toContain('重新读取云端');
      vi.useFakeTimers();
      button.click();
      fixture.detectChanges();
      expect(button.disabled).toBe(true);
      expect(button.textContent).toContain('正在读取');
      expect(refresh).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.any(AbortSignal));

      await vi.advanceTimersByTimeAsync(RESYNC_UI_TIMEOUT_MS);
      fixture.detectChanges();
      expect(button.disabled).toBe(false);
      expect(button.textContent).toContain('重新读取云端');
      expect(fixture.componentInstance.memory.message()).toContain('云端结果尚未确认');
      expect(fixture.nativeElement.querySelector('[data-testid="manual-sync-result"]')?.textContent)
        .toContain('同步暂时未完成');
      expect(network).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      fixture.destroy();
      network.mockRestore();
    }
  });

  it('mounts the resync-unconfirmed result without starting synchronization', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const fixture = await render('resync-timeout-result');
    try {
      const button = fixture.nativeElement.querySelector('[data-testid="dashboard-conflict-refresh"]') as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(button.textContent).toContain('重新读取云端');
      expect(fixture.componentInstance.memory.message()).toContain('云端结果尚未确认');
      expect(fixture.nativeElement.querySelector('[data-testid="manual-sync-result"]')?.textContent)
        .toContain('云端结果尚未确认');
      expect(network).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
    }
  });

  it('mounts the manual historical-review result without executing a remote write', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const fixture = await render('review-sync-result');
    try {
      const button = fixture.nativeElement.querySelector('[data-testid="dashboard-retry-all"]') as HTMLButtonElement;
      expect(button).toBeTruthy();
      expect(button.textContent).toContain('核对并同步');
      expect(fixture.nativeElement.querySelector('[data-testid="manual-sync-result"]')?.textContent)
        .toContain('历史记录已核对 1 条');
      expect(network).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
    }
  });

  it('reconciles exported historical evidence through the real sync button using preview memory only', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('review-sync-before');
    try {
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
      const recovery = vi.spyOn(fixture.componentInstance.memory, 'recoverLegacyTaskUpsertReview');
      const process = vi.spyOn(fixture.componentInstance.memory, 'processQueue');
      const button = fixture.nativeElement.querySelector('[data-testid="dashboard-retry-all"]') as HTMLButtonElement;
      expect(button).toBeTruthy();
      expect(button.textContent).toContain('核对并同步');
      button.click();
      await vi.waitFor(() => expect(dashboard.isRetrying()).toBe(false));
      fixture.detectChanges();
      expect(recovery).toHaveBeenCalledOnce();
      expect(process).toHaveBeenCalledTimes(2);
      expect(dashboard.manualSyncResult()?.message).toContain('历史记录已核对 1 条');
      expect(dashboard.manualSyncResult()?.message).toContain('云端匹配 1 条');
      expect(fixture.componentInstance.memory.getLegacyReviewArchive()).toHaveLength(1);
      expect(network).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      storage.mockRestore();
    }
  });

  it.each(['conflicts-dark', 'conflicts-empty-dark', 'conflicts-empty-light'])(
    'mounts the themed real conflict surface in %s', async state => {
      const fixture = await render(state);
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('.dashboard-preview')?.getAttribute('data-color-mode'))
        .toBe(state.endsWith('-dark') ? 'dark' : 'light');
      expect(element.querySelector('.conflict-app-title')?.textContent).toBe('同步冲突');
      if (state.startsWith('conflicts-empty')) {
        expect(element.querySelector('[data-testid="conflict-empty"]')).toBeTruthy();
        const queue = element.querySelector('.conflict-empty-queue') as HTMLButtonElement;
        expect(queue.textContent).toContain('38');
        queue.click(); fixture.detectChanges();
        expect(element.querySelector('[data-testid="conflict-empty"]')).toBeNull();
        expect(fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance.activeTab()).toBe('queue');
      } else {
        expect(element.querySelector('app-conflict-task-diff')).toBeTruthy();
      }
      fixture.destroy();
    },
  );
  it('renders the real conflict read failure guard without an empty success state', async () => {
    const fixture = await render('conflicts-read-error');
    try {
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid="conflict-read-pending"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-empty"]')).toBeNull();
      expect(element.textContent).toContain('冲突详情读取失败');
    } finally { fixture.destroy(); }
  });

  it.each([
    'safety-export-safe', 'safety-export-identity', 'safety-export-failure', 'safety-export-evidence-failure',
    'safety-export-retry-inspect', 'safety-export-identity-result', 'safety-export-failure-result',
    'safety-export-evidence-failure-result', 'safety-export-retry-inspect-result',
  ])(
    'mounts the real export panel in %s without creating a download on page load', async state => {
      const createObjectURL = vi.fn(() => 'blob:preview');
      vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      const network = vi.spyOn(globalThis, 'fetch');
      const storage = vi.spyOn(Storage.prototype, 'setItem');
      try {
        const fixture = await render(state);
        expect(fixture.nativeElement.querySelector('[data-testid="demo-dashboard-preview"]')).toBeTruthy();
        expect(fixture.componentInstance.memory.deadLetterSize()).toBe(1);
        // Opening a result link must never perform the export.
        expect(click).not.toHaveBeenCalled();
        expect(createObjectURL).not.toHaveBeenCalled();
        expect(network).not.toHaveBeenCalled();
        expect(storage).not.toHaveBeenCalled();
        fixture.destroy();
      } finally { vi.unstubAllGlobals(); }
    });

  it.each([
    ['safety-export-identity-result', '原始证据已导出；不可直接恢复'],
    ['safety-export-failure-result', '完整恢复包导出失败'],
    ['safety-export-evidence-failure-result', '完整恢复包导出失败'],
    ['safety-export-retry-inspect-result', '原始证据已导出（读取不完整）'],
  ] as const)('%s renders the outcome on open and performs no export', async (state, expected) => {
    const createObjectURL = vi.fn(() => 'blob:preview');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const open = vi.spyOn(indexedDB, 'open');
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    try {
      const fixture = await render(state);
      expect(fixture.componentInstance.memory.message()).toContain(expected);
      expect(fixture.nativeElement.textContent).toContain(expected);
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
      fixture.destroy();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    ['safety-export-safe', 1, '完整恢复包已导出'],
    ['safety-export-identity', 1, '原始证据已导出；不可直接恢复'],
    ['safety-export-retry-inspect', 1, '原始证据已导出（读取不完整）'],
    ['safety-export-failure', 0, '完整恢复包导出失败'],
    ['safety-export-evidence-failure', 0, '完整恢复包导出失败'],
  ] as const)('%s runs the real export button and reports %s', async (state, downloads, expected) => {
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:preview');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      const fixture = await render(state);
      const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
        .find(item => item.textContent?.includes('完整恢复包'));
      expect(button, 'real export button').toBeTruthy();
      button!.click();
      await settleExport(); fixture.detectChanges();
      expect(click).toHaveBeenCalledTimes(downloads);
      expect(fixture.componentInstance.memory.message()).toContain(expected);
      if (state === 'safety-export-retry-inspect') {
        const downloaded = createObjectURL.mock.calls[0]?.[0] as Blob;
        expect(await downloaded.text()).toContain('"restorable": false');
      }
      if (downloads === 0) expect(fixture.componentInstance.memory.message()).not.toContain('已导出');
      fixture.destroy();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['decision-pending', 'decision-ready'])('keeps the stored decision when preview cannot perform remote settlement for %s', async state => {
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
        expect(fixture.componentInstance.memory.message()).toContain('原决策尚未完成');
      });
      await fixture.whenStable(); fixture.detectChanges();
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
      expect(await fixture.componentInstance.memory.getAllConflicts()).toEqual(before);
      expect(fixture.nativeElement.textContent).toContain('原决策尚未完成');
      expect(network).not.toHaveBeenCalled(); expect(storage).not.toHaveBeenCalled();
    } finally { network.mockRestore(); storage.mockRestore(); }
  });

  it('mounts the strict-v1 blocked state immediately without merging, downloading or writing storage', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const storageSet = vi.spyOn(Storage.prototype, 'setItem');
    const storageRemove = vi.spyOn(Storage.prototype, 'removeItem');
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL');
    const fixture = await render('conflicts-strict-v1-blocked');
    try {
      const blocked = fixture.nativeElement.querySelector('[data-testid="conflict-merge-blocked"]') as HTMLElement;
      expect(blocked).toBeTruthy();
      expect(blocked.textContent).toContain('无法安全合并连接');
      expect(fixture.nativeElement.textContent).not.toContain('解决冲突时发生意外错误');
      expect(fixture.nativeElement.textContent).not.toContain('冲突已处理');

      expect(fixture.nativeElement.querySelector('[data-testid="conflict-merge-blocked-endpoint"]')).toBeNull();

      // 首屏即三个可达决策 + 导出，且都不需要先执行合并
      expect(fixture.nativeElement.querySelector('[data-testid="conflict-merge-blocked-local"]')).toBeTruthy();
      expect(fixture.nativeElement.querySelector('[data-testid="conflict-merge-blocked-remote"]')).toBeTruthy();
      expect(fixture.nativeElement.querySelector('[data-testid="conflict-merge-blocked-export"]')).toBeTruthy();
      expect(fixture.nativeElement.querySelector('[data-testid="conflict-merge-blocked-retry"]')).toBeTruthy();
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);

      expect(network).not.toHaveBeenCalled();
      expect(storageSet).not.toHaveBeenCalled();
      expect(storageRemove).not.toHaveBeenCalled();
      expect(createObjectUrl).not.toHaveBeenCalled();

      // Blocked is the default state on open: exactly one of each reachable action,
      // no duplicated entry points and no invalid suggestion/selection entrances.
      for (const id of ['retry', 'local', 'remote', 'export']) {
        expect(fixture.nativeElement.querySelectorAll(`[data-testid="conflict-merge-blocked-${id}"]`).length).toBe(1);
      }
      const allButtons = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
        .filter(button => !blocked.contains(button));
      expect(allButtons.some(button => ("应用系统建议" + '|' + "逐任务选择").split('|').some(text => (button.textContent ?? '').includes(text)))).toBe(false);
      expect(fixture.nativeElement.querySelector('[data-testid="conflict-project-choices"]')).toBeNull();
      expect(blocked.textContent).not.toContain("智能诊断");
      expect(blocked.textContent).not.toContain("合并保留两边");

      // Connection identifiers and internal diagnostics never appear on the customer surface.
      const technical = blocked.querySelector('[data-testid="conflict-merge-blocked-technical"]');
      expect(technical).toBeNull();
      expect(blocked.textContent).not.toContain('CONNECTION_MERGE_BLOCKED');

      // The blocked state uses one compact action grid instead of oversized card controls.
      const actions = blocked.querySelector('.conflict-action-grid--four') as HTMLElement;
      expect(actions).toBeTruthy();
      for (const id of ['retry', 'local', 'remote', 'export']) {
        const button = blocked.querySelector(`[data-testid="conflict-merge-blocked-${id}"]`) as HTMLButtonElement;
        expect(button.classList.contains('conflict-button')).toBe(true);
        expect(button.classList.contains('min-h-11')).toBe(false);
      }

      // The reachable local action really works (still readable diff, no recommendation UI).
      expect(fixture.nativeElement.querySelector('app-conflict-task-diff')).toBeTruthy();
      const localButton = blocked.querySelector('[data-testid="conflict-merge-blocked-local"]') as HTMLButtonElement;
      expect(localButton.disabled).toBe(false);
      expect(createObjectUrl).not.toHaveBeenCalled();
    } finally {
      network.mockRestore(); storageSet.mockRestore(); storageRemove.mockRestore(); createObjectUrl.mockRestore();
      fixture.destroy();
    }
  });


  it('clicking export in the real blocked preview downloads an artifact with no authFence leak', async () => {
    let downloaded: Blob | null = null;
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn((blob: Blob) => { downloaded = blob; return 'blob:evidence'; }),
      revokeObjectURL: vi.fn(),
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const fixture = await render('conflicts-strict-v1-blocked');
    try {
      const originalConflicts = structuredClone(await fixture.componentInstance.memory.getAllConflicts());
      const button = fixture.nativeElement.querySelector('[data-testid="conflict-merge-blocked-export"]') as HTMLButtonElement;
      expect(button).toBeTruthy();
      button.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(click).toHaveBeenCalledTimes(1);
      }, { timeout: 20000, interval: 25 });

      expect(click).toHaveBeenCalledTimes(1);
      expect(fixture.componentInstance.memory.message()).toContain('\u5DF2\u5BFC\u51FA');
      expect(downloaded).not.toBeNull();
      const artifact = JSON.parse(await (downloaded as unknown as Blob).text()) as Record<string, unknown>;
      const text = JSON.stringify(artifact);
      expect(artifact['exportKind']).toBe('conflict-original-evidence');
      expect(artifact['restorable']).toBe(false);
      // The memory-only raw fence never enters the artifact (its digest is allowed).
      const mergeFailure = artifact['mergeFailure'] as Record<string, unknown>;
      expect(mergeFailure).not.toHaveProperty('authFence');
      expect(mergeFailure).not.toHaveProperty('sessionGeneration');
      expect(text).not.toContain('"authFence":');
      expect(text).not.toContain('nanoflow-demo-fence');
      // Real sources are present in the signed body and agree with the summary.
      const summary = artifact['conflict'] as { projectId: string };
      const sources = artifact['sources'] as { indexedDb?: { record?: { projectId?: string } } };
      expect(sources.indexedDb?.record?.projectId).toBe(summary.projectId);
      expect((artifact['integrity'] as { canonicalSha256?: string }).canonicalSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
      // New exports must declare the locale-independent algorithm, not v1.
      const integrity = artifact['integrity'] as { canonicalization?: string; canonicalByteLength?: number };
      expect(integrity.canonicalization).toBe('json-stable-key-sort-v1-utf16');
      expect(integrity.canonicalization).not.toBe('json-stable-key-sort-v1');
      expect(integrity.canonicalByteLength).toBeGreaterThan(0);
      // Exporting evidence is not conflict settlement: both sources remain inspectable.
      expect(await fixture.componentInstance.memory.getAllConflicts()).toEqual(originalConflicts);
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
      expect(fixture.nativeElement.querySelector('[data-testid="conflict-merge-blocked"]')).toBeTruthy();
    } finally {
      click.mockRestore();
      vi.unstubAllGlobals();
      fixture.destroy();
    }
  });

  it('keeps conflict header actions compact and exposes the queue entry', async () => {
    const fixture = await render('conflicts');
    const close = fixture.nativeElement.querySelector('[data-testid="dashboard-close"]') as HTMLButtonElement;
    const resync = fixture.nativeElement.querySelector('[data-testid="dashboard-conflict-refresh"]') as HTMLButtonElement;
    expect(fixture.nativeElement.textContent).toContain('同步冲突');
    expect(close.classList.contains('conflict-icon-button')).toBe(true);
    expect(close.getAttribute('aria-label')).toBe('关闭');
    expect(resync.classList.contains('conflict-button')).toBe(true);
    expect(resync.classList.contains('min-h-11')).toBe(false);
    expect(fixture.nativeElement.textContent).toContain('队列');
  });

  it('mounts an explicit unconfirmed result with the conflict intact and no writes', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('conflicts-preview-unconfirmed');
    expect(fixture.debugElement.query(By.directive(DashboardModalComponent))).toBeTruthy();
    expect(fixture.componentInstance.memory.message()).toContain('云端未执行同步');
    expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
    expect(await fixture.componentInstance.memory.getAllConflicts()).toHaveLength(1);
    expect(network).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    network.mockRestore(); storage.mockRestore();
  });

  it('keeps the conflict after a selective choice because preview has no remote settlement', async () => {
    const fixture = await render('conflicts');
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const taskDiff = fixture.debugElement.query(By.directive(ConflictTaskDiffComponent));
    expect(taskDiff).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[data-testid="conflict-toggle-selective"]')).toBeNull();
    expect((fixture.nativeElement.querySelector('[data-testid="conflict-apply-selective"]') as HTMLButtonElement).disabled).toBe(true);
    const remoteChoice = fixture.nativeElement.querySelector('[data-testid^="conflict-task-resolution-"][data-testid$="-remote"]') as HTMLButtonElement;
    expect(remoteChoice).toBeTruthy();
    remoteChoice.click();
    fixture.detectChanges();
    const apply = fixture.nativeElement.querySelector('[data-testid="conflict-apply-selective"]') as HTMLButtonElement;
    expect(apply).toBeTruthy();
    expect(apply.disabled).toBe(false);
    apply.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
    });
    expect(await fixture.componentInstance.memory.getAllConflicts()).toHaveLength(1);
    expect(network).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    network.mockRestore();
    storage.mockRestore();
  });

  it.each([
    ['conflicts-design', 'light', false],
    ['conflicts-design-dark', 'dark', false],
    ['conflicts-design-result', 'light', true],
  ] as const)(
    'mounts the restrained real conflict surface in %s without automatic writes',
    async (state, mode, isResult) => {
      const network = vi.spyOn(globalThis, 'fetch');
      const storage = vi.spyOn(Storage.prototype, 'setItem');
      const fixture = await render(state);
      try {
        const element = fixture.nativeElement as HTMLElement;
        expect(element.querySelector('.dashboard-preview')?.getAttribute('data-color-mode')).toBe(mode);
        expect(element.querySelector('.conflict-design')).toBeTruthy();
        expect(element.querySelector('.conflict-app-title')?.textContent).toBe('同步冲突');
        expect(element.querySelector('app-conflict-task-diff')).toBeTruthy();
        expect(element.querySelectorAll('.task-card')).toHaveLength(2);
        expect(element.querySelectorAll('[data-testid^="conflict-task-resolution-"]')).toHaveLength(4);
        expect(element.querySelectorAll('[data-testid="conflict-apply-selective"]')).toHaveLength(1);
        expect(element.querySelector('.task-scroll')?.classList.contains('overflow-y-auto')).toBe(false);
        if (isResult) {
          expect(fixture.componentInstance.memory.message()).toContain('云端未执行同步');
          expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
          expect(await fixture.componentInstance.memory.getAllConflicts()).toHaveLength(1);
        } else {
          expect(fixture.componentInstance.memory.message()).toBe('');
        }
        expect(network).not.toHaveBeenCalled();
        expect(storage).not.toHaveBeenCalled();
      } finally {
        fixture.destroy();
        network.mockRestore();
        storage.mockRestore();
      }
    },
  );
  it('mounts the zero-difference aligned conflict with one evidence-retaining confirmation action', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('conflicts-aligned');
    try {
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('.conflict-design')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-summary-line"]')?.textContent?.trim()).toBe('内容一致');
      expect(element.querySelector('[data-testid="conflict-task-section-title"]')?.textContent?.trim()).toBe('内容一致');
      expect(element.querySelectorAll('[data-testid^="conflict-task-resolution-"]').length).toBe(0);
      expect(element.querySelector('[data-testid="conflict-aligned-summary"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-aligned-pending-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-apply-selective"]')).toBeNull();
      const confirm = element.querySelector('[data-testid="conflict-confirm-aligned"]') as HTMLButtonElement;
      expect(confirm).toBeTruthy();
      expect(confirm.disabled).toBe(false);
      expect(element.textContent).toContain('本地与云端内容一致');
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
      expect(dashboard.conflictItems()[0].operationConflictSummaries[0].attemptedLocalSummary)
        .toContain('更早的失败写入任务');
      confirm.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(fixture.componentInstance.memory.message()).toContain('尚不能确认一致');
      });
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
      expect(await fixture.componentInstance.memory.getAllConflicts()).toHaveLength(1);
      expect(network).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      storage.mockRestore();
    }
  });

  it('opens the aligned-conflict result link without executing the confirmation action', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('conflicts-aligned-result');
    try {
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid="conflict-aligned-summary"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-confirm-aligned"]')).toBeTruthy();
      expect(fixture.componentInstance.memory.message()).toContain('原冲突与操作证据仍保留');
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
      expect(await fixture.componentInstance.memory.getAllConflicts()).toHaveLength(1);
      expect(network).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      storage.mockRestore();
    }
  });

  it.each([
    ['conflicts-metadata-only', '项目名称', '项目元数据差异（云端）'],
    ['conflicts-connection-only', '关系标题', '云端关系标题'],
  ] as const)(
    'shows project and connection-only differences through the executable whole-project footer in %s',
    async (state, fieldLabel, remoteValue) => {
      const network = vi.spyOn(globalThis, 'fetch');
      const storage = vi.spyOn(Storage.prototype, 'setItem');
      const resolve = vi.spyOn(DemoDashboardMemoryService.prototype, 'resolveConflict');
      const fixture = await render(state);
      try {
        const element = fixture.nativeElement as HTMLElement;
        const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
        const conflict = dashboard.conflictItems()[0];
        expect(conflict.contentAnalysis?.taskDiffs).toEqual([]);
        expect(conflict.contentAnalysis?.blockingIssues).toEqual([]);
        expect(dashboard.conflictChoiceCount(conflict)).toBe(0);
        expect(dashboard.canShowSelectiveFooter(conflict)).toBe(false);
        expect(dashboard.canShowWholeProjectFooter(conflict)).toBe(true);
        expect(element.querySelector('[data-testid="conflict-current-content-differences"]')).toBeTruthy();
        expect(element.textContent).toContain(fieldLabel);
        expect(element.textContent).toContain(remoteValue);
        expect(element.querySelector('[data-testid="conflict-selection-summary"]')).toBeNull();
        expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeTruthy();
        expect(element.querySelector('[data-testid="conflict-footer-local"]')).toBeTruthy();
        expect(element.querySelector('[data-testid="conflict-footer-remote"]')).toBeTruthy();
        expect(element.querySelector('[data-testid="conflict-footer-merge"]')).toBeTruthy();
        expect(element.querySelector('[data-testid="conflict-field-evidence-historical"]')).toBeTruthy();
        if (state === 'conflicts-connection-only') {
          expect(element.querySelector('[data-testid="conflict-summary-line"]')?.textContent?.trim())
            .toBe('连接有差异');
        }
        if (state === 'conflicts-metadata-only') {
          (element.querySelector('[data-testid="conflict-footer-local"]') as HTMLButtonElement).click();
          await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
          fixture.detectChanges();
          expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
        } else {
          expect(resolve).not.toHaveBeenCalled();
        }
        expect(network).not.toHaveBeenCalled();
        expect(storage).not.toHaveBeenCalled();
      } finally {
        fixture.destroy();
        resolve.mockRestore();
        network.mockRestore();
        storage.mockRestore();
      }
    },
  );

  it('shows exact queue blockers and completes the in-memory queue before aligned confirmation', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('conflicts-queue-blocked');
    try {
      const element = fixture.nativeElement as HTMLElement;
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
      const conflict = dashboard.conflictItems()[0];
      expect(conflict.alignedProjectContent).toBe(true);
      expect(dashboard.pendingProjectActionCount(conflict)).toBe(1);
      expect(dashboard.hasPendingProjectRetry(conflict)).toBe(true);
      expect(dashboard.canConfirmAlignedResolution(conflict)).toBe(false);
      expect(dashboard.canShowAlignedPendingSyncFooter(conflict)).toBe(true);
      expect(element.querySelector('[data-testid="conflict-aligned-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-summary-line"]')?.textContent?.trim()).toBe('仍有待核对');
      expect(element.querySelector('[data-testid="conflict-task-section-title"]')?.textContent?.trim()).toBe('等待同步');
      const pendingFooter = element.querySelector('[data-testid="conflict-aligned-pending-summary"]');
      expect(pendingFooter).toBeTruthy();
      expect(pendingFooter?.querySelectorAll('button')).toHaveLength(1);
      expect(pendingFooter?.textContent).toContain('内容一致，等待同步完成');
      const blockersElement = element.querySelector('[data-testid="conflict-alignment-blockers"]');
      expect(blockersElement?.closest('[data-testid="conflict-processing-basis"]')).toBeTruthy();
      const blockers = blockersElement?.textContent ?? '';
      const action = dashboard.pendingProjectActionItems(conflict)[0];
      const retry = dashboard.pendingProjectRetryItems(conflict)[0];
      expect(blockers).toContain('还有 1 项本地更改等待同步');
      expect(blockers).toContain('还有 1 项更改等待重试');
      expect(blockers).not.toContain(action.id);
      expect(blockers).not.toContain(conflict.projectId);
      expect(blockers).not.toContain('项目快照等待同步确认');
      expect(blockers).not.toContain(retry.id);
      expect(blockers).not.toContain('项目写入结果未知');
      expect(pendingFooter?.textContent).not.toContain(action.id);
      expect(pendingFooter?.textContent).not.toContain('项目写入结果未知');
      expect(pendingFooter?.querySelector('[data-testid="conflict-footer-local"]')).toBeNull();
      expect(pendingFooter?.querySelector('[data-testid="conflict-footer-remote"]')).toBeNull();
      expect(pendingFooter?.querySelector('[data-testid="conflict-footer-merge"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-project-choices"]')).toBeNull();
      const sync = pendingFooter?.querySelector('[data-testid="conflict-footer-sync"]') as HTMLButtonElement | null;
      expect(sync).toBeTruthy();
      expect(sync?.disabled).toBe(false);

      sync!.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('[data-testid="conflict-aligned-summary"]')).toBeTruthy();
      });
      expect(element.querySelector('[data-testid="conflict-aligned-pending-summary"]')).toBeNull();
      expect(fixture.componentInstance.memory.queueSize()).toBe(0);
      expect(fixture.componentInstance.memory.getItems()).toEqual([]);
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
      expect(network).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      storage.mockRestore();
    }
  });

  it('projects pending RetryQueue work from owner storage when the cached SyncState counter is stale', async () => {
    const fixture = await render('conflicts-queue-blocked');
    try {
      const memory = fixture.componentInstance.memory;
      memory.syncState.update(value => ({ ...value, pendingCount: 0 }));
      fixture.detectChanges();
      const element = fixture.nativeElement as HTMLElement;
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
      expect(dashboard.retryQueueProjectionReady()).toBe(true);
      expect(dashboard.retryQueueItems()).toHaveLength(1);
      expect(dashboard.syncStatePendingCount()).toBe(0);
      expect(dashboard.pendingCount()).toBe(1);
      expect(dashboard.totalPendingCount()).toBe(2);
      expect(dashboard.queueCountMismatch()).toBe(true);
      expect(dashboard.detailedStatus()).toBe('2 个操作待同步');
      expect(element.querySelector('[data-testid="conflict-aligned-pending-summary"]')).toBeTruthy();
      dashboard.setActiveTab('queue');
      fixture.detectChanges();
      expect(element.querySelector('[data-testid="action-queue-count"]')?.textContent?.trim()).toBe('1');
      expect(element.querySelector('[data-testid="retry-queue-count"]')?.textContent?.trim()).toBe('1');
      expect(element.querySelector('[data-testid="sync-state-count"]')?.textContent?.trim()).toBe('0');
      expect(element.querySelector('[data-testid="queue-count-mismatch"]')?.textContent).toContain('状态记录与实际队列不一致');
      expect(element.querySelector('.queue-action-bar')?.textContent).toContain('操作 1 · 重试 1');
      const details = element.querySelector('[data-testid="queue-details"]') as HTMLDetailsElement;
      details.open = true;
      fixture.detectChanges();
      expect(element.querySelector('[data-testid="retry-queue-details"]')).toBeTruthy();
    } finally {
      fixture.destroy();
    }
  });

  it.each(['conflicts-queue-blocked-result', 'conflicts-queue-blocked-result-dark'])(
    'fails closed when the owner-scoped RetryQueue projection is unknown in %s',
    async state => {
      const fixture = await render(state);
      try {
        const element = fixture.nativeElement as HTMLElement;
        const memory = fixture.componentInstance.memory;
        const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
        const conflict = dashboard.conflictItems()[0];
        memory.setRetryQueueProjection('unknown');
        fixture.detectChanges();
        expect(dashboard.retryQueueProjectionReady()).toBe(false);
        expect(dashboard.retryQueueItems()).toEqual([]);
        expect(dashboard.queueCountMismatch()).toBe(false);
        expect(dashboard.hasIssues()).toBe(true);
        expect(dashboard.detailedStatus()).toBe('本地队列待确认');
        expect(dashboard.alignmentBlockers(conflict)).toContain('本地重试队列尚未确认');
        expect(element.querySelector('[data-testid="conflict-queue-unknown-summary"]')).toBeTruthy();
        expect(element.textContent).toContain('本地队列待确认');
        expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeNull();
        expect(element.querySelector('[data-testid="conflict-footer-local"]')).toBeNull();
        expect(element.querySelector('[data-testid="conflict-footer-remote"]')).toBeNull();
        expect(element.querySelector('[data-testid="conflict-footer-merge"]')).toBeNull();
        expect(element.querySelector('[data-testid="conflict-project-choices"]')).toBeNull();
        dashboard.setActiveTab('queue');
        fixture.detectChanges();
        expect(element.querySelector('[data-testid="queue-readiness-unknown"]')).toBeTruthy();
        expect(element.querySelector('[data-testid="queue-empty"]')).toBeNull();
        expect(element.querySelector('[data-testid="queue-count-mismatch"]')).toBeNull();
        expect(element.textContent).not.toContain('当前两个队列都没有条目');
        expect(element.querySelector('[data-testid="retry-queue-count"]')?.textContent?.trim()).toBe('待确认');
      } finally {
        fixture.destroy();
      }
    },
  );

  it('treats ActionQueue owner storage loading as unknown and restores the truthful footer after recovery', async () => {
    const fixture = await render('conflicts-queue-blocked');
    try {
      const element = fixture.nativeElement as HTMLElement;
      const memory = fixture.componentInstance.memory;
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;

      memory.setActionQueueOwnerStorageState('loading');
      fixture.detectChanges();
      expect(dashboard.actionQueueStorageReady()).toBe(false);
      expect(dashboard.queueStorageReady()).toBe(false);
      expect(element.querySelector('[data-testid="conflict-queue-unknown-summary"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-aligned-pending-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-footer-local"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-footer-remote"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-footer-merge"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-project-choices"]')).toBeNull();

      memory.setActionQueueOwnerStorageState('loaded');
      fixture.detectChanges();
      expect(dashboard.queueStorageReady()).toBe(true);
      expect(element.querySelector('[data-testid="conflict-queue-unknown-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-aligned-pending-summary"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeNull();
    } finally {
      fixture.destroy();
    }
  });

  it('opens the direct unknown queue state without executing a reload and recovers only on click', async () => {
    const reload = vi.spyOn(DemoDashboardMemoryService.prototype, 'reloadFromStorageForCurrentOwner');
    const fixture = await render('conflicts-queue-unknown');
    try {
      const element = fixture.nativeElement as HTMLElement;
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
      expect(reload).not.toHaveBeenCalled();
      expect(dashboard.queueStorageReady()).toBe(false);
      expect(element.querySelector('[data-testid="conflict-queue-unknown-summary"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="queue-badge-unknown"]')?.textContent?.trim()).toBe('待确认');
      expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeNull();

      (element.querySelector('[data-testid="conflict-queue-recheck"]') as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(reload).toHaveBeenCalledExactlyOnceWith({ recoverPendingRemovals: true });
      expect(dashboard.queueStorageReady()).toBe(true);
      expect(element.querySelector('[data-testid="conflict-queue-unknown-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-aligned-summary"]')).toBeTruthy();
      expect(dashboard.manualSyncResult()?.message).toContain('后台仍会按原同步策略处理');
    } finally {
      reload.mockRestore();
      fixture.destroy();
    }
  });

  it('opens the direct unknown queue result without executing reload, processing, or archiving', async () => {
    const reload = vi.spyOn(DemoDashboardMemoryService.prototype, 'reloadFromStorageForCurrentOwner');
    const processQueue = vi.spyOn(DemoDashboardMemoryService.prototype, 'processQueue');
    const confirmAligned = vi.spyOn(DemoDashboardMemoryService.prototype, 'confirmAlignedConflict');
    const fixture = await render('conflicts-queue-unknown-result');
    try {
      const element = fixture.nativeElement as HTMLElement;
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
      expect(reload).not.toHaveBeenCalled();
      expect(processQueue).not.toHaveBeenCalled();
      expect(confirmAligned).not.toHaveBeenCalled();
      expect(dashboard.queueStorageReady()).toBe(true);
      expect(element.querySelector('[data-testid="conflict-queue-unknown-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-aligned-summary"]')).toBeTruthy();
      expect(dashboard.manualSyncResult()).toMatchObject({
        title: '本地队列已确认',
        message: expect.stringContaining('未自动确认或归档冲突'),
      });
    } finally {
      reload.mockRestore();
      processQueue.mockRestore();
      confirmAligned.mockRestore();
      fixture.destroy();
    }
  });

  it('mounts the dark aligned-pending fixture with one compact retry footer and no automatic action', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('conflicts-queue-blocked-dark');
    try {
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('.dashboard-preview')?.getAttribute('data-color-mode')).toBe('dark');
      expect(fixture.componentInstance.memory.queueSize()).toBe(1);
      expect(element.querySelector('[data-testid="conflict-summary-line"]')?.textContent?.trim()).toBe('仍有待核对');
      expect(element.querySelector('[data-testid="conflict-task-section-title"]')?.textContent?.trim()).toBe('等待同步');
      const footer = element.querySelector('[data-testid="conflict-aligned-pending-summary"]');
      expect(footer).toBeTruthy();
      expect(footer?.querySelectorAll('button')).toHaveLength(1);
      expect(footer?.querySelector('[data-testid="conflict-footer-sync"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-alignment-blockers"]')).toBeTruthy();
      expect(network).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      storage.mockRestore();
    }
  });
  it('refreshes queue blockers through the retry queue subscription without reopening the dialog', async () => {
    const subscribe = vi.spyOn(DemoDashboardMemoryService.prototype, 'subscribeToPendingWriteStateChanges');
    const fixture = await render('conflicts-queue-blocked');
    try {
      const element = fixture.nativeElement as HTMLElement;
      expect(subscribe).toHaveBeenCalledOnce();
      expect(element.querySelector('[data-testid="conflict-aligned-pending-summary"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-aligned-summary"]')).toBeNull();

      await fixture.componentInstance.memory.processQueue();
      fixture.detectChanges();

      expect(element.querySelector('[data-testid="conflict-aligned-pending-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-aligned-summary"]')).toBeTruthy();
    } finally {
      fixture.destroy();
      subscribe.mockRestore();
    }
  });

  it.each([
    ['conflicts-metadata-only-result', '项目信息差异仍待选择'],
    ['conflicts-connection-only-result', '连接内容差异仍待选择'],
    ['conflicts-queue-blocked-result', '内存队列已清空'],
    ['conflicts-queue-blocked-result-dark', '内存队列已清空'],
  ] as const)(
    'opens %s without executing a resolution or queue action',
    async (state, resultText) => {
      const network = vi.spyOn(globalThis, 'fetch');
      const storage = vi.spyOn(Storage.prototype, 'setItem');
      const resolve = vi.spyOn(DemoDashboardMemoryService.prototype, 'resolveConflict');
      const confirm = vi.spyOn(DemoDashboardMemoryService.prototype, 'confirmAlignedConflict');
      const plan = vi.spyOn(DemoDashboardMemoryService.prototype, 'resolveConflictWithPlan');
      const processQueue = vi.spyOn(DemoDashboardMemoryService.prototype, 'processQueue');
      const fixture = await render(state);
      try {
        const element = fixture.nativeElement as HTMLElement;
        expect(fixture.componentInstance.memory.message()).toContain(resultText);
        expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
        if (state.endsWith('-dark')) {
          expect(element.querySelector('.dashboard-preview')?.getAttribute('data-color-mode')).toBe('dark');
        }
        if (state.startsWith('conflicts-queue-blocked-result')) {
          expect(element.querySelector('[data-testid="conflict-aligned-summary"]')).toBeTruthy();
          expect(element.querySelector('[data-testid="conflict-confirm-aligned"]')).toBeTruthy();
          expect(element.querySelector('[data-testid="conflict-aligned-pending-summary"]')).toBeNull();
          expect(element.querySelector('[data-testid="conflict-footer-sync"]')).toBeNull();
          expect(element.querySelector('[data-testid="conflict-alignment-blockers"]')).toBeNull();
        } else {
          expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeTruthy();
        }
        expect(resolve).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
        expect(plan).not.toHaveBeenCalled();
        expect(processQueue).not.toHaveBeenCalled();
        expect(network).not.toHaveBeenCalled();
        expect(storage).not.toHaveBeenCalled();
      } finally {
        fixture.destroy();
        resolve.mockRestore();
        confirm.mockRestore();
        plan.mockRestore();
        processQueue.mockRestore();
        network.mockRestore();
        storage.mockRestore();
      }
    },
  );

  it('keeps two task choices and one application footer within the project surface', async () => {
    const fixture = await render('conflicts-design');
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('.conflict-app-title')?.textContent).toBe('同步冲突');
    expect(element.querySelector('.conflict-eyebrow')?.textContent).toBe('Alpha Protocol');
    expect(element.querySelectorAll('[data-testid^="conflict-task-resolution-"]')).toHaveLength(4);
    expect(element.querySelectorAll('[data-testid="conflict-apply-selective"]')).toHaveLength(1);
    expect(element.querySelector('footer.conflict-fixed-footer')).toBeTruthy();
    expect(element.querySelector('[aria-label="筛选任务"]')).toBeNull();
    const apply = element.querySelector('[data-testid="conflict-apply-selective"]') as HTMLButtonElement;
    const remote = element.querySelectorAll<HTMLButtonElement>('[data-testid^="conflict-task-resolution-"][data-testid$="-remote"]');
    expect(apply.disabled).toBe(true);
    remote[0].click(); fixture.detectChanges(); expect(apply.disabled).toBe(true);
    remote[1].click(); fixture.detectChanges(); expect(apply.disabled).toBe(false);
    apply.click();
    await vi.waitFor(() => { fixture.detectChanges(); expect(fixture.componentInstance.memory.conflictCount()).toBe(1); });
  });

  it('puts task choices before optional evidence and keeps the audit collapsed', async () => {
    const fixture = await render('conflicts');
    const element = fixture.nativeElement as HTMLElement;
    const diff = element.querySelector('app-conflict-task-diff')!;
    const basis = element.querySelector('[data-testid="conflict-processing-basis"]') as HTMLDetailsElement;
    expect(diff).toBeTruthy();
    expect(basis.open).toBe(false);
    expect(diff.compareDocumentPosition(basis) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(basis.querySelector('[data-testid="conflict-operation-evidence"]')).toBeTruthy();
    expect(basis.querySelector('[data-testid="conflict-field-evidence"]')).toBeTruthy();
    expect(element.textContent).not.toContain('逐项选择已开启');
    expect(element.textContent).not.toContain('建议说明');
  });

  it('keeps project-wide overwrite choices collapsed instead of presenting five competing actions', async () => {
    const fixture = await render('conflicts');
    const details = fixture.nativeElement.querySelector('[data-testid="conflict-project-choices"]') as HTMLDetailsElement;
    expect(details).toBeTruthy(); expect(details.open).toBe(false);
    expect(details.textContent).toContain('本地覆盖云端');
    expect(details.textContent).toContain('云端覆盖本地');
    expect(details.textContent).toContain('合并保留两边');
  });

  it('does not clear a conflict from a project-wide choice without authoritative settlement', async () => {
    const fixture = await render('conflicts');
    const before = await fixture.componentInstance.memory.getAllConflicts();
    const network = vi.spyOn(globalThis, 'fetch'); const storage = vi.spyOn(Storage.prototype, 'setItem');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.trim() === '本地覆盖云端')!;
    expect(button).toBeTruthy(); button.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
      });
    expect(await fixture.componentInstance.memory.getAllConflicts()).toEqual(before);
    expect(network).not.toHaveBeenCalled(); expect(storage).not.toHaveBeenCalled();
    network.mockRestore(); storage.mockRestore();
  });
  it.each(['resolution', 'resolution-stale'])('keeps conflict modal actions unconfirmed in preview for %s', async state => {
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
      expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
      expect(fixture.componentInstance.state()).toBe(state);
      expect(fixture.componentInstance.memory.message()).toContain('预览未执行云端同步');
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
    for (const name of ['localTasks', 'remoteTasks', 'selectable', 'recommendations', 'conflictKey', 'selectedResolutions', 'applyEnabled', 'pendingSelectionCount', 'additionalChoiceCount', 'additionalSelectedCount', 'showFilters', 'showFooter']) {
      diffDefinition.inputs[name] = [name, 1, null];
    }
    diffDefinition.outputs = { ...originalOutputs, selectionChange: 'selectionChange', applySelection: 'applySelection' };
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

  it('shows actionable conflict provenance and retains it when preview cannot settle remotely', async () => {
    const fixture = await render('conflicts');
    expect(fixture.debugElement.query(By.directive(DashboardModalComponent))).toBeTruthy();
    expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
    const diff = fixture.debugElement.query(By.directive(ConflictTaskDiffComponent));
    expect(diff).toBeTruthy();
    expect(diff.componentInstance.localTasks()).toHaveLength(1);
    expect(diff.componentInstance.remoteTasks()).toHaveLength(1);
    expect(fixture.nativeElement.textContent).toContain('1 个对象');
    expect(fixture.nativeElement.textContent).toContain('5 条记录');
    const fieldEvidence = fixture.nativeElement.querySelector('[data-testid=conflict-field-evidence]') as HTMLDetailsElement;
    expect(fieldEvidence).toBeTruthy();
    expect(fieldEvidence.open).toBe(false);
    expect(fixture.nativeElement.textContent).toContain('捕获时字段证据');
    expect(fixture.nativeElement.textContent).toContain('历史捕获');
    expect(fixture.nativeElement.textContent).toContain('待确认的本地编辑');
    expect(fixture.nativeElement.textContent).toContain('云端保存的更新内容');
    expect(fixture.nativeElement.textContent).toContain('共同基线不可用');
    expect(fixture.nativeElement.textContent).not.toContain('operationId');
    const evidence = fixture.nativeElement.querySelector('[data-testid=conflict-operation-evidence]') as HTMLDetailsElement;
    expect(evidence).toBeTruthy(); expect(evidence.open).toBe(false);
    expect(fixture.nativeElement.textContent).not.toContain('操作语义：');
    evidence.open = true;
    expect(fixture.nativeElement.textContent).toContain('条记录');
    expect(fixture.nativeElement.textContent).toContain('最新云端：');
    expect(fixture.nativeElement.textContent).toContain('云端保存的更新内容');
    expect(fixture.nativeElement.textContent).not.toContain('历史操作时的云端记录');
    const historyButton = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.includes('展开原始操作证据'));
    expect(historyButton).toBeTruthy();
    historyButton!.click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('历史操作时的云端记录');
    expect(fixture.nativeElement.textContent).toContain('不是本轮最新快照');
    expect(fixture.nativeElement.textContent).toContain('收起原始操作证据');
    expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
    const network = vi.spyOn(globalThis, 'fetch');
    const storageWrite = vi.spyOn(Storage.prototype, 'setItem');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.trim() === '云端覆盖本地');
    expect(button).toBeTruthy();
    button!.click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.conflictCount()).toBe(1);
    expect(network).not.toHaveBeenCalled(); expect(storageWrite).not.toHaveBeenCalled();
    network.mockRestore(); storageWrite.mockRestore();
  });

  it('renders a remote tombstone as cloud deletion with export-before-confirm and no impossible local overwrite', async () => {
    const fixture = await render('conflicts-tombstone');
    const element = fixture.nativeElement as HTMLElement;

    expect(element.querySelector('[data-testid="conflict-remote-tombstone"]')).toBeTruthy();
    expect(element.textContent).toContain('云端已删除');
    expect(element.textContent).toContain('待保留的本地任务');
    expect(element.textContent).toContain('1 个任务');
    expect(element.textContent).toContain('有差异');
    expect(element.querySelector('[data-testid="conflict-tombstone-export"]')).toBeTruthy();
    const accept = element.querySelector('[data-testid="conflict-tombstone-accept"]') as HTMLButtonElement;
    expect(accept).toBeTruthy();
    expect(accept.disabled).toBe(true);
    expect(element.querySelector('[data-testid="conflict-project-local"]')).toBeNull();
    expect(element.querySelector('[data-testid="conflict-project-merge"]')).toBeNull();
    expect(element.querySelector('app-conflict-task-diff')).toBeNull();
  });

  it('keeps the remote tombstone surface on the project dark theme', async () => {
    const fixture = await render('conflicts-tombstone-dark');
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('[data-color-mode="dark"]')).toBeTruthy();
    expect(element.querySelector('[data-testid="conflict-remote-tombstone"]')).toBeTruthy();
    expect(element.querySelector('[data-testid="conflict-tombstone-accept"]')).toBeTruthy();
  });

  it('does not generate recommendations from historical evidence without a fresh remote snapshot', async () => {
    const fixture = await render('conflicts-stale-snapshot');
    const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
    const [conflict] = dashboard.conflictItems();

    expect(conflict.remoteSnapshotFresh).toBe(false);
    expect(conflict.remoteTasks).toEqual([]);
    expect(conflict.autoReport).toBeUndefined();
    expect(dashboard.canApplySuggestedResolution(conflict)).toBe(false);
    expect(dashboard.conflictContentAligned()).toBe(false);
    expect(fixture.nativeElement.querySelector('[data-testid="conflict-summary-line"]')?.textContent?.trim())
      .toBe('等待云端核对');
    expect(fixture.nativeElement.querySelector('[data-testid="conflict-task-section-title"]')?.textContent?.trim())
      .toBe('等待云端核对');
    expect(fixture.nativeElement.querySelector('[data-testid="conflict-needs-fresh-remote"]')).toBeTruthy();
    expect(fixture.nativeElement.textContent).not.toContain('应用系统建议');
    expect(fixture.nativeElement.textContent).not.toContain('本地与云端内容一致');
  });

  it('opens the resolved result without performing a resolution action', async () => {
    const action = vi.spyOn(DemoDashboardMemoryService.prototype, 'resolveConflict');
    const fixture = await render('resolved');
    expect(fixture.debugElement.query(By.directive(DashboardModalComponent))).toBeTruthy();
    expect(fixture.componentInstance.memory.conflictCount()).toBe(0);
    expect(action).not.toHaveBeenCalled(); action.mockRestore();
  });
  afterEach(() => TestBed.resetTestingModule());

  it('opens the queue tab for queue-dark and keeps the compact action bar visible', async () => {
    const fixture = await render('queue-dark');
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('[data-color-mode="dark"]')).toBeTruthy();
    expect(element.querySelector('[data-testid="queue-counters"]')).toBeTruthy();
    expect(element.querySelector('.queue-action-bar')).toBeTruthy();
    expect(element.querySelector('[data-testid="queue-count-mismatch"]')).toBeTruthy();
  });

  it('mounts the real dashboard status tab with local-only normal state', async () => {
    const fixture = await render('status');
    expect(fixture.debugElement.query(By.directive(DashboardModalComponent))).toBeTruthy();
    expect(fixture.nativeElement.textContent).toContain('同步');
    expect(fixture.nativeElement.textContent).toContain('数据保存在本地');
    expect(fixture.componentInstance.memory.currentUserId()).toBeNull();
  });

  it.each(['queue-storage', 'queue-storage-dark'])('mounts storage protection immediately for %s and rechecks only memory', async state => {
    const fixture = await render(state);
    const network = vi.spyOn(globalThis, 'fetch');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    try {
      expect(fixture.debugElement.query(By.directive(DashboardModalComponent))).toBeTruthy();
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid="queue-storage-protection"]')).toBeTruthy();
      const before = fixture.componentInstance.memory.pendingActions();
      (element.querySelector('[data-testid="queue-storage-recheck"]') as HTMLButtonElement).click();
      await fixture.whenStable(); fixture.detectChanges();
      expect(element.querySelector('[data-testid="queue-storage-protection"]')).toBeNull();
      expect(element.querySelector('[data-testid="queue-storage-result"]')?.textContent).toContain('云端同步仍需另行确认');
      expect(fixture.componentInstance.memory.pendingActions()).toBe(before);
      expect(network).not.toHaveBeenCalled(); expect(writes).not.toHaveBeenCalled();
    } finally { network.mockRestore(); writes.mockRestore(); }
  });

  it('keeps failed storage protection and resets the sample on a fresh visit', async () => {
    const fixture = await render('queue-storage-failed');
    (fixture.nativeElement.querySelector('[data-testid="queue-storage-recheck"]') as HTMLButtonElement).click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.queueFrozen()).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('保存仍未确认，原始操作已保留');
    fixture.componentInstance.stateInput = 'queue-storage';
    fixture.detectChanges();
    expect(fixture.componentInstance.memory.queueFrozen()).toBe(true);
    expect(fixture.componentInstance.memory.queueSize()).toBe(2);
  });

  it('opens the storage result without executing a storage recheck', async () => {
    const recheck = vi.spyOn(DemoDashboardMemoryService.prototype, 'retryFrozenStorage');
    try {
      const fixture = await render('queue-storage-result');
      expect(fixture.componentInstance.memory.queueSize()).toBe(2);
      expect(fixture.nativeElement.querySelector('[data-testid="queue-storage-result"]')?.textContent).toContain('云端同步仍需另行确认');
      expect(recheck).not.toHaveBeenCalled();
    } finally { recheck.mockRestore(); }
  });

  it('shows the queue fixture immediately and the real retry button changes only memory', async () => {
    const fixture = await render('queue');
    const storageWrite = vi.spyOn(Storage.prototype, 'setItem');
    const network = vi.spyOn(globalThis, 'fetch');
    const process = vi.spyOn(fixture.componentInstance.memory, 'processQueue');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.includes('立即同步'));
    expect(button).toBeTruthy();
    expect(fixture.componentInstance.memory.queueSize()).toBe(2);
    button!.click();
    await vi.waitFor(() => expect(process).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(fixture.componentInstance.memory.queueSize()).toBe(0));
    fixture.detectChanges();
    expect(fixture.componentInstance.memory.queueSize()).toBe(0);
    expect(fixture.nativeElement.textContent).toContain('当前没有待处理操作');
    expect(fixture.nativeElement.textContent).not.toContain('所有操作已同步完成');
    expect(fixture.nativeElement.textContent).toContain('这不代表历史写入均已收到云端确认。');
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
    expect(fixture.nativeElement.textContent).toContain('更新任务未完成');
    expect(fixture.nativeElement.textContent).not.toContain('NaN');
    const selected=fixture.componentInstance.memory.deadLetterQueue()[0];
    const dismiss=vi.spyOn(fixture.componentInstance.memory,'dismissDeadLetter');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.trim() === '忽略');
    expect(button).toBeTruthy(); button!.click(); await fixture.whenStable(); fixture.detectChanges();
    expect(dismiss).toHaveBeenCalledWith(selected.action.id,selected);
    expect(fixture.componentInstance.memory.deadLetterSize()).toBe(0);
    expect(fixture.nativeElement.textContent).toContain('当前没有待处理操作');
  });
  it('renders a direct result state without performing any dismissal', async () => {
    const fixture = await render('dismissed');
    expect(fixture.componentInstance.memory.deadLetterSize()).toBe(0);
    expect(fixture.nativeElement.textContent).toContain('当前没有待处理操作');
  });
  it('retains the real failed row when dismissal is not saved', async () => {
    const fixture = await render('dismiss-failed');
    const button = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(item => item.textContent?.trim() === '忽略');
    button!.click(); await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.deadLetterSize()).toBe(1);
    expect(fixture.nativeElement.textContent).toContain('失败记录已保留');
  });

  it('renders the recorded task-delete failure with safe primary copy while retaining raw evidence in memory', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('failures-task-write');
    try {
      const element = fixture.nativeElement as HTMLElement;
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
      const item = fixture.componentInstance.memory.deadLetterQueue()[0];
      expect(dashboard.activeTab()).toBe('queue');
      expect(item).toBeDefined();
      expect(item.reason).toContain('SYNC_TASK_WRITE_FAILED');
      expect(item.reason).toContain(item.action.operationId);
      expect(item.action.lastError).toContain('task:delete');
      const article = element.querySelector(`[data-testid="dead-letter-item-${item.action.id}"]`) as HTMLElement;
      const summary = article.querySelector('.conflict-notice-copy')?.textContent?.trim();
      expect(summary).toBe('删除任务未完成，原始操作和数据仍保留在本地。');
      expect(summary).not.toContain('SYNC_TASK_WRITE_FAILED');
      expect(summary).not.toContain('task:delete');
      expect(summary).not.toContain(item.action.operationId);
      expect(article.querySelector('[data-testid="dead-letter-diagnostics"]')).toBeNull();
      expect(article.textContent).not.toContain('SYNC_TASK_WRITE_FAILED');
      expect(article.textContent).not.toContain(item.action.operationId);
      expect(network).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      writes.mockRestore();
    }
  });

  it('keeps Task replay raw diagnostics out of customer UI while retaining recovery choices', async () => {
    const fixture = await render('failures-task-replay');
    try {
      const element = fixture.nativeElement as HTMLElement;
      const item = fixture.componentInstance.memory.deadLetterQueue()[0];
      const article = element.querySelector(`[data-testid="dead-letter-item-${item.action.id}"]`) as HTMLElement;
      expect(article.querySelector('[data-testid="dead-letter-diagnostics"]')).toBeNull();
      expect(article.textContent).not.toContain('operation_id_payload_mismatch');
      expect(article.textContent).not.toContain(item.action.operationId);
      expect(article.querySelector('.conflict-notice-copy')?.textContent)
        .toContain('操作记录需要核对');
    } finally {
      fixture.destroy();
    }
  });

  it('keeps pending and retry rows customer-safe on initial render', async () => {
    const fixture = await render('queue');
    try {
      const element = fixture.nativeElement as HTMLElement;
      const pending = fixture.componentInstance.memory.pendingActions()[0];
      const retry = fixture.componentInstance.memory.getItems()[0];
      const details = element.querySelector('[data-testid="queue-details"]') as HTMLDetailsElement;
      expect(details.open).toBe(false);
      expect(details.querySelector('[data-testid="action-queue-details"]')?.textContent)
        .not.toContain(pending.lastError);
      expect(details.querySelector('[data-testid="retry-queue-details"]')?.textContent)
        .not.toContain(retry.lastFailure?.message);
      expect(element.querySelector('[data-testid="queue-details"] summary')?.textContent?.trim())
        .toBe('查看队列明细');
    } finally {
      fixture.destroy();
    }
  });

  it('fresh failed-record refresh restores safe task-write copy and raw evidence without network or durable writes', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('failures-task-write');
    try {
      const item = fixture.componentInstance.memory.deadLetterQueue()[0];
      fixture.componentInstance.memory.dismissDeadLetter(item.action.id);
      expect(fixture.componentInstance.memory.deadLetterSize()).toBe(0);
      fixture.componentRef.setInput('state', 'dismissed');
      fixture.detectChanges();
      fixture.componentRef.setInput('state', 'failures-task-write');
      fixture.detectChanges();
      expect(fixture.componentInstance.memory.deadLetterSize()).toBe(1);
      const restored = fixture.componentInstance.memory.deadLetterQueue()[0];
      expect(restored.reason).toContain('SYNC_TASK_WRITE_FAILED');
      const restoredArticle = fixture.nativeElement.querySelector(
        `[data-testid="dead-letter-item-${restored.action.id}"]`,
      ) as HTMLElement;
      const summary = restoredArticle.querySelector('.conflict-notice-copy')?.textContent?.trim();
      expect(summary).toBe('删除任务未完成，原始操作和数据仍保留在本地。');
      expect(network).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      writes.mockRestore();
    }
  });

  it('opens failures-task-write-result with the pending original task delete and no retry or cloud work', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const retryDeadLetter = vi.spyOn(DemoDashboardMemoryService.prototype, 'retryDeadLetter');
    const fixture = await render('failures-task-write-result');
    try {
      const element = fixture.nativeElement as HTMLElement;
      const dashboard = fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance as DashboardModalComponent;
      const pending = fixture.componentInstance.memory.pendingActions();
      expect(dashboard.activeTab()).toBe('queue');
      expect(fixture.componentInstance.memory.deadLetterSize()).toBe(0);
      expect(fixture.componentInstance.memory.queueSize()).toBe(1);
      expect(dashboard.queueCountMismatch()).toBe(false);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        type: 'delete',
        entityType: 'task',
        retryCount: 0,
        syncState: 'pending_sync',
      });
      expect(pending[0].payload).toMatchObject({
        taskId: pending[0].entityId,
        projectId: expect.any(String),
        sourceUserId: expect.any(String),
      });
      expect(pending[0].lastError).toBeUndefined();
      const banner = element.querySelector('[data-testid="manual-sync-result"]');
      expect(banner?.textContent).toContain('删除操作已重新排队');
      expect(banner?.textContent).toContain('尚未收到云端成功确认');
      expect(banner?.textContent).not.toContain('本次已同步');
      expect(retryDeadLetter).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      retryDeadLetter.mockRestore();
      network.mockRestore();
      writes.mockRestore();
    }
  });

  it.each([
    ['failures-focus', null, 'focus-conflict-recovery'],
    ['failures-focus-dark', 'dark', 'focus-conflict-recovery'],
    ['failures-focus-identity', null, 'focus-conflict-recovery'],
    ['failures-focus-deferred', null, 'focus-conflict-recovery'],
    ['failures-focus-compare', null, 'focus-conflict-recovery'],
    ['failures-task-replay', null, 'task-replay-conflict-recovery'],
    ['failures-task-replay-dark', 'dark', 'task-replay-conflict-recovery'],
  ] as const)('mounts the flat real recovery surface for %s without automatic writes', async (state, mode, recoveryId) => {
    const network = vi.spyOn(globalThis, 'fetch');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render(state);
    try {
      const element = fixture.nativeElement as HTMLElement;
      const main = element.querySelector('.dashboard-main') as HTMLElement;
      expect(element.querySelector('.dashboard-preview')?.getAttribute('data-color-mode')).toBe(mode);
      expect(main.querySelector(`[data-testid="${recoveryId}"]`)).toBeTruthy();
      if (state === 'failures-focus-compare') expect(main.querySelector('[data-testid=focus-comparison]')?.textContent).toContain('已结束');
      expect(main.querySelector('.bg-red-50, .bg-amber-50, .bg-red-100, .bg-amber-100')).toBeNull();
      expect(main.querySelector('.overflow-y-auto')).toBeNull();
      const section = main.querySelector('[data-testid="dead-letter-section"]');
      const renderedRows = section?.querySelectorAll('[data-testid^="dead-letter-item-"]').length ?? 0;
      expect(section?.querySelector('h3')?.textContent).toContain('(' + renderedRows + ')');
      const recoveryButtons = Array.from(main.querySelectorAll<HTMLButtonElement>(`[data-testid="${recoveryId}"] button`));
      expect(recoveryButtons.length).toBeGreaterThanOrEqual(1);
      expect(recoveryButtons.every(button => button.classList.contains('conflict-button') && !button.classList.contains('min-h-11'))).toBe(true);
      expect(network).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      writes.mockRestore();
    }
  });

  it.each([
    ['failures-focus-result', '采用云端专注版本'],
    ['failures-focus-deferred-result', '本机尚未刷新'],
    ['failures-focus-queued-result', '已排队等待同步'],
    ['failures-task-replay-result', '原操作已重新排队'],
  ] as const)('opens %s directly as a retained recovery result without executing actions', async (state, expected) => {
    const network = vi.spyOn(globalThis, 'fetch');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render(state);
    try {
      const element = fixture.nativeElement as HTMLElement;
      expect(fixture.componentInstance.memory.deadLetterSize()).toBe(0);
      expect(element.querySelector('[data-testid="dead-letter-section"]')).toBeNull();
      expect(element.querySelector('[data-testid="focus-conflict-recovery"]')).toBeNull();
      expect(element.querySelector('[data-testid="task-replay-conflict-recovery"]')).toBeNull();
      expect(element.querySelector('[data-testid="queue-empty"]')).toBeNull();
      expect(fixture.componentInstance.memory.queueSize()).toBe(state === 'failures-focus-queued-result' ? 1 : 0);
      expect(element.querySelector('[data-testid="conflict-recovery-message"]')?.textContent).toContain(expected);
      expect(network).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      writes.mockRestore();
    }
  });
  it.each([
    ['focus-keep-remote', '采用云端专注版本'],
    ['focus-apply-local', '本地专注更改已排队等待同步'],
  ] as const)('wires Focus recovery choice %s to the Dashboard result surface in memory', async (testId, resultText) => {
    const network = vi.spyOn(globalThis, 'fetch');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('failures-focus');
    try {
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid=queue-review-badge]')?.textContent?.trim()).toBe('1');
      expect(element.querySelector('[data-testid=legacy-review-empty]')).toBeNull();
      expect(element.querySelector('[data-testid=queue-counters]')).toBeNull();
      expect(element.querySelector('[data-testid=focus-apply-local]')).toBeNull();
      element.querySelector<HTMLButtonElement>('[data-testid=focus-inspect]')!.click();
      await fixture.whenStable(); fixture.detectChanges();
      expect(element.querySelector('[data-testid=focus-comparison]')?.textContent).toContain('专注中');
      expect(element.querySelector('[data-testid=focus-comparison]')?.textContent).toContain('已结束');
      expect(fixture.componentInstance.memory.deadLetterSize()).toBe(1);
      expect(element.querySelector('[data-testid="focus-keep-remote"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="focus-apply-local"]')).toBeTruthy();
      (element.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(fixture.componentInstance.memory.deadLetterSize()).toBe(0);
      });
      fixture.detectChanges();
      expect(element.querySelector('[data-testid="conflict-recovery-message"]')?.textContent).toContain(resultText);
      expect(element.querySelector('[data-testid="focus-conflict-recovery"]')).toBeNull();
      expect(fixture.componentInstance.memory.queueSize()).toBe(testId === 'focus-apply-local' ? 1 : 0);
      expect(element.querySelector('[data-testid=queue-empty]')).toBeNull();
      expect(network).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      writes.mockRestore();
    }
  });

  it('never shows an applied or empty state if only the Focus decision is archived', async () => {
    const fixture = await render('failures-focus-deferred');
    const element = fixture.nativeElement as HTMLElement;
    element.querySelector<HTMLButtonElement>('[data-testid=focus-inspect]')!.click();
    await fixture.whenStable(); fixture.detectChanges();
    element.querySelector<HTMLButtonElement>('[data-testid=focus-keep-remote]')!.click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(element.textContent).toContain('本机尚未刷新');
    expect(element.textContent).not.toMatch(/已采用云端专注版本|当前没有待处理操作/);
    fixture.destroy();
  });

  it.each([
    ['task-replay-keep-retry', '保留待重试的更改'],
    ['task-replay-use-action', '原操作已重新排队'],
  ] as const)('inspects Task replay evidence and wires decision %s through visible Dashboard controls', async (testId, resultText) => {
    const network = vi.spyOn(globalThis, 'fetch');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = await render('failures-task-replay');
    try {
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid="task-replay-keep-retry"]')).toBeNull();
      expect(element.querySelector('[data-testid="task-replay-use-action"]')).toBeNull();
      (element.querySelector('[data-testid="task-replay-inspect"]') as HTMLButtonElement).click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(element.querySelector('[data-testid="task-replay-keep-retry"]')).toBeTruthy();
      });
      expect(element.querySelector('[data-testid="task-replay-use-action"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="task-replay-candidates"]')?.textContent).toContain('重试候选任务');
      expect(element.querySelector('[data-testid="task-replay-remote"]')?.textContent).toContain('云端任务');
      (element.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(fixture.componentInstance.memory.deadLetterSize()).toBe(0);
      });
      fixture.detectChanges();
      expect(element.querySelector('[data-testid="conflict-recovery-message"]')?.textContent).toContain(resultText);
      expect(network).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      network.mockRestore();
      writes.mockRestore();
    }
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

  it('mounts legacy review evidence with separate queue counters and real payload text', async () => {
    const fixture = await render('review');
    const element = fixture.nativeElement as HTMLElement;
    expect(fixture.debugElement.query(By.directive(DashboardModalComponent)).componentInstance.activeTab()).toBe('queue');
    expect(element.querySelectorAll('[data-testid=legacy-review-item]')).toHaveLength(2);
    expect(element.querySelector('[data-testid=legacy-review-count]')?.textContent).toContain('2');
    const badge = element.querySelector('[data-testid=queue-pending-badge]');
    expect(badge?.textContent?.trim()).toBe('3');
    expect(badge?.getAttribute('aria-label')).toBe('3 项待同步');
    expect(element.querySelector('[data-testid=action-queue-count]')?.textContent).toContain('2');
    expect(element.querySelector('[data-testid=retry-queue-count]')?.textContent).toContain('1');
    expect(element.querySelector('[data-testid=sync-state-count]')?.textContent).toContain('1');
    expect(element.textContent).toContain('超过自动重试期限');
    const details = element.querySelector('[data-testid=queue-details]') as HTMLDetailsElement;
    details.open = true; fixture.detectChanges();
    expect(element.querySelector('[data-testid=action-queue-details]')).toBeTruthy();
    expect(element.querySelector('[data-testid=retry-queue-details]')).toBeTruthy();
    fixture.destroy();
  });

  it('archives only after exporting the package and labels it as evidence acknowledgement', async () => {
    const createObjectURL = vi.fn(() => 'blob:preview');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      const fixture = await render('review');
      const element = fixture.nativeElement as HTMLElement;
      const archiveBefore = element.querySelector('[data-testid=legacy-review-archive]') as HTMLButtonElement;
      expect(archiveBefore.disabled).toBe(true);
      (element.querySelector('[data-testid=legacy-review-export]') as HTMLButtonElement).click();
      await fixture.whenStable(); await settleExport(); fixture.detectChanges();
      const archive = element.querySelector('[data-testid=legacy-review-archive]') as HTMLButtonElement;
      expect(archive.disabled).toBe(false);
      archive.click();
      await fixture.whenStable(); fixture.detectChanges();
      expect(element.textContent).toContain('不代表该操作已同步到云端');
      expect(element.querySelectorAll('[data-testid=legacy-review-item]')).toHaveLength(1);
      expect(element.textContent).toContain('已归档证据 1');
      fixture.destroy();
    } finally {
      click.mockRestore(); vi.unstubAllGlobals();
    }
  });

  it.each([
    ['review-recover-unknown', '本次核对尚无结果', 2],
    ['review-recover-settled', '已核对为云端已存在', 1],
    ['review-recover-replay', '已安全入队等待重试', 1],
    ['review-recover-mark-failed', '原始隔离记录仍保留', 2],
  ] as const)('%s runs the real recovery action with isolated state', async (state, expected, remaining) => {
    const createObjectURL = vi.fn(() => 'blob:preview');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      const fixture = await render(state);
      const element = fixture.nativeElement as HTMLElement;
      const recover = element.querySelector('[data-testid=legacy-review-recover]') as HTMLButtonElement;
      expect(recover.disabled).toBe(true);
      (element.querySelector('[data-testid=legacy-review-export]') as HTMLButtonElement).click();
      await fixture.whenStable(); await settleExport(); fixture.detectChanges();
      expect(recover.disabled).toBe(false);
      recover.click();
      await fixture.whenStable(); await settleExport(); fixture.detectChanges();
      expect(element.textContent).toContain(expected);
      expect(element.querySelectorAll('[data-testid=legacy-review-item]')).toHaveLength(remaining);
      if (state === 'review-recover-mark-failed') {
        expect(element.textContent).toContain('原始隔离记录仍保留');
      }
      fixture.destroy();
    } finally {
      click.mockRestore(); vi.unstubAllGlobals();
    }
  });

  it('shows a direct unknown review result with the original records still available', async () => {
    const fixture = await render('review-recover-unknown-result');
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('[data-testid=legacy-review-result]')?.textContent)
      .toContain('本次核对尚无结果，原记录仍保留');
    expect(element.querySelectorAll('[data-testid=legacy-review-item]')).toHaveLength(2);
    expect((element.querySelector('[data-testid=legacy-review-recover]') as HTMLButtonElement).disabled)
      .toBe(true);
  });

  it('turns a remote-divergent legacy BlackBox into an explicit new-operation choice in preview memory only', async () => {
    const createObjectURL = vi.fn(() => 'blob:preview');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    try {
      const fixture = await render('review-recover-blackbox-divergent');
      const element = fixture.nativeElement as HTMLElement;
      const recover = element.querySelector('[data-testid=legacy-review-blackbox-recover]') as HTMLButtonElement;
      expect(recover.disabled).toBe(true);
      (element.querySelector('[data-testid=legacy-review-export]') as HTMLButtonElement).click();
      await fixture.whenStable(); await settleExport(); fixture.detectChanges();
      expect(recover.disabled).toBe(false);
      recover.click();
      await fixture.whenStable(); await settleExport(); fixture.detectChanges();
      expect(element.querySelector('[data-testid=legacy-review-result]')?.textContent)
        .toContain('云端已有不同版本');
      const restore = element.querySelector('[data-testid=legacy-review-blackbox-restore]') as HTMLButtonElement;
      expect(restore).toBeTruthy();
      restore.click();
      await fixture.whenStable(); await settleExport(); fixture.detectChanges();
      expect(element.querySelector('[data-testid=legacy-review-result]')?.textContent)
        .toContain('已创建新的云端恢复操作');
      expect(fixture.componentInstance.memory.getLegacyReviewArchive()).toHaveLength(1);
      expect(network).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
      fixture.destroy();
    } finally {
      click.mockRestore();
      network.mockRestore();
      storage.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('opens the remote-divergent BlackBox choice without executing an action', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    try {
      const fixture = await render('review-recover-blackbox-divergent-result');
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid=legacy-review-result]')?.textContent)
        .toContain('云端已有不同版本');
      expect(element.querySelector('[data-testid=legacy-review-blackbox-restore]')).toBeTruthy();
      expect(network).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
      fixture.destroy();
    } finally {
      network.mockRestore();
      storage.mockRestore();
    }
  });

  it('shows archived evidence without pretending the queue synced', async () => {
    const fixture = await render('review-archived');
    const element = fixture.nativeElement as HTMLElement;
    expect(element.textContent).toContain('没有待核对证据');
    expect(element.textContent).toContain('已归档证据 1');
    expect(element.textContent).not.toContain('操作已同步');
    (Array.from(element.querySelectorAll('button')) as HTMLButtonElement[])
      .find(button => button.textContent?.includes('已归档证据'))!.click();
    fixture.detectChanges();
    expect(element.querySelector('[data-testid=legacy-review-archive]')).toBeTruthy();
    expect(element.textContent).not.toContain('expired-on-load');
    fixture.destroy();
  });

  it.each(['legacy-device-before', 'legacy-device-before-dark'])(
    'mounts unknown-owner device evidence in %s without payload or owner actions',
    async state => {
      const fixture = await render(state);
      const element = fixture.nativeElement as HTMLElement;
      fixture.detectChanges();
      const row = element.querySelector('[data-testid="legacy-device-review-row"]') as HTMLElement;
      expect(row).toBeTruthy();
      expect(row.textContent).toContain('本机旧记录');
      expect(row.textContent).toContain('导出');
      expect(row.querySelectorAll('button')).toHaveLength(1);
      expect(element.textContent).not.toContain('legacy-device-preview-sentinel');
      expect(element.querySelector('[data-testid="legacy-review-archive"]')).toBeNull();
      expect(fixture.componentInstance.memory.currentUserId()).toBeNull();
      expect(element.querySelector('.dashboard-preview')?.getAttribute('data-color-mode'))
        .toBe(state.endsWith('-dark') ? 'dark' : null);
      fixture.destroy();
    },
  );

  it('hides the unknown-owner device row when the device reports no evidence', async () => {
    const fixture = await render('queue');
    fixture.detectChanges();
    expect(fixture.componentInstance.memory.getLegacyDeviceReviewState()).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="legacy-device-review-row"]')).toBeNull();
    fixture.destroy();
  });

  it('exports unknown-owner device evidence without syncing or archiving it', async () => {
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:device-evidence');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      const fixture = await render('legacy-device-before');
      const element = fixture.nativeElement as HTMLElement;
      fixture.detectChanges();
      const exportSpy = vi.spyOn(fixture.componentInstance.memory, 'exportLegacyDeviceReviewEvidence');
      const syncSpy = vi.spyOn(fixture.componentInstance.memory, 'processQueue');
      const archiveSpy = vi.spyOn(fixture.componentInstance.memory, 'archiveLegacyReviewItem');
      (element.querySelector('[data-testid="legacy-device-review-export"]') as HTMLButtonElement).click();
      await fixture.whenStable(); await settleExport(); fixture.detectChanges();
      expect(exportSpy).toHaveBeenCalledOnce();
      expect(syncSpy).not.toHaveBeenCalled();
      expect(archiveSpy).not.toHaveBeenCalled();
      expect(createObjectURL).toHaveBeenCalledOnce();
      expect(click).toHaveBeenCalledOnce();
      expect(fixture.componentInstance.memory.message()).toBe('已导出');
      const downloaded = createObjectURL.mock.calls[0]?.[0];
      expect(downloaded).toBeInstanceOf(Blob);
      expect(await downloaded.text()).toContain('legacy-device-preview-sentinel');
      expect(element.querySelector('[data-testid="legacy-device-review-row"]')).toBeTruthy();
      fixture.destroy();
    } finally {
      click.mockRestore(); vi.unstubAllGlobals();
    }
  });

  it('does not report success when the device evidence download fails', async () => {
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => { throw new Error('download blocked'); }),
      revokeObjectURL: vi.fn(),
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      const fixture = await render('legacy-device-before');
      const element = fixture.nativeElement as HTMLElement;
      fixture.detectChanges();
      const exportSpy = vi.spyOn(fixture.componentInstance.memory, 'exportLegacyDeviceReviewEvidence');
      (element.querySelector('[data-testid="legacy-device-review-export"]') as HTMLButtonElement).click();
      await fixture.whenStable(); await settleExport(); fixture.detectChanges();
      expect(exportSpy).toHaveBeenCalledOnce();
      expect(click).not.toHaveBeenCalled();
      expect(fixture.componentInstance.memory.message()).toContain('导出失败');
      expect(fixture.componentInstance.memory.message()).not.toContain('已导出');
      expect(element.querySelector('[data-testid="legacy-device-review-row"]')).toBeTruthy();
      fixture.destroy();
    } finally {
      click.mockRestore(); vi.unstubAllGlobals();
    }
  });

  it('renders the device export result link without executing an export', async () => {
    const createObjectURL = vi.fn(() => 'blob:should-not-run');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      const fixture = await render('legacy-device-result');
      const element = fixture.nativeElement as HTMLElement;
      fixture.detectChanges();
      const exportSpy = vi.spyOn(fixture.componentInstance.memory, 'exportLegacyDeviceReviewEvidence');
      expect(element.querySelector('[data-testid="legacy-device-review-row"]')).toBeTruthy();
      expect(fixture.componentInstance.memory.message()).toBe('已导出');
      expect(exportSpy).not.toHaveBeenCalled();
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      fixture.destroy();
    } finally {
      click.mockRestore(); vi.unstubAllGlobals();
    }
  });

});
