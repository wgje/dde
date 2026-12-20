import { EnvironmentInjector, Injectable, type Injector } from '@angular/core';
import {
  sameRetryQueueMemoryProviderIdentity,
  type RetryQueueMemoryProviderEvidence,
  type RetryQueueMemoryProviderObservation,
  type RetryQueueMemorySnapshot,
  type RetryQueueMemorySnapshotReadResult,
} from './retry-queue-raw-evidence';

export type RetryQueueMemorySnapshotReader = (
  ownerUserId: string,
) => RetryQueueMemorySnapshot;

interface RegisteredMemorySnapshotProvider {
  readonly token: object;
  readonly scope: Injector;
  readonly generation: number;
  readonly epoch: number;
  readonly read: RetryQueueMemorySnapshotReader;
  active: boolean;
}

interface MemorySnapshotScopeState {
  generation: number;
  ambiguous: boolean;
  readonly providers: RegisteredMemorySnapshotProvider[];
}

interface MemorySnapshotScopeHistory {
  generation: number;
  lastRegistrationEpoch: number | null;
}

/**
 * DI-scoped, I/O-free registration seam for already-created RetryQueueService instances.
 * Export code peeks the registry for its own Injector instead of resolving the injectable, so
 * opening an export cannot instantiate the service or start its load/repair/background I/O.
 */
@Injectable({ providedIn: 'root' })
export class RetryQueueMemorySnapshotRegistry {
  private readonly scopes = new Map<Injector, MemorySnapshotScopeState>();
  private readonly scopeHistory = new WeakMap<Injector, MemorySnapshotScopeHistory>();
  private readonly scopeIds = new WeakMap<Injector, string>();
  private registrationCount = 0;
  private nextRegistrationEpoch = 0;
  private nextScopeId = 0;

  register(
    scope: Injector,
    token: object,
    read: RetryQueueMemorySnapshotReader,
  ): () => void {
    const state = this.scopeState(scope);
    for (let index = state.providers.length - 1; index >= 0; index -= 1) {
      const previous = state.providers[index];
      if (previous.token !== token) continue;
      previous.active = false;
      state.providers.splice(index, 1);
    }

    if (state.providers.length > 0) state.ambiguous = true;
    const generation = state.generation + 1;
    state.generation = generation;
    this.registrationCount += 1;
    const epoch = ++this.nextRegistrationEpoch;
    const registration: RegisteredMemorySnapshotProvider = {
      token,
      scope,
      generation,
      epoch,
      read,
      active: true,
    };
    state.providers.push(registration);
    this.scopeHistory.set(scope, {
      generation,
      lastRegistrationEpoch: epoch,
    });
    let unregistered = false;

    return () => {
      if (unregistered || !registration.active) return;
      unregistered = true;
      registration.active = false;
      state.generation += 1;
      const index = state.providers.indexOf(registration);
      if (index >= 0) state.providers.splice(index, 1);
      this.scopeHistory.set(scope, {
        generation: state.generation,
        lastRegistrationEpoch: registration.epoch,
      });
      if (state.providers.length === 0 && this.scopes.get(scope) === state) {
        this.scopes.delete(scope);
      }
    };
  }

  inspect(scope: Injector): RetryQueueMemoryProviderEvidence {
    const state = this.scopes.get(scope);
    const history = this.scopeHistory.get(scope);
    const activeProviderCount = this.activeProviderCount();
    const requestedScopeProviderCount = state?.providers.length ?? 0;
    const scopeGeneration = state?.generation ?? history?.generation ?? 0;
    const scopeId = this.scopeId(scope);
    const scopeKind = scope instanceof EnvironmentInjector ? 'environment' : 'injector';

    if (state) {
      const registration = state.providers[0];
      if (!state.ambiguous
        && state.providers.length === 1
        && registration?.active
        && registration.scope === scope) {
        return {
          schemaVersion: 1,
          status: 'active',
          scopeId,
          scopeKind,
          scopeGeneration,
          registrationEpoch: registration.epoch,
          registrationCount: this.registrationCount,
          activeProviderCount,
          requestedScopeProviderCount,
        };
      }
      return {
        schemaVersion: 1,
        status: 'ambiguous',
        scopeId,
        scopeKind,
        scopeGeneration,
        registrationEpoch: null,
        registrationCount: this.registrationCount,
        activeProviderCount,
        requestedScopeProviderCount,
      };
    }

    const status = history
      ? 'destroyed'
      : (activeProviderCount > 0 ? 'scope-mismatch' : 'not-instantiated');
    return {
      schemaVersion: 1,
      status,
      scopeId,
      scopeKind,
      scopeGeneration,
      registrationEpoch: null,
      registrationCount: this.registrationCount,
      activeProviderCount,
      requestedScopeProviderCount,
    };
  }

