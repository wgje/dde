import { Injectable, signal } from '@angular/core';

export type StartupGateLocalDecision = 'clear' | 'pending';
export type StartupGateLocalDecisionState =
  | 'undecided'
  | StartupGateLocalDecision
  | 'failed';

export interface StartupGatePresentationToken {
  readonly ownerId: string;
  readonly ownerFence: string;
  readonly generation: number;
}

/**
 * Keeps the startup loader closed until a locally-known Gate is actually
 * presentable, without making startup depend on remote Gate/auth work.
 */
@Injectable({ providedIn: 'root' })
export class StartupGateHandoffReadinessService {
  private observedOwnerId: string | null = null;
  private observedOwnerFence = '';
  private generation = 0;
  private localDecisionOwnerId: string | null = null;
  private localDecisionOwnerFence = '';
  private localDecision: StartupGateLocalDecisionState = 'undecided';
  private lazyLoadFailureOwnerId: string | null = null;
  private lazyLoadFailureOwnerFence = '';
  private gatePresentationToken: StartupGatePresentationToken | null = null;
  private forcedRelease: StartupGatePresentationToken | null = null;
  private readonly readinessRevision = signal(0);
  private readonly readinessListeners = new Set<() => void>();

  revision(): number {
    return this.readinessRevision();
  }

  canPublishHandoff(
    ownerId: string | null,
    ownerFence: string = ownerId ?? '',
  ): boolean {
    this.observeOwnerScope(ownerId, ownerFence);
    if (!ownerId) {
      return true;
    }

    if (this.matchesCurrentToken(this.forcedRelease, ownerId, ownerFence)) {
      return true;
    }

    if (
      this.localDecisionOwnerId !== ownerId
      || this.localDecisionOwnerFence !== ownerFence
    ) {
      return false;
    }

    if (this.localDecision === 'clear') {
      return true;
    }

    return this.localDecision === 'pending'
      && this.matchesCurrentToken(this.gatePresentationToken, ownerId, ownerFence);
  }

  isLocalDecisionUndecided(
    ownerId: string | null,
    ownerFence: string = ownerId ?? '',
  ): boolean {
    return !!ownerId
      && !this.matchesCurrentToken(this.forcedRelease, ownerId, ownerFence)
      && this.observedOwnerId === ownerId
      && this.observedOwnerFence === ownerFence
      && this.localDecision === 'undecided';
  }

  isPendingGatePresentation(
    ownerId: string | null,
    ownerFence: string = ownerId ?? '',
  ): boolean {
    return !!ownerId
      && !this.matchesCurrentToken(this.forcedRelease, ownerId, ownerFence)
      && this.localDecisionOwnerId === ownerId
      && this.localDecisionOwnerFence === ownerFence
      && this.localDecision === 'pending';
  }

  isLocalDecisionFailed(
    ownerId: string | null,
    ownerFence: string = ownerId ?? '',
  ): boolean {
    return !!ownerId
      && !this.matchesCurrentToken(this.forcedRelease, ownerId, ownerFence)
      && this.localDecisionOwnerId === ownerId
      && this.localDecisionOwnerFence === ownerFence
      && this.localDecision === 'failed';
  }

  beginLocalDecision(
    ownerId: string,
    ownerFence: string = ownerId,
  ): number {
    this.observeOwnerScope(ownerId, ownerFence);
    this.generation += 1;
    this.localDecisionOwnerId = ownerId;
    this.localDecisionOwnerFence = ownerFence;
    this.localDecision = this.matchesLazyLoadFailure(ownerId, ownerFence)
      ? 'failed'
      : 'undecided';
    this.gatePresentationToken = null;
    this.notifyReadinessChanged();
    return this.generation;
  }

  markLocalDecision(
    ownerId: string,
    generation: number,
    decision: StartupGateLocalDecision,
  ): void {
    if (!this.isCurrentToken({ ownerId, generation })) {
      return;
    }

    this.localDecision = decision;
    this.clearLazyLoadFailure(ownerId, this.localDecisionOwnerFence);
    this.notifyReadinessChanged();
  }

  markLocalDecisionFailed(ownerId: string, generation: number): void {
    if (!this.isCurrentToken({ ownerId, generation })) {
      return;
    }

    this.localDecision = 'failed';
    this.notifyReadinessChanged();
  }

