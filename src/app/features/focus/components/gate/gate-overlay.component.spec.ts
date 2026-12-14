import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GateService } from '../../../../../services/gate.service';
import { FullRecoveryDownloadService } from '../../../../../services/full-recovery-download.service';
import { StrataService } from '../../../../../services/strata.service';
import { StrataLayer } from '../../../../../models/focus';
import { GateActionsComponent } from './gate-actions.component';
import { GateCardComponent } from './gate-card.component';
import { GateOverlayComponent } from './gate-overlay.component';

@Component({
  selector: 'app-gate-card',
  standalone: true,
  template: '<div data-testid="gate-card">stub gate card</div>',
})
class StubGateCardComponent {}

@Component({
  selector: 'app-gate-actions',
  standalone: true,
  template: '<div data-testid="gate-actions">stub gate actions</div>',
})
class StubGateActionsComponent {}

describe('GateOverlayComponent', () => {
  let fixture: ComponentFixture<GateOverlayComponent>;

  const layers = signal<StrataLayer[]>([]);
  const progress = signal({ current: 1, total: 3 });
  const showCompletion = signal(false);
  const isActive = signal(true);

  const mockGateService = {
    isActive,
    showCompletionMessage: showCompletion,
    impactTick: signal(0),
    progress,
    markAsRead: vi.fn(),
    markAsCompleted: vi.fn(),
  };

  const recoveryExporting = signal(false);
  const mockRecoveryDownload = {
    exporting: recoveryExporting,
    rawEvidenceAvailable: signal(false),
    exportRawEvidence: vi.fn<() => Promise<void>>(),
    export: vi.fn<() => Promise<void>>(),
  };

  const mockStrataService = {
    layers,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    recoveryExporting.set(false);
    mockRecoveryDownload.rawEvidenceAvailable.set(false);
    mockRecoveryDownload.exportRawEvidence.mockResolvedValue(undefined);
    mockRecoveryDownload.export.mockResolvedValue(undefined);

    layers.set([
      {
        date: '2026-02-06',
        items: [{ type: 'black_box', id: 'bb-1', title: '第一条记录', completedAt: '2026-02-06T10:00:00Z' }],
        opacity: 1,
      },
    ]);
    progress.set({ current: 1, total: 3 });
    showCompletion.set(false);
    isActive.set(true);

    await TestBed.configureTestingModule({
      imports: [GateOverlayComponent],
      providers: [
        { provide: GateService, useValue: mockGateService },
        { provide: StrataService, useValue: mockStrataService },
        { provide: FullRecoveryDownloadService, useValue: mockRecoveryDownload },
      ],
    })
      .overrideComponent(GateOverlayComponent, {
        remove: {
          imports: [GateCardComponent, GateActionsComponent],
        },
        add: {
          imports: [StubGateCardComponent, StubGateActionsComponent],
        },
      })
      .compileComponents();

    fixture = TestBed.createComponent(GateOverlayComponent);
  });

  afterEach(() => {
    fixture?.destroy();
    TestBed.resetTestingModule();
  });

  it('offers raw evidence only after divergence and never changes Gate state', async () => {
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="gate-raw-evidence-export"]')).toBeNull();
    mockRecoveryDownload.rawEvidenceAvailable.set(true);
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('[data-testid="gate-raw-evidence-export"]');
    button.click();
    await fixture.whenStable();
    expect(mockRecoveryDownload.exportRawEvidence).toHaveBeenCalledTimes(1);
    expect(mockRecoveryDownload.export).not.toHaveBeenCalled();
    expect(mockGateService.markAsRead).not.toHaveBeenCalled();
    expect(mockGateService.markAsCompleted).not.toHaveBeenCalled();
    recoveryExporting.set(true);
    fixture.detectChanges();
    expect(button.disabled).toBe(true);
  });

  it('should render gate overlay with rubble chips and strata preview', () => {
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('沉积之门');
    expect(text).toContain('2026-02-06');

    const chips = fixture.nativeElement.querySelectorAll('.rubble-chip');
    expect(chips.length).toBe(3);
  });

  it('consumes recovery export rejection at the click boundary', async () => {
    mockRecoveryDownload.export.mockRejectedValueOnce(new Error('export failed'));
    fixture.detectChanges();

    const button = fixture.nativeElement.querySelector('[data-testid="gate-recovery-export"]') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(() => button.click()).not.toThrow();
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    expect(mockRecoveryDownload.export).toHaveBeenCalledTimes(1);
  });

  it('should render completion message safely', () => {
    showCompletion.set(true);
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('沉积完成');
  });
});
