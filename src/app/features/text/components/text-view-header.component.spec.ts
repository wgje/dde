import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextViewHeaderComponent, type TextScopeTask } from './text-view-header.component';

describe('TextViewHeaderComponent task range selection', () => {
  let fixture: ComponentFixture<TextViewHeaderComponent>;
  const roots: TextScopeTask[] = Array.from({ length: 80 }, (_, index) => ({
    id: crypto.randomUUID(), displayId: String(index + 1),
    title: index === 28 ? '性能 PERF 与界面一致性检查' : `任务分支 ${index + 1}`,
  }));

  function search(value: string): HTMLInputElement {
    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    return input;
  }

  beforeEach(async () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    document.body.innerHTML = '';
    TestBed.resetTestingModule();
    // This Vitest lane uses Angular JIT; supply the signal bindings that AOT emits in the app.
    const def = (TextViewHeaderComponent as unknown as { ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string, string> } }).ɵcmp;
    def.inputs = { ...def.inputs };
    def.outputs = { ...def.outputs };
    for (const name of ['isMobile', 'isOpen', 'roots', 'selected', 'label']) def.inputs[name] = [name, 1, null];
    for (const name of ['menuToggle', 'columnCollapse', 'openChange', 'scopeChange']) def.outputs[name] = name;
    await TestBed.configureTestingModule({ imports: [TextViewHeaderComponent] }).compileComponents();
    fixture = TestBed.createComponent(TextViewHeaderComponent);
    document.body.appendChild(fixture.nativeElement);
    fixture.componentRef.setInput('roots', roots);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentInstance.openChange.subscribe(open => fixture.componentRef.setInput('isOpen', open));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });
  afterEach(() => {
    fixture.destroy();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    document.body.innerHTML = '';
  });

  it('keeps the search input grouped inside its shared focus-indicator row', async () => {
    const input = fixture.nativeElement.querySelector('input[role="combobox"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.parentElement?.classList.contains('scope-search')).toBe(true);
    input.focus();
    await Promise.resolve();
    fixture.detectChanges();
    const inputStyle = getComputedStyle(input);
    expect(inputStyle.outlineStyle).toBe('none');
    expect(inputStyle.boxShadow).toBe('none');
  });

  it('searches many branches by normalized name and display ID while keeping all tasks available', () => {
    search('ＰＥＲＦ ２９');
    expect(fixture.componentInstance.matches().map(task => task.id)).toEqual([roots[28].id]);
    expect(fixture.nativeElement.querySelector('.scope-results').textContent).toContain('性能 PERF');
    expect(fixture.nativeElement.querySelector('.scope-results-label').textContent).toContain('1 / 80');
    expect(fixture.nativeElement.querySelector('.all-tasks').textContent).toContain('全部任务');
  });

  it('commits a keyboard-selected root ID, closes, and returns focus to the trigger', async () => {
    const selected = vi.fn();
    fixture.componentInstance.scopeChange.subscribe(selected);
    const input = search('PERF');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    fixture.detectChanges();
    await Promise.resolve();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(selected).toHaveBeenCalledExactlyOnceWith(roots[28].id);
    expect(fixture.nativeElement.querySelector('.scope-panel')).toBeNull();
    expect(document.activeElement).toBe(fixture.nativeElement.querySelector('.scope-trigger'));
  });

  it('does not change task range when Enter is pressed on an empty search result', () => {
    const selected = vi.fn();
    fixture.componentInstance.scopeChange.subscribe(selected);
    const input = search('不存在的范围');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    fixture.detectChanges();
    expect(selected).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('.scope-empty').textContent).toContain('没有匹配');
    expect(fixture.nativeElement.querySelector('.scope-panel')).not.toBeNull();
  });

  it('leaves IME confirmation alone and closes with Escape without changing the selection', () => {
    const selected = vi.fn();
    fixture.componentInstance.scopeChange.subscribe(selected);
    const input = search('PERF');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
    expect(selected).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    expect(selected).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('.scope-panel')).toBeNull();
  });

  it('supports arrow selection and an explicit return to all tasks', () => {
    const selected = vi.fn();
    fixture.componentInstance.scopeChange.subscribe(selected);
    const input = search('');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    fixture.detectChanges();
    expect(input.getAttribute('aria-activedescendant')).toBe(`${fixture.componentInstance.instanceId}-option-1`);
    (fixture.nativeElement.querySelector('.all-tasks') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(selected).toHaveBeenCalledExactlyOnceWith('all');
  });

  it('clears the previous search after closing and reopening', () => {
    search('PERF');
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    fixture.detectChanges();
    expect(fixture.componentInstance.isOpen()).toBe(false);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    expect(fixture.componentInstance.query()).toBe('');
    expect(fixture.componentInstance.matches()).toHaveLength(80);
  });
});