  markLazyLoadFailed(
    ownerId: string | null,
    ownerFence: string = ownerId ?? '',
  ): void {
    if (!ownerId) {
      return;
    }

    if (this.observedOwnerId === null) {
      this.observeOwnerScope(ownerId, ownerFence);
    }

    if (
      this.observedOwnerId !== ownerId
      || this.observedOwnerFence !== ownerFence
      || (
        this.localDecisionOwnerId !== null
        && (
          this.localDecisionOwnerId !== ownerId
          || this.localDecisionOwnerFence !== ownerFence
        )
      )
    ) {
      return;
    }

    if (this.localDecision === 'pending') {
      if (this.matchesCurrentToken(this.forcedRelease, ownerId, ownerFence)) {
        return;
      }

      this.forcedRelease = {
        ownerId,
        ownerFence,
        generation: this.generation,
      };
      this.notifyReadinessChanged();
      return;
    }

    if (this.localDecision !== 'undecided') {
      return;
    }

    this.lazyLoadFailureOwnerId = ownerId;
    this.lazyLoadFailureOwnerFence = ownerFence;
    this.localDecision = 'failed';
    this.notifyReadinessChanged();
  }

  capturePresentationToken(
    ownerId: string | null,
    ownerFence: string = ownerId ?? '',
  ): StartupGatePresentationToken | null {
    if (!ownerId) {
      return null;
    }

    const token = { ownerId, ownerFence, generation: this.generation };
    return this.isCurrentToken(token) ? token : null;
  }

  markGatePresented(token: StartupGatePresentationToken | null): void {
    if (!token || !this.isCurrentToken(token)) {
      return;
    }

    if (
      this.gatePresentationToken?.ownerId === token.ownerId
      && this.gatePresentationToken.ownerFence === token.ownerFence
      && this.gatePresentationToken.generation === token.generation
    ) {
      return;
    }

    this.gatePresentationToken = token;
    this.notifyReadinessChanged();
  }

  forceRelease(
    ownerId: string | null,
    ownerFence: string = ownerId ?? '',
  ): void {
    if (
      !ownerId
      || this.observedOwnerId !== ownerId
      || this.observedOwnerFence !== ownerFence
    ) {
      return;
    }

    const token = { ownerId, ownerFence, generation: this.generation };
    if (this.matchesCurrentToken(this.forcedRelease, ownerId, ownerFence)) {
      return;
    }

    this.forcedRelease = token;
    this.notifyReadinessChanged();
  }

  subscribe(listener: () => void): () => void {
    this.readinessListeners.add(listener);
    return () => {
      this.readinessListeners.delete(listener);
    };
  }

  private observeOwnerScope(ownerId: string | null, ownerFence: string): void {
    if (this.observedOwnerId === ownerId && this.observedOwnerFence === ownerFence) {
      return;
    }

    this.observedOwnerId = ownerId;
    this.observedOwnerFence = ownerFence;
    this.generation += 1;
    this.localDecisionOwnerId = null;
    this.localDecisionOwnerFence = '';
    this.localDecision = 'undecided';
    this.lazyLoadFailureOwnerId = null;
    this.lazyLoadFailureOwnerFence = '';
    this.gatePresentationToken = null;
    this.forcedRelease = null;
  }

  private matchesLazyLoadFailure(ownerId: string, ownerFence: string): boolean {
    return this.lazyLoadFailureOwnerId === ownerId
      && this.lazyLoadFailureOwnerFence === ownerFence;
  }

  private clearLazyLoadFailure(ownerId: string, ownerFence: string): void {
    if (!this.matchesLazyLoadFailure(ownerId, ownerFence)) {
      return;
    }

    this.lazyLoadFailureOwnerId = null;
    this.lazyLoadFailureOwnerFence = '';
  }

  private isCurrentToken(
    token: Pick<StartupGatePresentationToken, 'ownerId' | 'generation'>
      & Partial<Pick<StartupGatePresentationToken, 'ownerFence'>>,
  ): boolean {
    return this.observedOwnerId === token.ownerId
      && this.localDecisionOwnerId === token.ownerId
      && token.generation === this.generation
      && (
        token.ownerFence === undefined
        || (
          this.observedOwnerFence === token.ownerFence
          && this.localDecisionOwnerFence === token.ownerFence
        )
      );
  }

  private matchesCurrentToken(
    token: StartupGatePresentationToken | null,
    ownerId: string,
    ownerFence: string,
  ): boolean {
    return token?.ownerId === ownerId
      && token.ownerFence === ownerFence
      && token.generation === this.generation;
  }

  private notifyReadinessChanged(): void {
    this.readinessRevision.update(revision => revision + 1);
    for (const listener of [...this.readinessListeners]) {
      listener();
    }
  }
}
