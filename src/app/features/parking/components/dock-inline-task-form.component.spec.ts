import { ComponentFixture, TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DockInlineTaskFormComponent } from './dock-inline-task-form.component';

describe('DockInlineTaskFormComponent', () => {
  let fixture: ComponentFixture<DockInlineTaskFormComponent>;
  let component: DockInlineTaskFormComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [DockInlineTaskFormComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(DockInlineTaskFormComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('reflows the full-row title, notched selects, unit fields, detail, and pill action', () => {
    const title = fixture.nativeElement.querySelector('[data-testid="dock-v3-task-title-input"]') as HTMLInputElement;
    const lane = fixture.nativeElement.querySelector('[data-testid="dock-v3-task-lane-select"]') as HTMLSelectElement;
    const load = fixture.nativeElement.querySelector('[data-testid="dock-v3-task-load-select"]') as HTMLSelectElement;
    const expected = fixture.nativeElement.querySelector('[data-testid="dock-v3-expected-input"]') as HTMLInputElement;
    const wait = fixture.nativeElement.querySelector('[data-testid="dock-v3-wait-input"]') as HTMLInputElement;
    const detail = fixture.nativeElement.querySelector('[data-testid="dock-v3-task-detail-input"]') as HTMLInputElement;
    const submit = fixture.nativeElement.querySelector('[data-testid="dock-v3-create-submit"]') as HTMLButtonElement;

    expect(title.closest('label.nf-outlined-field')?.classList.contains('dock-task-title-field')).toBe(true);
    expect(title.closest('label.nf-outlined-field')?.classList.contains('nf-outlined-field--compact')).toBe(false);
    expect(title.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(lane.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('分区');
    expect(lane.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(lane.getAttribute('aria-label')).toBe('任务分区');
    expect(load.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('负荷');
    expect(load.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(load.getAttribute('aria-label')).toBe('认知负荷');
    expect(expected.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('预计');
    expect(expected.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(expected.parentElement?.querySelector('.dock-number-unit')?.textContent?.trim()).toBe('分钟');
    expect(wait.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('等待');
    expect(wait.parentElement?.querySelector('.dock-number-unit')?.textContent?.trim()).toBe('分钟');
    expect(detail.closest('label.nf-outlined-field')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('任务详情（可选）');
    expect(detail.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(submit.classList.contains('dock-create-button')).toBe(true);
  });

  it('emits lane and load changes from the outlined selects', () => {
    const laneChange = vi.fn();
    const loadChange = vi.fn();
    component.taskLaneChange.subscribe(laneChange);
    component.taskLoadChange.subscribe(loadChange);
    const lane = fixture.nativeElement.querySelector('[data-testid="dock-v3-task-lane-select"]') as HTMLSelectElement;
    const load = fixture.nativeElement.querySelector('[data-testid="dock-v3-task-load-select"]') as HTMLSelectElement;

    lane.value = 'combo-select';
    lane.dispatchEvent(new Event('change'));
    load.value = 'high';
    load.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(laneChange).toHaveBeenCalledWith('combo-select');
    expect(loadChange).toHaveBeenCalledWith('high');
  });

  it('emits field changes for parent-owned draft state', () => {
    const taskTitleChange = vi.fn();
    component.taskTitleChange.subscribe(taskTitleChange);
    const input = fixture.nativeElement.querySelector('input[type="text"]') as HTMLInputElement;

    input.value = 'New Dock Task';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(taskTitleChange).toHaveBeenCalledWith('New Dock Task');
  });

  it('disables create while pending or title is blank', () => {
    component.taskTitle = '   ';
    fixture.detectChanges();

    const button = fixture.nativeElement.querySelector('[data-testid="dock-v3-create-submit"]') as HTMLButtonElement;

    expect(button.disabled).toBe(true);

    component.taskTitle = 'Ready';
    component.createPending = true;
    fixture.detectChanges();

    expect(button.disabled).toBe(true);
  });

  it('emits create requests from the submit button', () => {
    const createTask = vi.fn();
    component.taskTitle = 'Ready';
    component.createTask.subscribe(createTask);
    fixture.detectChanges();

    const button = fixture.nativeElement.querySelector('[data-testid="dock-v3-create-submit"]') as HTMLButtonElement;
    button.click();

    expect(createTask).toHaveBeenCalledOnce();
  });
});
