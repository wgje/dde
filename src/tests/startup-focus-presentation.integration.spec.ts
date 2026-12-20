import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../services/auth.service';
import { BlackBoxService } from '../services/black-box.service';
import { BlackBoxSyncService } from '../services/black-box-sync.service';
import { BootStageService } from '../services/boot-stage.service';
import { FocusStartupProbeService } from '../services/focus-startup-probe.service';
import { GateService } from '../services/gate.service';
import { LoggerService } from '../services/logger.service';
import { StartupGateHandoffReadinessService } from '../services/startup-gate-handoff-readiness.service';
import { blackBoxEntriesMap, focusPreferences, gateState, resetFocusState, setBlackBoxEntries } from '../state/focus-stores';
import type { BlackBoxEntry } from '../models/focus';

describe('startup and resume Gate presentation', () => {
  beforeEach(() => {
    resetFocusState();
    focusPreferences.update(value => ({ ...value, gateEnabled: true }));
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  async function flush() {
    for (let round = 0; round < 12; round += 1) await Promise.resolve();
  }

  function createProbe() {
    const owner = 'review-owner';
    const currentOwner = signal<string | null>(owner);
    const identityFence = signal('fence-1');
    const handedOff = signal(false);
    let durableEntries: BlackBoxEntry[] = [];
    let finishPull = () => {};
    const firstPull = new Promise<void>(resolve => { finishPull = resolve; });
    const entry: BlackBoxEntry = {
      id: crypto.randomUUID(), projectId: crypto.randomUUID(), userId: owner,
      content: 'isolated review fixture', date: '2000-01-01',
      createdAt: '2000-01-01T00:00:00.000Z', updatedAt: '2000-01-01T00:00:00.000Z',
      isRead: false, isCompleted: false, isArchived: false, snoozeCount: 0, deletedAt: null,
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const pullChanges = vi.fn().mockResolvedValue(undefined).mockImplementationOnce(async () => {
      await firstPull;
      durableEntries = [entry];
      setBlackBoxEntries(durableEntries);
    });
    const loadFromLocal = vi.fn(async () => { setBlackBoxEntries(durableEntries); });
    TestBed.configureTestingModule({ providers: [
      FocusStartupProbeService, GateService, StartupGateHandoffReadinessService,
      { provide: AuthService, useValue: {
        currentUserId: currentOwner, captureAuthIdentityFence: identityFence,
      } },
      { provide: BootStageService, useValue: { isWorkspaceHandoffReady: handedOff } },
      { provide: LoggerService, useValue: { ...logger, category: () => logger } },
      { provide: BlackBoxService, useValue: {
        getExpectedSyncUserId: currentOwner, loadFromServer: vi.fn().mockResolvedValue(undefined),
      } },
      { provide: BlackBoxSyncService, useValue: {
        loadFromLocal, pullChanges,
      } },
    ] });
    return {
      service: TestBed.inject(FocusStartupProbeService),
      readiness: TestBed.inject(StartupGateHandoffReadinessService),
      owner, handedOff, finishPull, entry, identityFence, currentOwner, loadFromLocal,
    };
  }

  it('keeps the presented workspace stable after deferred remote Gate data is reloaded on resume', async () => {
    const { service, handedOff, finishPull, entry } = createProbe();
    service.initialize();
    await flush();
    expect(gateState()).toBe('bypassed');
    handedOff.set(true);
    finishPull();
    await flush();
    expect(gateState()).toBe('bypassed');
    await service.recheckGate({ source: 'resume-local', reloadLocal: true });
    expect(gateState()).toBe('bypassed');
    expect(blackBoxEntriesMap().get(entry.id)?.content).toBe(entry.content);
    await service.recheckGate({ source: 'manual', reloadLocal: true });
    expect(gateState()).toBe('reviewing');
  });

  it('keeps the local presentation decision stable when remote data arrives before handoff', async () => {
    const { service, readiness, owner, finishPull } = createProbe();
    service.initialize();
    await flush();
    expect(readiness.canPublishHandoff(owner, `${owner}:fence-1`)).toBe(true);
    finishPull();
    await flush();
    expect(gateState()).toBe('bypassed');
    expect(readiness.canPublishHandoff(owner, `${owner}:fence-1`)).toBe(true);
  });

  it('allows the next day to perform a fresh local Gate decision', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));
    const { service, handedOff, finishPull } = createProbe();
    service.initialize();
    await flush();
    handedOff.set(true);
    finishPull();
    await flush();
    vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
    await service.recheckGate({ source: 'resume-local', reloadLocal: true });
    expect(gateState()).toBe('reviewing');
  });

  it('preserves the same owner presentation through provisional identity confirmation', async () => {
    const { service, finishPull, identityFence, readiness, owner } = createProbe();
    service.initialize();
    await flush();
    finishPull();
    await flush();
    identityFence.set('confirmed-fence');
    service.initialize();
    await flush();
    expect(gateState()).toBe('bypassed');
    expect(readiness.canPublishHandoff(owner, `${owner}:confirmed-fence`)).toBe(true);
  });

  it('rejects a remote completion captured before the same owner identity fence changes', async () => {
    const { service, finishPull, identityFence } = createProbe();
    service.initialize();
    await flush();
    identityFence.set('confirmed-fence');
    finishPull();
    await flush();
    expect(service.isProbeDone()).toBe(false);
    expect(gateState()).toBe('bypassed');
    service.initialize();
    await flush();
    expect(service.isProbeDone()).toBe(true);
    expect(gateState()).toBe('bypassed');
  });

  it('does not let a stale owner rejection clear the current owner reviewing state', async () => {
    const { service, currentOwner, identityFence, loadFromLocal, entry, finishPull } = createProbe();
    let rejectOldLoad = (_error: Error): void => undefined;
    loadFromLocal.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectOldLoad = reject; }));
    service.initialize();
    await flush();
    currentOwner.set('owner-B');
    identityFence.set('fence-B');
    loadFromLocal.mockImplementationOnce(async () => {
      setBlackBoxEntries([{ ...entry, id: crypto.randomUUID(), userId: 'owner-B' }]);
    });
    service.initialize();
    await flush();
    expect(service.hasPendingGateWork()).toBe(true);
    rejectOldLoad(new Error('old owner read failed'));
    await flush();
    expect(gateState()).toBe('reviewing');
    expect(service.hasPendingGateWork()).toBe(true);
    finishPull();
    await flush();
  });

  it('registers a presentation token for an explicit widget remote Gate decision', async () => {
    const { service, readiness, owner, finishPull } = createProbe();
    service.primeWidgetWorkspaceGateSync();
    service.initialize();
    await flush();
    finishPull();
    await flush();
    expect(gateState()).toBe('reviewing');
    const token = readiness.capturePresentationToken(owner, `${owner}:fence-1`);
    expect(token).not.toBeNull();
    expect(readiness.canPublishHandoff(owner, `${owner}:fence-1`)).toBe(false);
    readiness.markGatePresented(token);
    expect(readiness.canPublishHandoff(owner, `${owner}:fence-1`)).toBe(true);
  });

  it('does not reuse a project entry warmup after the same owner identity fence changes', async () => {
    const { service, identityFence, loadFromLocal, finishPull } = createProbe();
    let finishWarmup = (): void => undefined;
    loadFromLocal.mockImplementationOnce(() => new Promise<void>(resolve => { finishWarmup = resolve; }));
    service.warmProjectEntryGateSnapshot();
    await flush();
    identityFence.set('confirmed-fence');
    finishWarmup();
    await flush();
    service.checkGateForProjectEntry();
    await flush();
    expect(loadFromLocal).toHaveBeenCalledTimes(2);
    finishPull();
    await flush();
  });

  it('starts a fresh automatic decision after sign out and sign in to the same owner', async () => {
    const { service, currentOwner, identityFence, finishPull, owner } = createProbe();
    service.initialize();
    await flush();
    finishPull();
    await flush();
    expect(gateState()).toBe('bypassed');
    currentOwner.set(null);
    service.initialize();
    currentOwner.set(owner);
    identityFence.set('signed-in-again');
    service.initialize();
    await flush();
    expect(gateState()).toBe('reviewing');
  });
});
