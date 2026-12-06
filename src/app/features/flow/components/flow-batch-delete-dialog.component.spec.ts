import { ApplicationRef } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FlowBatchDeleteDialogComponent, type BatchDeleteDialogData } from './flow-batch-delete-dialog.component';

const DATA: BatchDeleteDialogData = {
  selectedIds: ['task-1', 'task-2'],
  impact: { total: 3, explicit: 2, cascaded: 1 },
};

function flushRender(fixture: ComponentFixture<FlowBatchDeleteDialogComponent>): void {
  fixture.detectChanges();
  TestBed.inject(ApplicationRef).tick();
}

function query(fixture: ComponentFixture<FlowBatchDeleteDialogComponent>, selector: string): HTMLElement {
  const element = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(selector);
  expect(element, selector).not.toBeNull();
  return element!;
}

function keydown(target: HTMLElement, key: string, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function render(data: BatchDeleteDialogData | null = DATA): ComponentFixture<FlowBatchDeleteDialogComponent> {
  const fixture = TestBed.createComponent(FlowBatchDeleteDialogComponent);
  fixture.componentRef.setInput('data', data);
  flushRender(fixture);
  return fixture;
}

describe('FlowBatchDeleteDialogComponent', () => {
  beforeEach(() => {
    const def = (FlowBatchDeleteDialogComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string, string> };
    }).ɵcmp;
    def.inputs = { ...def.inputs };
    def.outputs = { ...def.outputs };
    for (const name of ['data', 'isMobile']) def.inputs[name] = [name, 1, null];
    for (const name of ['cancel', 'confirm']) def.outputs[name] = name;
    TestBed.configureTestingModule({ imports: [FlowBatchDeleteDialogComponent] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes one labelled modal with the real impact and moves focus to cancel', () => {
    const fixture = render();
    const dialog = query(fixture, '[role="dialog"]');
    const titleId = dialog.getAttribute('aria-labelledby');

    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(titleId).toBeTruthy();
    expect(fixture.nativeElement.querySelector(`#${titleId}`)?.textContent?.trim()).toBe('批量删除任务');
    expect(dialog.textContent).toContain('3 个任务');
    expect(document.activeElement).toBe(query(fixture, '[data-testid="flow-batch-delete-cancel"]'));
  });

  it('routes Escape and traps forward/backward Tab focus', () => {
    const fixture = render();
    const cancelSpy = vi.spyOn(fixture.componentInstance.cancel, 'emit');
    const cancel = query(fixture, '[data-testid="flow-batch-delete-cancel"]');
    const confirm = query(fixture, '[data-testid="flow-batch-delete-confirm"]');

    keydown(confirm, 'Escape');
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    confirm.focus();
    keydown(confirm, 'Tab');
    expect(document.activeElement).toBe(cancel);

    cancel.focus();
    keydown(cancel, 'Tab', true);
    expect(document.activeElement).toBe(confirm);
  });

  it('updates the modal when data is opened after construction', () => {
    const fixture = TestBed.createComponent(FlowBatchDeleteDialogComponent);
    flushRender(fixture);
    expect(fixture.nativeElement.querySelector('[role="dialog"]')).toBeNull();

    fixture.componentRef.setInput('data', DATA);
    flushRender(fixture);
    expect(fixture.nativeElement.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.activeElement).toBe(query(fixture, '[data-testid="flow-batch-delete-cancel"]'));

    fixture.componentRef.setInput('data', null);
    flushRender(fixture);
    expect(fixture.nativeElement.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps cancel and confirm events working', () => {
    const fixture = render();
    const cancelSpy = vi.spyOn(fixture.componentInstance.cancel, 'emit');
    const confirmSpy = vi.spyOn(fixture.componentInstance.confirm, 'emit');

    query(fixture, '[data-testid="flow-batch-delete-cancel"]').click();
    query(fixture, '[data-testid="flow-batch-delete-confirm"]').click();

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
  });

  it('restores focus to the connected trigger after closing', () => {
    const trigger = document.body.appendChild(document.createElement('button'));
    trigger.textContent = 'batch delete';
    trigger.focus();
    const fixture = render();

    fixture.componentRef.setInput('data', null);
    flushRender(fixture);

    expect(document.activeElement).toBe(trigger);
    fixture.destroy();
    trigger.remove();
  });

  it('does not steal focus the user moved to another control while closing', () => {
    const trigger = document.body.appendChild(document.createElement('button'));
    const newTarget = document.body.appendChild(document.createElement('button'));
    trigger.focus();
    const fixture = render();

    fixture.componentRef.setInput('data', null);
    newTarget.focus();
    flushRender(fixture);

    expect(document.activeElement).toBe(newTarget);
    fixture.destroy();
    trigger.remove();
    newTarget.remove();
  });

  it('does not return focus to a removed trigger on destroy', () => {
    const trigger = document.body.appendChild(document.createElement('button'));
    trigger.focus();
    const fixture = render();
    trigger.remove();
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');

    fixture.destroy();

    expect(focus).not.toHaveBeenCalled();
  });
});
