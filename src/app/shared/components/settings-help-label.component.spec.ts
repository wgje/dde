import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsHelpLabelComponent } from './settings-help-label.component';

describe('SettingsHelpLabelComponent', () => {
  let fixture: ComponentFixture<SettingsHelpLabelComponent>;
  let trigger: HTMLButtonElement;
  let tooltip: HTMLElement;

  beforeEach(() => {
    vi.useFakeTimers();
    TestBed.configureTestingModule({ imports: [SettingsHelpLabelComponent] });
    fixture = TestBed.createComponent(SettingsHelpLabelComponent);
    fixture.componentRef.setInput('label', '大门');
    fixture.componentRef.setInput('help', '打开后，先处理昨日遗留任务。');
    fixture.detectChanges();
    trigger = fixture.nativeElement.querySelector('button');
    tooltip = fixture.nativeElement.querySelector('[role="tooltip"]');
  });

  afterEach(() => { fixture.destroy(); vi.useRealTimers(); });

  it('keeps help hidden initially and reveals it only after sustained mouse hover', () => {
    expect(trigger.textContent).toBe('大门');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(tooltip.getAttribute('aria-hidden')).toBe('true');
    fixture.componentInstance.onPointerEnter({ pointerType: 'mouse' } as PointerEvent);
    vi.advanceTimersByTime(449); fixture.detectChanges();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    vi.advanceTimersByTime(1); fixture.detectChanges();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.getAttribute('aria-describedby')).toBe(tooltip.id);
    expect(tooltip.textContent).toContain('昨日遗留任务');
  });

  it('cancels short hover and ignores touch hover', () => {
    fixture.componentInstance.onPointerEnter({ pointerType: 'mouse' } as PointerEvent);
    vi.advanceTimersByTime(200);
    fixture.componentInstance.onPointerLeave();
    vi.advanceTimersByTime(500);
    expect(fixture.componentInstance.expanded()).toBe(false);
    fixture.componentInstance.onPointerEnter({ pointerType: 'touch' } as PointerEvent);
    vi.advanceTimersByTime(500);
    expect(fixture.componentInstance.expanded()).toBe(false);
  });

  it('toggles on touch clicks without bubbling to an adjacent setting action', () => {
    const parentClick = vi.fn();
    fixture.nativeElement.addEventListener('click', parentClick);
    fixture.componentInstance.onPointerDown();
    trigger.dispatchEvent(new FocusEvent('focus')); fixture.detectChanges();
    expect(fixture.componentInstance.expanded()).toBe(false);
    trigger.click(); fixture.detectChanges();
    expect(fixture.componentInstance.expanded()).toBe(true);
    expect(parentClick).not.toHaveBeenCalled();
    trigger.click(); fixture.detectChanges();
    expect(fixture.componentInstance.expanded()).toBe(false);
  });

  it('supports keyboard focus and escape, outside taps, and nested scrolling', () => {
    trigger.dispatchEvent(new FocusEvent('focus')); fixture.detectChanges();
    expect(fixture.componentInstance.expanded()).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(fixture.componentInstance.expanded()).toBe(false);
    trigger.click();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(fixture.componentInstance.expanded()).toBe(false);
    trigger.click();
    trigger.dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(fixture.componentInstance.expanded()).toBe(false);
  });

  it('allows reading the tooltip under the pointer and closes when another help opens', () => {
    fixture.componentInstance.show();
    fixture.componentInstance.onPointerLeave();
    fixture.componentInstance.cancelClose();
    vi.advanceTimersByTime(200);
    expect(fixture.componentInstance.expanded()).toBe(true);
    document.dispatchEvent(new CustomEvent('nanoflow-settings-help-open', { detail: 'another-help' }));
    expect(fixture.componentInstance.expanded()).toBe(false);
  });

  it('keeps help within the viewport and flips it above an anchor near the bottom', () => {
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({ left: 260, top: 730, bottom: 750 } as DOMRect);
    vi.spyOn(tooltip, 'getBoundingClientRect').mockReturnValue({ width: 180, height: 90 } as DOMRect);
    vi.stubGlobal('innerWidth', 320);
    vi.stubGlobal('innerHeight', 800);
    fixture.componentInstance.show();
    expect(tooltip.style.left).toBe('124px');
    expect(tooltip.style.top).toBe('632px');
    vi.unstubAllGlobals();
  });
});
