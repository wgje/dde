import { ApplicationRef, Component, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FlowDeleteConfirmComponent } from './flow-delete-confirm.component';
import type { Task } from '../../../../models';

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    title: '需要删除的任务',
    content: '',
    stage: 1,
    parentId: null,
    order: 0,
    rank: 1,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: '2026-06-08T00:00:00.000Z',
    displayId: '1',
    ...overrides,
  } as Task;
}

function textContent(fixture: ComponentFixture<FlowDeleteConfirmComponent>): string {
  return (fixture.nativeElement as HTMLElement).textContent ?? '';
}

function flushRender(fixture: ComponentFixture<FlowDeleteConfirmComponent>): void {
  fixture.detectChanges();
  TestBed.inject(ApplicationRef).tick();
}

function query(fixture: ComponentFixture<FlowDeleteConfirmComponent>, selector: string): HTMLElement {
  const element = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(selector);
  expect(element, selector).not.toBeNull();
  return element!;
}

function keydown(target: HTMLElement, key: string, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function renderTask(overrides: Partial<Task> = {}): ComponentFixture<FlowDeleteConfirmComponent> {
  const fixture = TestBed.createComponent(FlowDeleteConfirmComponent);
  fixture.componentRef.setInput('task', createTask(overrides));
  flushRender(fixture);
  return fixture;
}

describe('FlowDeleteConfirmComponent', () => {
  beforeEach(() => {
    const def = (FlowDeleteConfirmComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string, string> };
    }).ɵcmp;
    def.inputs = { ...def.inputs };
    def.outputs = { ...def.outputs };
    for (const name of ['task', 'keepChildren', 'hasChildren', 'isMobile', 'pending']) {
      def.inputs[name] = [name, 1, null];
    }
    for (const name of ['cancel', 'confirm', 'keepChildrenChange']) def.outputs[name] = name;
    TestBed.configureTestingModule({ imports: [FlowDeleteConfirmComponent] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('没有子任务时不应提示会同时删除子任务', () => {
    const fixture = renderTask();
    fixture.componentRef.setInput('hasChildren', false);
    flushRender(fixture);

    expect(textContent(fixture)).not.toContain('这将同时删除其所有子任务');
  });

  it('桌面端有子任务时应提供保留子任务选项', () => {
    const fixture = renderTask();
    fixture.componentRef.setInput('hasChildren', true);
    fixture.componentRef.setInput('isMobile', false);
    flushRender(fixture);

    expect(textContent(fixture)).toContain('保留子任务');
    expect(textContent(fixture)).toContain('子任务将提升到当前任务的父级');
    expect(query(fixture, 'input[type="checkbox"]')).not.toBeNull();
  });

  it('移动端有子任务时应把保留/删除子任务作为两个确认动作', () => {
    const confirmSpy = vi.spyOn(FlowDeleteConfirmComponent.prototype, 'requestConfirm');
    const fixture = renderTask();
    fixture.componentRef.setInput('hasChildren', true);
    fixture.componentRef.setInput('isMobile', true);
    flushRender(fixture);

    query(fixture, '[data-testid="flow-delete-confirm-children"]').click();
    query(fixture, '[data-testid="flow-delete-confirm-keep-children"]').click();

    expect(confirmSpy).toHaveBeenNthCalledWith(1, false);
    expect(confirmSpy).toHaveBeenNthCalledWith(2, true);
  });

  it('exposes one labelled modal and moves initial focus to the safe cancel action', () => {
    const fixture = renderTask();
    const dialog = query(fixture, '[role="dialog"]');
    const titleId = dialog.getAttribute('aria-labelledby');

    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(titleId).toBeTruthy();
    expect(fixture.nativeElement.querySelector(`#${titleId}`)?.textContent?.trim()).toBe('删除任务');
    expect(document.activeElement).toBe(query(fixture, '[data-testid="flow-delete-cancel"]'));
    expect(dialog.getAttribute('aria-busy')).toBeNull();
  });

  it('restores focus to the connected trigger after the task closes', () => {
    const trigger = document.body.appendChild(document.createElement('button'));
    trigger.textContent = 'delete trigger';
    trigger.focus();
    const fixture = renderTask();

    fixture.componentRef.setInput('task', null);
    flushRender(fixture);

    expect(document.activeElement).toBe(trigger);
    fixture.destroy();
    trigger.remove();
  });

  it('does not steal focus the user moved to another control while closing', () => {
    const trigger = document.body.appendChild(document.createElement('button'));
    const newTarget = document.body.appendChild(document.createElement('button'));
    trigger.focus();
    const fixture = renderTask();

    fixture.componentRef.setInput('task', null);
    newTarget.focus();
    flushRender(fixture);

    expect(document.activeElement).toBe(newTarget);
    fixture.destroy();
    trigger.remove();
    newTarget.remove();
  });

  it('does not move focus to a disconnected trigger when the modal is destroyed', () => {
    const trigger = document.body.appendChild(document.createElement('button'));
    trigger.focus();
    const fixture = renderTask();
    trigger.remove();
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');

    fixture.destroy();

    expect(focus).not.toHaveBeenCalled();
  });

  it('does not recapture the trigger when only data for the same open task changes', () => {
    const trigger = document.body.appendChild(document.createElement('button'));
    trigger.focus();
    const fixture = renderTask({ title: '第一版标题' });
    flushRender(fixture);
    expect(document.activeElement).toBe(query(fixture, '[data-testid="flow-delete-cancel"]'));
    const replacement = document.body.appendChild(document.createElement('button'));
    replacement.focus();

    fixture.componentRef.setInput('task', createTask({ title: '第二版标题' }));
    flushRender(fixture);
    expect(replacement).toBe(document.activeElement);

    query(fixture, '[data-testid="flow-delete-cancel"]').focus();
    fixture.componentRef.setInput('task', null);
    flushRender(fixture);
    expect(document.activeElement).toBe(trigger);
    fixture.destroy();
    trigger.remove();
    replacement.remove();
  });

  it('routes Escape and Tab through the dialog keydown contract', () => {
    const fixture = renderTask({ title: '键盘任务' });
    const cancelSpy = vi.spyOn(fixture.componentInstance.cancel, 'emit');
    const dialog = query(fixture, '[role="dialog"]');
    const cancel = query(fixture, '[data-testid="flow-delete-cancel"]');
    const remove = query(fixture, '[data-testid="flow-delete-confirm-submit"]');
    remove.focus();

    const escape = keydown(remove, 'Escape');
    expect(escape.defaultPrevented).toBe(true);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    remove.focus();
    keydown(remove, 'Tab');
    expect(document.activeElement).toBe(cancel);

    cancel.focus();
    keydown(cancel, 'Tab', true);
    expect(document.activeElement).toBe(remove);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('disables destructive confirmation while pending and guards direct handlers', () => {
    const fixture = renderTask({ title: '等待中的删除' });
    const confirmSpy = vi.spyOn(fixture.componentInstance.confirm, 'emit');
    const cancelSpy = vi.spyOn(fixture.componentInstance.cancel, 'emit');
    fixture.componentRef.setInput('hasChildren', true);
    fixture.componentRef.setInput('pending', true);
    flushRender(fixture);

    const remove = query(fixture, '[data-testid="flow-delete-confirm-submit"]') as HTMLButtonElement;
    const cancel = query(fixture, '[data-testid="flow-delete-cancel"]') as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    expect(remove.classList.contains('opacity-50')).toBe(true);
    remove.click();
    fixture.componentInstance.requestConfirm(false);
    expect(confirmSpy).not.toHaveBeenCalled();

    expect((query(fixture, 'input[type="checkbox"]') as HTMLInputElement).disabled).toBe(true);
    expect(cancel.disabled).toBe(false);
    cancel.click();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(query(fixture, '[role="dialog"]').getAttribute('aria-busy')).toBe('true');
  });

  it('describes recovery instead of irreversibility and keeps copy minimal', () => {
    const fixture = renderTask();
    const copy = textContent(fixture);

    expect(copy).toContain('移至回收站');
    expect(copy).not.toContain('此操作不可撤销');
  });
});
