import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { DemoPreviewPanelComponent } from './demo-preview-panel.component';
import { DEMO_PREVIEW_SCENARIOS, demoPreviewHref } from './demo-preview-registry';

describe('DemoPreviewPanelComponent compact catalog', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('keeps the original workspace clear until the user opens the example catalog', () => {
    TestBed.configureTestingModule({ imports: [DemoPreviewPanelComponent] });
    const fixture = TestBed.createComponent(DemoPreviewPanelComponent);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="demo-preview-launcher"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[role="dialog"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('.examples')).toBeNull();
  });

  it('shows registered examples grouped by feature and opens the original preview in a new tab', () => {
    TestBed.configureTestingModule({ imports: [DemoPreviewPanelComponent] });
    const fixture = TestBed.createComponent(DemoPreviewPanelComponent);
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('[data-testid="demo-preview-launcher"]') as HTMLButtonElement).click();
    fixture.detectChanges();

    const links = [...fixture.nativeElement.querySelectorAll('.example-links a')] as HTMLAnchorElement[];
    expect(fixture.nativeElement.querySelector('[role="dialog"]')).not.toBeNull();
    expect(links).toHaveLength(DEMO_PREVIEW_SCENARIOS.length);
    expect(links.every(link => link.target === '_blank' && link.href.includes('/#/dev-preview/'))).toBe(true);
    expect(links.some(link => link.href === new URL(demoPreviewHref('task', 'siyuan'), window.location.href).href)).toBe(true);
  });

  it('filters the catalog and closes without navigating the workspace', () => {
    TestBed.configureTestingModule({ imports: [DemoPreviewPanelComponent] });
    const fixture = TestBed.createComponent(DemoPreviewPanelComponent);
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('[data-testid="demo-preview-launcher"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    const search = fixture.nativeElement.querySelector('input[type="search"]') as HTMLInputElement;
    search.value = '思源';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    const links = [...fixture.nativeElement.querySelectorAll('.example-links a')] as HTMLAnchorElement[];
    expect(links.length).toBeGreaterThan(0);
    expect(links.length).toBeLessThan(DEMO_PREVIEW_SCENARIOS.length);

    (fixture.nativeElement.querySelector('[aria-label="关闭示例目录"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[role="dialog"]')).toBeNull();
  });
});
