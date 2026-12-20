import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DockDailySlotComponent } from './dock-daily-slot.component';
import { DockEngineService } from '../../../../services/dock-engine.service';

describe('DockDailySlotComponent', () => {
  let fixture: ComponentFixture<DockDailySlotComponent>;
  let component: DockDailySlotComponent;

  const availableDailySlots = signal<any[]>([
    {
      id: 'slot-1',
      title: '维生素',
      maxDailyCount: 1,
      todayCompletedCount: 0,
      createdAt: new Date().toISOString(),
    },
  ]);
  const suspendedEntries = signal<any[]>([
    { taskId: 'A', title: '主任务 A', waitMinutes: 5, waitStartedAt: new Date().toISOString() },
    { taskId: 'B', title: '主任务 B', waitMinutes: 10, waitStartedAt: new Date().toISOString() },
  ]);

  const availableFragmentDockTasks = signal<any[]>([]);

  const mockEngine = {
    availableDailySlots,
    suspendedEntries,
    availableFragmentDockTasks,
    dailySlotService: {
      addDailySlot: vi.fn(),
      completeDailySlot: vi.fn(),
      removeDailySlot: vi.fn(),
    },
    switchToTask: vi.fn(),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    availableDailySlots.set([
      {
        id: 'slot-1',
        title: '维生素',
        maxDailyCount: 1,
        todayCompletedCount: 0,
        createdAt: new Date().toISOString(),
      },
    ]);
    suspendedEntries.set([
      { taskId: 'A', title: '主任务 A', waitMinutes: 5, waitStartedAt: new Date().toISOString() },
      { taskId: 'B', title: '主任务 B', waitMinutes: 10, waitStartedAt: new Date().toISOString() },
    ]);
    mockEngine.dailySlotService.addDailySlot.mockResolvedValue('slot-new');
    mockEngine.dailySlotService.completeDailySlot.mockResolvedValue(true);
    mockEngine.dailySlotService.removeDailySlot.mockResolvedValue(true);

    await TestBed.configureTestingModule({
      imports: [DockDailySlotComponent],
      providers: [{ provide: DockEngineService, useValue: mockEngine }],
    }).compileComponents();

    fixture = TestBed.createComponent(DockDailySlotComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should compute soonest waiting label from suspended entries', () => {
    expect(component.soonestWaitLabel()).toContain('主任务 A');
    expect(component.soonestWaitLabel()).toContain('5min');
  });

  it('uses a floating task label and a compact outlined count input', () => {
    component.showAddForm.set(true);
    fixture.detectChanges();

    const title = fixture.nativeElement.querySelector('[data-testid="dock-v3-daily-title-input"]') as HTMLInputElement;
    const count = fixture.nativeElement.querySelector('[data-testid="dock-v3-daily-count-input"]') as HTMLInputElement;

    expect(title.closest('label.nf-outlined-field')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('日常任务');
    expect(title.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(count.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('每日');
    expect(count.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(count.parentElement?.querySelector('.daily-count-unit')?.textContent?.trim()).toBe('次');
    expect(fixture.nativeElement.querySelector('.daily-add-submit')).not.toBeNull();
  });

  it('addSlot should call engine.addDailySlot and reset form after persistence succeeds', async () => {
    component.newTitle = '喝水';
    component.newMaxCount = 2;
    await component.addSlot();

    expect(mockEngine.dailySlotService.addDailySlot).toHaveBeenCalledWith('喝水', 2);
    expect(component.newTitle).toBe('');
    expect(component.newMaxCount).toBe(1);
    expect(component.showAddForm()).toBe(false);
  });

  it('addSlot should keep the form open when persistence fails', async () => {
    mockEngine.dailySlotService.addDailySlot.mockResolvedValueOnce('');
    component.newTitle = '喝水';
    component.newMaxCount = 2;
    component.showAddForm.set(true);

    await component.addSlot();

    expect(component.newTitle).toBe('喝水');
    expect(component.newMaxCount).toBe(2);
    expect(component.showAddForm()).toBe(true);
  });

  it('isSlotDone should match maxDailyCount rule', () => {
    expect(component.isSlotDone({ todayCompletedCount: 1, maxDailyCount: 1 })).toBe(true);
    expect(component.isSlotDone({ todayCompletedCount: 0, maxDailyCount: 1 })).toBe(false);
  });

  it('should disable always-on countdown breathe in performance motion profile', () => {
    expect(component.enableCountdownBreathe).toBe(false);
  });
});
