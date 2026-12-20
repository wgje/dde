import { Injector } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';

import { StartupGateHandoffReadinessService } from './startup-gate-handoff-readiness.service';

function createService() {
  const injector = Injector.create({
    providers: [
      {
        provide: StartupGateHandoffReadinessService,
        useClass: StartupGateHandoffReadinessService,
      },
    ],
  });

  return injector.get(StartupGateHandoffReadinessService);
}

describe('StartupGateHandoffReadinessService', () => {
  it('waits for a current-owner local decision before publishing handoff', () => {
    const service = createService();
    const generation = service.beginLocalDecision('user-1');

    expect(service.canPublishHandoff('user-1')).toBe(false);

    service.markLocalDecision('user-1', generation, 'clear');

    expect(service.canPublishHandoff('user-1')).toBe(true);
  });

  it('requires the current presentation token when the local decision is pending', () => {
    const service = createService();
    const generation = service.beginLocalDecision('user-1');
    service.markLocalDecision('user-1', generation, 'pending');
    const token = service.capturePresentationToken('user-1');

    expect(service.canPublishHandoff('user-1')).toBe(false);

    service.markGatePresented({ ownerId: 'user-1', ownerFence: 'user-1', generation: generation + 1 });
    expect(service.canPublishHandoff('user-1')).toBe(false);

    service.markGatePresented(token);
    expect(service.canPublishHandoff('user-1')).toBe(true);
  });

  it('does not wait for remote auth when no local owner exists', () => {
    const service = createService();

    expect(service.canPublishHandoff(null)).toBe(true);
  });

  it('invalidates stale owner decisions, presentations and same-owner probe results', () => {
    const service = createService();
    const firstGeneration = service.beginLocalDecision('user-1');
    service.markLocalDecision('user-1', firstGeneration, 'pending');
    service.markGatePresented(service.capturePresentationToken('user-1'));
    expect(service.canPublishHandoff('user-1')).toBe(true);

    const secondGeneration = service.beginLocalDecision('user-1');
    service.markLocalDecision('user-1', firstGeneration, 'clear');
    service.markGatePresented({ ownerId: 'user-1', ownerFence: 'user-1', generation: firstGeneration });
    expect(service.canPublishHandoff('user-1')).toBe(false);

    expect(service.canPublishHandoff('user-2')).toBe(false);
    expect(service.canPublishHandoff('user-1')).toBe(false);
    service.markLocalDecision('user-2', secondGeneration, 'clear');
    expect(service.canPublishHandoff('user-2')).toBe(false);

    const thirdGeneration = service.beginLocalDecision('user-2');
    service.markLocalDecision('user-2', thirdGeneration, 'clear');
    expect(service.canPublishHandoff('user-2')).toBe(true);
  });

  it('does not reuse a decision after the same owner identity fence changes', () => {
    const service = createService();
    const generation = service.beginLocalDecision('user-1', 'user-1:fence-1');
    service.markLocalDecision('user-1', generation, 'clear');
    expect(service.canPublishHandoff('user-1', 'user-1:fence-1')).toBe(true);

    expect(service.canPublishHandoff('user-1', 'user-1:fence-2')).toBe(false);
    expect(service.canPublishHandoff('user-1', 'user-1:fence-1')).toBe(false);
  });

  it('keeps pending presentation distinct from bounded failure and releases once on lazy-load failure', () => {
    const service = createService();
    const listener = vi.fn();
    service.subscribe(listener);
    const generation = service.beginLocalDecision('user-1', 'user-1:fence-1');
    service.markLocalDecision('user-1', generation, 'pending');
    expect(service.isPendingGatePresentation('user-1', 'user-1:fence-1')).toBe(true);
    expect(service.isPendingGatePresentation('user-1', 'user-1:fence-2')).toBe(false);
    listener.mockClear();

    service.markLazyLoadFailed('user-1', 'user-1:fence-1');
    expect(service.isPendingGatePresentation('user-1', 'user-1:fence-1')).toBe(false);
    expect(service.canPublishHandoff('user-1', 'user-1:fence-1')).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    service.markLazyLoadFailed('user-1', 'user-1:fence-1');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('records an undecided lazy-load failure as failed until bounded recovery', () => {
    const service = createService();
    const listener = vi.fn();
    service.subscribe(listener);
    service.beginLocalDecision('user-1', 'user-1:fence-1');
    expect(service.isLocalDecisionUndecided('user-1', 'user-1:fence-1')).toBe(true);
    listener.mockClear();

    service.markLazyLoadFailed('user-1', 'user-1:fence-2');
    service.markLazyLoadFailed('user-2', 'user-2:fence-1');
    expect(listener).not.toHaveBeenCalled();
    expect(service.canPublishHandoff('user-1', 'user-1:fence-1')).toBe(false);

    service.markLazyLoadFailed('user-1', 'user-1:fence-1');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(service.isLocalDecisionFailed('user-1', 'user-1:fence-1')).toBe(true);
    expect(service.isLocalDecisionUndecided('user-1', 'user-1:fence-1')).toBe(false);
    expect(service.canPublishHandoff('user-1', 'user-1:fence-1')).toBe(false);

    service.forceRelease('user-1', 'user-1:fence-1');
    expect(service.canPublishHandoff('user-1', 'user-1:fence-1')).toBe(true);
  });

  it('preserves a late-owner lazy-load failure across local probe startup', () => {
    const service = createService();
    service.markLazyLoadFailed('user-1', 'user-1:fence-1');
    service.beginLocalDecision('user-1', 'user-1:fence-1');

    expect(service.isLocalDecisionFailed('user-1', 'user-1:fence-1')).toBe(true);
    expect(service.canPublishHandoff('user-1', 'user-1:fence-1')).toBe(false);
  });

  it('keeps undecided and failed local reads distinct from pending presentation', () => {
    const service = createService();
    const generation = service.beginLocalDecision('user-1');
    expect(service.isPendingGatePresentation('user-1')).toBe(false);

    service.markLocalDecisionFailed('user-1', generation);
    expect(service.isPendingGatePresentation('user-1')).toBe(false);
    expect(service.canPublishHandoff('user-1')).toBe(false);
  });

  it('scopes forced release to one owner probe generation and notifies listeners', () => {
    const service = createService();
    const listener = vi.fn();
    const unsubscribe = service.subscribe(listener);
    const firstGeneration = service.beginLocalDecision('user-1');
    service.markLocalDecisionFailed('user-1', firstGeneration);
    expect(service.canPublishHandoff('user-1')).toBe(false);

    service.forceRelease('user-1');
    expect(service.canPublishHandoff('user-1')).toBe(true);
    expect(listener).toHaveBeenCalled();

    service.beginLocalDecision('user-1');
    expect(service.canPublishHandoff('user-1')).toBe(false);

    service.forceRelease('user-1');
    expect(service.canPublishHandoff('user-2')).toBe(false);
    service.forceRelease('user-1');
    expect(service.canPublishHandoff('user-2')).toBe(false);
    unsubscribe();
  });
});
