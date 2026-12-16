import { Injectable, type Injector } from '@angular/core';
import type { RetryQueueMemorySnapshot } from './retry-queue-raw-evidence';

export type RetryQueueMemorySnapshotReader = (
  ownerUserId: string,
) => RetryQueueMemorySnapshot;

interface RegisteredMemorySnapshotProvider {
  readonly token: object;
  readonly scope: Injector;
  readonly generation: number;
  readonly read: RetryQueueMemorySnapshotReader;
  active: boolean;
}

interface MemorySnapshotScopeState {
  generation: number;
  ambiguous: boolean;
  readonly providers: RegisteredMemorySnapshotProvider[];
}

/**
 * DI-scoped, I/O-free registration seam for already-created RetryQueueService instances.
 * Export code peeks the registry for its own Injector instead of resolving the injectable, so
 * opening an export cannot instantiate the service or start its load/repair/background I/O.
 */
@Injectable({ providedIn: 'root' })
export class RetryQueueMemorySnapshotRegistry {
  private readonly scopes = new Map<Injector, MemorySnapshotScopeState>();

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
    const registration: RegisteredMemorySnapshotProvider = {
      token,
      scope,
      generation,
      read,
      active: true,
    };
    state.providers.push(registration);
    let unregistered = false;

    return () => {
      if (unregistered || !registration.active) return;
      unregistered = true;
      registration.active = false;
      state.generation += 1;
      const index = state.providers.indexOf(registration);
      if (index >= 0) state.providers.splice(index, 1);
      if (state.providers.length === 0 && this.scopes.get(scope) === state) {
        this.scopes.delete(scope);
      }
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
    const created: MemorySnapshotScopeState = { generation: 0, ambiguous: false, providers: [] };
    this.scopes.set(scope, created);
    return created;
  }
}
