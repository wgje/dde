import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoQueueRestorePreviewComponent } from './demo-queue-restore-preview.component';
import { DemoPreviewPageComponent } from './demo-preview-page.component';
import { SettingsModalQueueRestoreComponent } from '../shared/modals/settings-modal-queue-restore.component';

describe('real queue recovery development preview', () => {
  afterEach(() => TestBed.resetTestingModule());
  function render(state = 'preview') {
    TestBed.configureTestingModule({ imports: [DemoQueueRestorePreviewComponent] });
    const fixture = TestBed.createComponent(DemoQueueRestorePreviewComponent);
    fixture.componentRef.setInput('state', state); fixture.detectChanges();
    return fixture;
  }
  it('initially mounts the production preview with meaningful counts and no file/storage access', () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const fixture = render();
    expect(fixture.debugElement.query(By.directive(SettingsModalQueueRestoreComponent))).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('待同步操作 2 个');
    expect(fixture.nativeElement.textContent).toContain('失败记录 1 条');
    expect(fixture.nativeElement.querySelector('[data-testid="queue-restore-confirm"]')).not.toBeNull();
    expect(storage).not.toHaveBeenCalled(); fixture.destroy(); storage.mockRestore();
  });
  it('confirms only the fixture and remount resets its result with a fresh identity', () => {
    const fixture = render(); const original = fixture.componentInstance.fixtureId;
    fixture.nativeElement.querySelector('[data-testid="queue-restore-confirm"]').click(); fixture.detectChanges();
    expect(fixture.componentInstance.actionCount()).toBe(1);
    expect(fixture.nativeElement.querySelector('[data-testid="queue-restore-result"]')).not.toBeNull();
    fixture.destroy(); TestBed.resetTestingModule();
    const fresh = render(); expect(fresh.componentInstance.fixtureId).not.toBe(original);
    expect(fresh.componentInstance.done()).toBe(false); fresh.destroy();
  });
  it('the direct result route initially shows the real result without performing confirmation', () => {
    const fixture = render('restored');
    expect(fixture.debugElement.query(By.directive(SettingsModalQueueRestoreComponent))).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="queue-restore-result"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="queue-restore-evidence"]')).not.toBeNull();
    expect(fixture.componentInstance.actionCount()).toBe(0); fixture.destroy();
  });
  it.each(['preview', 'restored'])('the actual direct route initially mounts the real %s section', state => {
    const definition = (DemoPreviewPageComponent as unknown as { ɵcmp: { inputs: Record<string, unknown> } }).ɵcmp;
    definition.inputs = { ...definition.inputs };
    for (const name of ['widget', 'state']) definition.inputs[name] = [name, 1, null];
    TestBed.configureTestingModule({ imports: [DemoPreviewPageComponent] });
    const fixture = TestBed.createComponent(DemoPreviewPageComponent);
    fixture.componentRef.setInput('widget', 'settings-queue'); fixture.componentRef.setInput('state', state);
    fixture.detectChanges(); TestBed.flushEffects(); fixture.detectChanges();
    expect(fixture.debugElement.query(By.directive(SettingsModalQueueRestoreComponent))).not.toBeNull();
    const example = fixture.debugElement.query(By.directive(DemoQueueRestorePreviewComponent)).componentInstance as DemoQueueRestorePreviewComponent;
    expect(example.actionCount()).toBe(0);
    expect(!!fixture.nativeElement.querySelector('[data-testid="queue-restore-result"]')).toBe(state === 'restored');
    fixture.destroy();
  });

});
