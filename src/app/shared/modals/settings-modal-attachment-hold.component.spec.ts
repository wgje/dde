import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { SettingsModalAttachmentHoldComponent } from './settings-modal-attachment-hold.component';
import type { AttachmentHoldAction, AttachmentHoldEntryView } from './settings-modal/attachment-hold-ui.service';

@Component({
  standalone: true,
  imports: [SettingsModalAttachmentHoldComponent],
  template: `<app-settings-modal-attachment-hold [entries]="entries" (action)="seen.push($event)" />`,
})
class HostComponent {
  entries: readonly AttachmentHoldEntryView[] = [];
  readonly seen: AttachmentHoldAction[] = [];
}

async function renderHost(entries: readonly AttachmentHoldEntryView[]) {
  await TestBed.configureTestingModule({ imports: [HostComponent] }).compileComponents();
  const fixture = TestBed.createComponent(HostComponent);
  fixture.componentInstance.entries = entries;
  fixture.detectChanges();
  return fixture;
}

async function render(entries: readonly AttachmentHoldEntryView[], busyRunId: string | null = null) {
  await TestBed.configureTestingModule({
    imports: [SettingsModalAttachmentHoldComponent],
    errorOnUnknownElements: true,
    errorOnUnknownProperties: true,
  }).compileComponents();
  const fixture = TestBed.createComponent(SettingsModalAttachmentHoldComponent);
  fixture.componentRef.setInput('entries', entries);
  fixture.componentRef.setInput('busyRunId', busyRunId);
  fixture.detectChanges();
  return fixture;
}

const entry: AttachmentHoldEntryView = {
  runId: 'run-1', status: '本地已恢复', detail: '3 个对象 · 12-13 01:00', modes: ['published', 'settled'], canVerify: false,
};
const verifyEntry: AttachmentHoldEntryView = {
  runId: 'run-2', status: '需人工核对', detail: '3 个对象 · 12-13 01:00', modes: [], canVerify: true,
};

const retryEntry: AttachmentHoldEntryView = {
  runId: 'run-3', status: '需人工核对', detail: '3 个对象 · 12-13 01:00', modes: [], canVerify: true,
  canRetryAbandoned: true,
};

