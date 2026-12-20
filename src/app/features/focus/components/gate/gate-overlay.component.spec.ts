import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GateService } from '../../../../../services/gate.service';
import { AuthService } from '../../../../../services/auth.service';
import { StartupGateHandoffReadinessService } from '../../../../../services/startup-gate-handoff-readiness.service';
import { DynamicModalService } from '../../../../../services/dynamic-modal.service';
import { ModalService } from '../../../../../services/modal.service';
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

  const sessionExpired = signal(false);
  const sessionInitialized = signal(false);
  const currentUserId = signal<string | null>('user-1');
  let authIdentityFence = 'generation-1';
  let presentationTokenAvailable = true;
  const readinessRevision = signal(0);
  const mockAuthService = {
    sessionExpired,
    sessionInitialized,
    currentUserId,
    captureAuthIdentityFence: () => authIdentityFence,
  };
  const presentationToken = {
    ownerId: 'user-1',
    ownerFence: 'user-1:generation-1',
    generation: 4,
  };
  const mockStartupGateReadiness = {
    revision: () => readinessRevision(),
    capturePresentationToken: vi.fn(
      (ownerId: string | null, ownerFence = '') => ownerId && presentationTokenAvailable
        ? {
          ownerId,
          ownerFence,
          generation: ownerFence.endsWith('generation-2') ? 5 : 4,
        }
        : null,
    ),
    markGatePresented: vi.fn(),
  };
  const stackDepth = signal(0);
  const mockDynamicModal = { stackDepth };
  const modalServiceDepth = signal(0);
  const mockModalService = { show: vi.fn(), stackDepth: modalServiceDepth };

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
    sessionExpired.set(false);
    sessionInitialized.set(false);
    authIdentityFence = 'generation-1';
    presentationTokenAvailable = true;
    readinessRevision.set(0);
    currentUserId.set('user-1');
    stackDepth.set(0);
    modalServiceDepth.set(0);

    await TestBed.configureTestingModule({
      imports: [GateOverlayComponent],
      providers: [
        { provide: GateService, useValue: mockGateService },
        { provide: StrataService, useValue: mockStrataService },
        { provide: FullRecoveryDownloadService, useValue: mockRecoveryDownload },
        { provide: AuthService, useValue: mockAuthService },
        { provide: StartupGateHandoffReadinessService, useValue: mockStartupGateReadiness },
        { provide: DynamicModalService, useValue: mockDynamicModal },
        { provide: ModalService, useValue: mockModalService },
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

  it('emits the Gate presentation receipt only after the overlay DOM renders', async () => {
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
    await fixture.whenStable();

    expect(mockStartupGateReadiness.capturePresentationToken).toHaveBeenCalledWith(
      'user-1',
      'user-1:generation-1',
    );
    expect(mockStartupGateReadiness.markGatePresented).toHaveBeenCalledWith(presentationToken);
  });

  it('refreshes the presentation receipt when the same owner is confirmed under a new fence', async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    mockStartupGateReadiness.markGatePresented.mockClear();

    authIdentityFence = 'generation-2';
    sessionInitialized.set(true);
    fixture.detectChanges();
    await fixture.whenStable();

    const refreshedToken = {
      ownerId: 'user-1',
      ownerFence: 'user-1:generation-2',
      generation: 5,
    };
    expect(mockStartupGateReadiness.capturePresentationToken).toHaveBeenLastCalledWith(
      'user-1',
      'user-1:generation-2',
    );
    expect(mockStartupGateReadiness.markGatePresented).toHaveBeenLastCalledWith(
      refreshedToken,
    );
  });

  it('refreshes the receipt when a new pending local generation arrives after mount', async () => {
    presentationTokenAvailable = false;
    fixture.detectChanges();
    await fixture.whenStable();
    mockStartupGateReadiness.markGatePresented.mockClear();

    authIdentityFence = 'generation-2';
    presentationTokenAvailable = true;
    readinessRevision.set(1);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(mockStartupGateReadiness.markGatePresented).toHaveBeenLastCalledWith({
      ownerId: 'user-1',
      ownerFence: 'user-1:generation-2',
      generation: 5,
    });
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

  it('shows the login entry only when the session is missing or expired', () => {
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="gate-login-entry"]')).toBeNull();

    sessionExpired.set(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="gate-login-entry"]')).not.toBeNull();

    sessionExpired.set(false);
    currentUserId.set(null);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="gate-login-entry"]')).not.toBeNull();
  });

  it('opens the existing login flow without touching gate state', () => {
    sessionExpired.set(true);
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('[data-testid="gate-login-entry"]') as HTMLButtonElement).click();

    expect(mockModalService.show).toHaveBeenCalledWith('login');
    expect(mockGateService.markAsRead).not.toHaveBeenCalled();
    expect(mockGateService.markAsCompleted).not.toHaveBeenCalled();
  });

  it('blocks Gate shortcuts while any modal is open or the event is already handled', () => {
    const component = fixture.componentInstance;
    const keyEvent = (defaultPrevented = false) => ({
      key: '1',
      target: document.body,
      defaultPrevented,
      preventDefault: vi.fn(),
    }) as unknown as KeyboardEvent;
    stackDepth.set(1);
    component.handleKeydown(keyEvent());
    expect(mockGateService.markAsRead).not.toHaveBeenCalled();

    stackDepth.set(0);
    modalServiceDepth.set(1);
    component.handleKeydown(keyEvent());
    expect(mockGateService.markAsRead).not.toHaveBeenCalled();

    modalServiceDepth.set(0);
    component.handleKeydown(keyEvent(true));
    expect(mockGateService.markAsRead).not.toHaveBeenCalled();

    component.handleKeydown(keyEvent());
    expect(mockGateService.markAsRead).toHaveBeenCalledTimes(1);
  });

});
