import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoAttachmentHoldPreviewComponent } from './demo-attachment-hold-preview.component';

async function render(state: string) {
  await TestBed.configureTestingModule({
    imports: [DemoAttachmentHoldPreviewComponent],
    errorOnUnknownElements: true,
    errorOnUnknownProperties: true,
  }).compileComponents();
  const fixture = TestBed.createComponent(DemoAttachmentHoldPreviewComponent);
  fixture.componentRef.setInput('state', state);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return fixture;
}

describe('DemoAttachmentHoldPreviewComponent', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); TestBed.resetTestingModule(); });

  it.each(['review', 'release-available', 'busy', 'released-result', 'unconfirmed-result', 'verify-available', 'verify-result', 'retry-abandoned-available', 'retry-abandoned-result'])(
    'mounts the real hold panel in %s without storage or network access',
    async state => {
      const open = vi.spyOn(indexedDB, 'open');
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const fixture = await render(state);
      expect(fixture.nativeElement.querySelector('[data-testid="demo-attachment-hold-preview"]')).toBeTruthy();
      expect(fixture.nativeElement.querySelector('[data-testid="attachment-hold"]')).toBeTruthy();
      expect(open).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('shows only read-only rows when nothing is releasable', async () => {
    const fixture = await render('review');
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('[data-testid="attachment-hold-published"]')).toBeTruthy();
    expect(host.querySelectorAll('[data-testid="attachment-hold-row"]')).toHaveLength(3);
  });

  it('pre-renders the released result without performing a release', async () => {
    const fixture = await render('released-result');
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('[data-testid="attachment-hold-notice"]')?.textContent).toContain('保护已释放');
    expect(host.querySelector('[data-testid="attachment-hold-published"]')).toBeNull();
  });

  it('shows read-back only for an unconfirmed release and keeps it in memory', async () => {
    const fixture = await render('verify-available');
    const host: HTMLElement = fixture.nativeElement;
    const button = host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-verify"]');
    expect(button).toBeTruthy();
    button!.click();
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="attachment-hold-notice"]')?.textContent).toContain('已确认保护已释放（预览）');
    expect(host.querySelector('[data-testid="attachment-hold-verify"]')).toBeNull();
  });

  it('pre-renders the verified result without performing read-back', async () => {
    const fixture = await render('verify-result');
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('[data-testid="attachment-hold-notice"]')?.textContent).toContain('已确认保护已释放');
    expect(host.querySelector('[data-testid="attachment-hold-verify"]')).toBeNull();
  });

  it('offers an explicit abandoned retry after holding read-back and updates only memory', async () => {
    const fixture = await render('retry-abandoned-available');
    const host: HTMLElement = fixture.nativeElement;
    const button = host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-retry-abandoned"]');
    expect(button).toBeTruthy();
    button!.click();
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="attachment-hold-notice"]')?.textContent).toContain('已请求重试放弃（预览）');
    expect(host.querySelector('[data-testid="attachment-hold-retry-abandoned"]')).toBeNull();
  });

  it('pre-renders the abandoned retry result without performing another retry', async () => {
    const fixture = await render('retry-abandoned-result');
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('[data-testid="attachment-hold-notice"]')?.textContent).toContain('重试放弃已完成（预览）');
    expect(host.querySelector('[data-testid="attachment-hold-retry-abandoned"]')).toBeNull();
  });

  it('keeps actions in memory when clicked', async () => {
    const fixture = await render('release-available');
    const host: HTMLElement = fixture.nativeElement;
    host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-published"]')!.click();
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="attachment-hold-notice"]')?.textContent).toContain('预览');
  });
});