describe('SettingsModalAttachmentHoldComponent', () => {
  it('renders one compact row per hold with its status and actions', async () => {
    const fixture = await render([entry]);
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('[data-testid="attachment-hold-row"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="attachment-hold-status"]')?.textContent).toContain('本地已恢复');
    expect(host.querySelector('[data-testid="attachment-hold-published"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="attachment-hold-settled"]')).toBeTruthy();
  });

  it('emits published immediately but requires an explicit confirm for settled', async () => {
    const fixture = await render([entry]);
    const actions: AttachmentHoldAction[] = [];
    fixture.componentInstance.action.subscribe(action => actions.push(action));
    const host: HTMLElement = fixture.nativeElement;

    host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-published"]')!.click();
    expect(actions).toEqual([{ kind: 'release', runId: 'run-1', mode: 'published' }]);

    host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-settled"]')!.click();
    fixture.detectChanges();
    expect(actions).toHaveLength(1);
    expect(host.querySelector('[data-testid="attachment-hold-confirm"]')).toBeTruthy();

    host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-confirm"]')!.click();
    expect(actions[1]).toEqual({ kind: 'release', runId: 'run-1', mode: 'settled' });
  });

  it('cancelling the settled confirmation emits nothing', async () => {
    const fixture = await render([entry]);
    const actions: AttachmentHoldAction[] = [];
    fixture.componentInstance.action.subscribe(action => actions.push(action));
    const host: HTMLElement = fixture.nativeElement;
    host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-settled"]')!.click();
    fixture.detectChanges();
    host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-cancel"]')!.click();
    fixture.detectChanges();
    expect(actions).toEqual([]);
    expect(host.querySelector('[data-testid="attachment-hold-confirm"]')).toBeNull();
  });

  it('shows progress instead of actions while a run is busy', async () => {
    const fixture = await render([entry], 'run-1');
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('[data-testid="attachment-hold-busy"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="attachment-hold-published"]')).toBeNull();
  });

  it('keeps read-only holds visible without actions', async () => {
    const fixture = await render([{ runId: 'run-2', status: '服务端不一致', detail: '', modes: [], canVerify: false }]);
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelectorAll('[data-testid="attachment-hold-row"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="attachment-hold-published"]')).toBeNull();
    expect(host.querySelector('[data-testid="attachment-hold-settled"]')).toBeNull();
  });

  it('never confirms settled after the allowed modes changed', async () => {
    const fixture = await render([entry]);
    const actions: AttachmentHoldAction[] = [];
    fixture.componentInstance.action.subscribe(action => actions.push(action));
    const host: HTMLElement = fixture.nativeElement;
    host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-settled"]')!.click();
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="attachment-hold-confirm"]')).toBeTruthy();

    fixture.componentRef.setInput('entries', [{ ...entry, modes: ['published'] }]);
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="attachment-hold-confirm"]')).toBeNull();
    expect(actions).toEqual([]);
  });

  it('does not emit settled when the confirmation is stale at click time', async () => {
    const fixture = await render([entry]);
    const actions: AttachmentHoldAction[] = [];
    fixture.componentInstance.action.subscribe(action => actions.push(action));
    fixture.componentRef.setInput('entries', [{ ...entry, modes: [] }]);
    fixture.componentInstance.confirmSettled('run-1');
    expect(actions).toEqual([]);
  });

  it('labels settled as releasing an already-deleted target, not deleting one', async () => {
    const fixture = await render([entry]);
    const label = fixture.nativeElement.querySelector('[data-testid="attachment-hold-settled"]')?.textContent ?? '';
    expect(label).toContain('释放已删目标');
    expect(label).not.toContain('删除后');
  });

  it('does not offer read-back for an ordinary restorable hold', async () => {
    const fixture = await render([entry]);
    expect(fixture.nativeElement.querySelector('[data-testid="attachment-hold-verify"]')).toBeNull();
  });

  it('offers read-back for a durable unknown release', async () => {
    const fixture = await render([verifyEntry]);
    expect(fixture.nativeElement.querySelector('[data-testid="attachment-hold-verify"]')).toBeTruthy();
  });

  it('emits verify without releasing and blocks a stale click', async () => {
    const fixture = await render([verifyEntry]);
    const actions: AttachmentHoldAction[] = [];
    fixture.componentInstance.action.subscribe(action => actions.push(action));
    const host: HTMLElement = fixture.nativeElement;
    host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-verify"]')!.click();
    expect(actions).toEqual([{ kind: 'verify', runId: 'run-2' }]);

    fixture.componentRef.setInput('entries', [{ ...verifyEntry, canVerify: false }]);
    fixture.componentInstance.verify('run-2');
    expect(actions).toHaveLength(1);
  });

  it('hides verify while a run is busy', async () => {
    const fixture = await render([verifyEntry], 'run-2');
    expect(fixture.nativeElement.querySelector('[data-testid="attachment-hold-verify"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="attachment-hold-busy"]')).toBeTruthy();
  });

  it('propagates the action to a parent template binding', async () => {
    const fixture = await renderHost([entry]);
    fixture.nativeElement.querySelector('[data-testid="attachment-hold-published"]').click();
    expect(fixture.componentInstance.seen).toEqual([{ kind: 'release', runId: 'run-1', mode: 'published' }]);
  });
  it('emits abandoned retry only after the holding read-back state is rendered', async () => {
    const fixture = await render([retryEntry]);
    const actions: AttachmentHoldAction[] = [];
    fixture.componentInstance.action.subscribe(action => actions.push(action));
    const host: HTMLElement = fixture.nativeElement;
    host.querySelector<HTMLButtonElement>('[data-testid="attachment-hold-retry-abandoned"]')!.click();
    expect(actions).toEqual([{ kind: 'retry-abandoned', runId: 'run-3' }]);
  });

});