  readForOwner(scope: Injector, ownerUserId: string): RetryQueueMemorySnapshotReadResult {
    const provider = this.inspect(scope);
    if (provider.status !== 'active') {
      return { provider, snapshot: { status: 'unavailable' } };
    }
    const read = this.peek(scope);
    if (!read) {
      return {
        provider: { ...provider, status: 'ambiguous', registrationEpoch: null },
        snapshot: { status: 'unavailable' },
      };
    }
    const observation = this.observeProvider(scope, provider);
    let snapshot: RetryQueueMemorySnapshot;
    try {
      snapshot = read(ownerUserId);
    } catch {
      observation.cancel();
      return {
        provider: this.inspect(scope),
        snapshot: { status: 'read-error' },
        observation,
      };
    }
    const providerAfter = this.inspect(scope);
    if (providerAfter.status !== 'active'
      || !sameRetryQueueMemoryProviderIdentity(providerAfter, provider)) {
      observation.cancel();
      return { provider: providerAfter, snapshot: { status: 'unknown' }, observation };
    }
    return { provider, snapshot, observation };
  }

  private observeProvider(
    scope: Injector,
    provider: RetryQueueMemoryProviderEvidence,
  ): RetryQueueMemoryProviderObservation {
    let canceled = false;
    return {
      provider,
      isCurrent: () => {
        if (canceled) return false;
        const current = this.inspect(scope);
        return current.status === 'active'
          && sameRetryQueueMemoryProviderIdentity(current, provider);
      },
      currentProvider: () => this.inspect(scope),
      cancel: () => {
        canceled = true;
      },
    };
  }

  peek(scope: Injector): RetryQueueMemorySnapshotReader | null {
    const state = this.scopes.get(scope);
    if (!state || state.ambiguous || state.providers.length !== 1) return null;
    const registration = state.providers[0];
    if (!registration.active) return null;
    const capturedScopeGeneration = state.generation;
    const capturedRegistrationGeneration = registration.generation;

    return ownerUserId => {
      const currentState = this.scopes.get(scope);
      const currentRegistration = currentState?.providers[0];
      if (!registration.active
        || currentState !== state
        || currentState.ambiguous
        || currentState.providers.length !== 1
        || currentState.generation !== capturedScopeGeneration
        || registration.generation !== capturedRegistrationGeneration
        || currentRegistration !== registration) {
        return { status: 'unknown' };
      }
      return registration.read(ownerUserId);
    };
  }

  private scopeState(scope: Injector): MemorySnapshotScopeState {
    const existing = this.scopes.get(scope);
    if (existing) return existing;
    const created: MemorySnapshotScopeState = {
      generation: this.scopeHistory.get(scope)?.generation ?? 0,
      ambiguous: false,
      providers: [],
    };
    this.scopes.set(scope, created);
    return created;
  }

  private activeProviderCount(): number {
    let count = 0;
    for (const state of this.scopes.values()) {
      count += state.providers.filter(provider => provider.active).length;
    }
    return count;
  }

  private scopeId(scope: Injector): string {
    const existing = this.scopeIds.get(scope);
    if (existing) return existing;
    this.nextScopeId += 1;
    const id = `memory-scope-${this.nextScopeId}`;
    this.scopeIds.set(scope, id);
    return id;
  }
}
