import { EnvironmentInjector, Injector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RetryQueueMemorySnapshot } from './retry-queue-raw-evidence';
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
