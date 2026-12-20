import { EnvironmentInjector, Injector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RetryQueueMemorySnapshot } from './retry-queue-raw-evidence';
import { normalizeRetryQueueMemoryProviderEvidence } from './retry-queue-raw-evidence';
import { RetryQueueMemorySnapshotRegistry } from './retry-queue-memory-snapshot-provider';

describe('RetryQueue memory snapshot provider registry', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('isolates registrations by Injector scope and invalidates captured readers on destroy', () => {
    const registry = new RetryQueueMemorySnapshotRegistry();
    const scopeA = Injector.create({ providers: [] });
    const scopeB = Injector.create({ providers: [] });
    const readA = vi.fn((): RetryQueueMemorySnapshot => ({ status: 'ready', items: [] }));
    const readB = vi.fn((): RetryQueueMemorySnapshot => ({ status: 'unknown' }));
    const unregisterA = registry.register(scopeA, {}, readA);
    const unregisterB = registry.register(scopeB, {}, readB);
    const capturedA = registry.peek(scopeA);
    const capturedB = registry.peek(scopeB);

    expect(capturedA?.('user-1')).toEqual({ status: 'ready', items: [] });
    expect(capturedB?.('user-1')).toEqual({ status: 'unknown' });
    expect(readA).toHaveBeenCalledWith('user-1');
    expect(readB).toHaveBeenCalledWith('user-1');

    unregisterA();
    expect(registry.peek(scopeA)).toBeNull();
    expect(capturedA?.('user-1')).toEqual({ status: 'unknown' });
    expect(capturedB?.('user-1')).toEqual({ status: 'unknown' });
    expect(readB).toHaveBeenCalledTimes(2);

    unregisterB();
    expect(registry.peek(scopeB)).toBeNull();
    expect(capturedB?.('user-1')).toEqual({ status: 'unknown' });
  });

  it('fails closed for ambiguous multi-provider scopes and never revives older captures', () => {
    const registry = new RetryQueueMemorySnapshotRegistry();
    const scope = Injector.create({ providers: [] });
    const first = vi.fn((): RetryQueueMemorySnapshot => ({ status: 'ready', items: [] }));
    const second = vi.fn((): RetryQueueMemorySnapshot => ({ status: 'ready', items: [] }));
    const unregisterFirst = registry.register(scope, { id: 'first' }, first);
    const capturedFirst = registry.peek(scope);
    expect(capturedFirst?.('user-1')).toEqual({ status: 'ready', items: [] });
    const unregisterSecond = registry.register(scope, { id: 'second' }, second);

    expect(capturedFirst?.('user-1')).toEqual({ status: 'unknown' });
    expect(registry.inspect(scope)).toMatchObject({
      status: 'ambiguous',
      requestedScopeProviderCount: 2,
      activeProviderCount: 2,
    });
    expect(registry.peek(scope)).toBeNull();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();

    unregisterSecond();
    expect(registry.peek(scope)).toBeNull();
    expect(capturedFirst?.('user-1')).toEqual({ status: 'unknown' });
    expect(first).toHaveBeenCalledTimes(1);

    unregisterFirst();
    expect(registry.peek(scope)).toBeNull();
    const unregisterFresh = registry.register(scope, { id: 'fresh' }, second);
    expect(registry.peek(scope)?.('user-1')).toEqual({ status: 'ready', items: [] });
    expect(second).toHaveBeenCalledTimes(1);
    unregisterFresh();
  });

  it('uses separate registry instances for separate root injectors', () => {
    const rootA = Injector.create({
      providers: [{ provide: RetryQueueMemorySnapshotRegistry, useClass: RetryQueueMemorySnapshotRegistry }],
    });
    const rootB = Injector.create({
      providers: [{ provide: RetryQueueMemorySnapshotRegistry, useClass: RetryQueueMemorySnapshotRegistry }],
    });
    const registryA = rootA.get(RetryQueueMemorySnapshotRegistry);
    const registryB = rootB.get(RetryQueueMemorySnapshotRegistry);
    const readA = vi.fn((): RetryQueueMemorySnapshot => ({ status: 'ready', items: [] }));
    const readB = vi.fn((): RetryQueueMemorySnapshot => ({ status: 'unknown' }));

    registryA.register(rootA, {}, readA);
    registryB.register(rootB, {}, readB);

    expect(registryA).not.toBe(registryB);
    expect(registryA.peek(rootA)?.('user-1')).toEqual({ status: 'ready', items: [] });
    expect(registryB.peek(rootB)?.('user-1')).toEqual({ status: 'unknown' });
    expect(registryA.peek(rootB)).toBeNull();
    expect(registryB.peek(rootA)).toBeNull();
  });

  it('rechecks provider identity after read and exposes a cancellable observer', () => {
    const registry = new RetryQueueMemorySnapshotRegistry();
    const root = Injector.create({ providers: [] });
    let unregister!: () => void;
    const read = vi.fn((): RetryQueueMemorySnapshot => {
      unregister();
      return { status: 'ready', items: [] };
    });
    unregister = registry.register(root, {}, read);

    const result = registry.readForOwner(root, 'user-1');

    expect(read).toHaveBeenCalledWith('user-1');
    expect(result.provider.status).toBe('destroyed');
    expect(result.snapshot).toEqual({ status: 'unknown' });
    expect(result.observation?.isCurrent()).toBe(false);

    const fresh = Injector.create({ providers: [] });
    const unregisterFresh = registry.register(fresh, {}, () => ({ status: 'ready', items: [] }));
    const freshResult = registry.readForOwner(fresh, 'user-1');
    expect(freshResult.provider.status).toBe('active');
    expect(freshResult.observation?.isCurrent()).toBe(true);
    freshResult.observation?.cancel();
    expect(freshResult.observation?.isCurrent()).toBe(false);
    unregisterFresh();
  });

  it('keeps active provider metadata valid when another scope is active and an unregistered scope is not destroyed', () => {
    const registry = new RetryQueueMemorySnapshotRegistry();
    const rootA = Injector.create({ providers: [] });
    const rootB = Injector.create({ providers: [] });
    const fresh = Injector.create({ providers: [] });
    const unregisterA = registry.register(rootA, { id: 'a' }, () => ({ status: 'ready', items: [] }));
    const unregisterB = registry.register(rootB, { id: 'b' }, () => ({ status: 'ready', items: [] }));

    const activeA = registry.inspect(rootA);
    expect(activeA).toMatchObject({
      status: 'active',
      activeProviderCount: 2,
      requestedScopeProviderCount: 1,
      scopeGeneration: 1,
      registrationEpoch: 1,
      registrationCount: 2,
    });
    expect(normalizeRetryQueueMemoryProviderEvidence(activeA)).toEqual(activeA);
    expect(registry.inspect(fresh)).toMatchObject({
      status: 'scope-mismatch',
      activeProviderCount: 2,
      requestedScopeProviderCount: 0,
    });

    unregisterA();
    expect(registry.inspect(rootA)).toMatchObject({
      status: 'destroyed',
      activeProviderCount: 1,
      requestedScopeProviderCount: 0,
      scopeGeneration: 2,
    });
    unregisterB();
    expect(registry.inspect(fresh)).toMatchObject({
      status: 'not-instantiated',
      activeProviderCount: 0,
      requestedScopeProviderCount: 0,
      registrationCount: 2,
    });
  });

  it('reports not-instantiated, active, scope-mismatch and destroyed provider epochs explicitly', () => {
    const registry = new RetryQueueMemorySnapshotRegistry();
    const root = Injector.create({ providers: [] });
    const other = Injector.create({ providers: [] });
    const read = vi.fn((): RetryQueueMemorySnapshot => ({ status: 'ready', items: [] }));

    expect(registry.inspect(root)).toMatchObject({
      status: 'not-instantiated',
      registrationEpoch: null,
      registrationCount: 0,
      activeProviderCount: 0,
      requestedScopeProviderCount: 0,
    });

    const unregisterFirst = registry.register(root, { id: 'first' }, read);
    const active = registry.inspect(root);
    expect(active).toMatchObject({
      status: 'active',
      scopeKind: 'environment',
      scopeGeneration: 1,
      registrationEpoch: 1,
      registrationCount: 1,
      requestedScopeProviderCount: 1,
      activeProviderCount: 1,
    });
    expect(active.scopeId).toEqual(expect.any(String));
    expect(registry.inspect(other)).toMatchObject({
      status: 'scope-mismatch',
      activeProviderCount: 1,
      requestedScopeProviderCount: 0,
    });
    expect(registry.readForOwner(root, 'user-1')).toMatchObject({
      provider: { status: 'active', registrationEpoch: 1 },
      snapshot: { status: 'ready', items: [] },
    });

    unregisterFirst();
    expect(registry.inspect(root)).toMatchObject({
      status: 'destroyed',
      scopeGeneration: 2,
      registrationEpoch: null,
      registrationCount: 1,
      activeProviderCount: 0,
    });
    expect(registry.inspect(other)).toMatchObject({
      status: 'not-instantiated',
      requestedScopeProviderCount: 0,
      scopeGeneration: 0,
    });
    expect(registry.readForOwner(root, 'user-1')).toMatchObject({
      provider: { status: 'destroyed', registrationEpoch: null },
      snapshot: { status: 'unavailable' },
    });

    const unregisterSecond = registry.register(root, { id: 'second' }, read);
    expect(registry.inspect(root)).toMatchObject({
      status: 'active',
      scopeGeneration: 3,
      registrationEpoch: 2,
      registrationCount: 2,
    });
    unregisterSecond();
  });

  it('keeps real parent and child EnvironmentInjector scopes isolated with fail-closed captures', () => {
    TestBed.configureTestingModule({
      providers: [{ provide: RetryQueueMemorySnapshotRegistry, useClass: RetryQueueMemorySnapshotRegistry }],
    });
    const root = TestBed.inject(EnvironmentInjector);
    const child = createEnvironmentInjector([], root);
    const registry = root.get(RetryQueueMemorySnapshotRegistry);
    const rootRead = vi.fn((): RetryQueueMemorySnapshot => ({ status: 'ready', items: [] }));
    const childRead = vi.fn((): RetryQueueMemorySnapshot => ({ status: 'ready', items: [{ scope: 'child' }] }));
    const unregisterRoot = registry.register(root, {}, rootRead);
    const unregisterChild = registry.register(child, {}, childRead);
    const capturedRoot = registry.peek(root);
    const capturedChild = registry.peek(child);

    expect(capturedRoot?.('user-1')).toEqual({ status: 'ready', items: [] });
    expect(capturedChild?.('user-1')).toEqual({ status: 'ready', items: [{ scope: 'child' }] });
    unregisterRoot();
    expect(registry.peek(root)).toBeNull();
    expect(capturedRoot?.('user-1')).toEqual({ status: 'unknown' });
    expect(registry.peek(child)).not.toBeNull();
    expect(capturedChild?.('user-1')).toEqual({ status: 'ready', items: [{ scope: 'child' }] });
    unregisterChild();
    expect(capturedChild?.('user-1')).toEqual({ status: 'unknown' });
    child.destroy();
  });
});
