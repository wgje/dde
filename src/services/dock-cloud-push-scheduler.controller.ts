import type { DockSnapshot } from '../models/parking-dock';
import { TimerHandle } from '../utils/timer-handle';
import type { CategoryLogger } from './logger.service';

export interface DockCloudPushSchedulerCallbacks {
  scheduleLocalPersist: (snapshot: DockSnapshot, userId: string) => void;
  persistLocalSnapshotImmediately: (snapshot: DockSnapshot, userId: string) => Promise<boolean>;
  getPanelExpansion?: () => boolean;
  getNonCriticalHoldDelay: () => number;
  getCurrentSnapshotUserId: () => string | null;
}

interface DockCloudPushSchedulerControllerOptions {
  isDestroyed: () => boolean;
  isCurrentUser: (userId: string) => boolean;
  enqueueFocusSessionSync: (
    userId: string,
    snapshot: DockSnapshot,
  ) => Promise<boolean>;
  logger: Pick<CategoryLogger, 'debug' | 'error'>;
}

interface DockCloudPushScheduleResult {
  nextFocusMode: boolean;
  shouldFastTrackWidgetSync: boolean;
}

const CLOUD_PUSH_RETRY_BASE_MS = 1_000;
const CLOUD_PUSH_RETRY_LIMIT = 5;

interface DockCloudPushAttempt {
  persistedSnapshot?: DockSnapshot;
  persisted: boolean;
  retries: number;
  running?: boolean;
}

export class DockCloudPushSchedulerController {
  private readonly cloudPushTimer = new TimerHandle();
  private readonly lastScheduledFocusMode = new Map<string, boolean>();
  private pushGeneration = 0;
  private awaitingEnqueue = false;
  private terminalPush: { userId: string; sessionId: string; resume: () => void } | undefined;

  get hasUncommittedPush(): boolean { return this.awaitingEnqueue; }

  constructor(private readonly options: DockCloudPushSchedulerControllerOptions) {}

  seedFocusModeBaseline(userId: string | null, snapshot: DockSnapshot | null): void {
    if (!userId || !snapshot) {
      return;
    }

    this.lastScheduledFocusMode.set(userId, snapshot.focusMode === true);
  }

  scheduleCloudPush(
    userId: string,
    frozenSnapshot: DockSnapshot,
    callbacks: DockCloudPushSchedulerCallbacks,
    debounceMs: number,
  ): DockCloudPushScheduleResult {
    const nextFocusMode = frozenSnapshot.focusMode === true;
    const shouldFastTrackWidgetSync =
      this.consumeFocusModeTransition(userId, nextFocusMode);
    const delayMs = shouldFastTrackWidgetSync ? 0 : debounceMs;
    const generation = ++this.pushGeneration;
    this.awaitingEnqueue = true;
    this.terminalPush = undefined;

    this.scheduleCloudPushRunner(userId, frozenSnapshot, callbacks, delayMs, generation);

    return { nextFocusMode, shouldFastTrackWidgetSync };
  }

  resumeAfterJournalSettlement(userId: string, sessionId: string): void {
    const push = this.terminalPush;
    if (push?.userId === userId && push.sessionId === sessionId) push.resume();
  }

  cancelPendingPush(): void {
    this.pushGeneration += 1;
    this.awaitingEnqueue = false;
    this.terminalPush = undefined;
    this.cloudPushTimer.cancel();
  }

  cancel(): void {
    this.cancelPendingPush();
    this.lastScheduledFocusMode.clear();
  }

  private consumeFocusModeTransition(userId: string, nextFocusMode: boolean): boolean {
    const prevFocusMode = this.lastScheduledFocusMode.get(userId);
    this.lastScheduledFocusMode.set(userId, nextFocusMode);
    return prevFocusMode !== undefined && prevFocusMode !== nextFocusMode;
  }

  private scheduleCloudPushRunner(
    userId: string,
    frozenSnapshot: DockSnapshot,
    callbacks: DockCloudPushSchedulerCallbacks,
    delayMs: number,
    generation: number,
  ): void {
    const attempt: DockCloudPushAttempt = { persisted: false, retries: 0 };
    const runPush = (): void => this.runScheduledCloudPush(
      userId,
      frozenSnapshot,
      callbacks,
      runPush,
      generation,
      attempt,
    );
    const sessionId = frozenSnapshot.session.focusSessionId;
    if (!frozenSnapshot.focusMode && sessionId && Number.isFinite(frozenSnapshot.session.focusSessionEndedAt)) {
      this.terminalPush = { userId, sessionId, resume: () => {
        if (generation !== this.pushGeneration || !this.options.isCurrentUser(userId)) return;
        if (attempt.retries < CLOUD_PUSH_RETRY_LIMIT) return;
        attempt.retries = 0;
        if (!this.cloudPushTimer.active && !attempt.running) this.cloudPushTimer.schedule(runPush, 0);
      } };
    }
    this.cloudPushTimer.schedule(runPush, delayMs);
  }

  private runScheduledCloudPush(
    userId: string,
    frozenSnapshot: DockSnapshot,
    callbacks: DockCloudPushSchedulerCallbacks,
    rerun: () => void,
    generation: number,
    attempt: DockCloudPushAttempt,
  ): void {
    if (generation !== this.pushGeneration || this.options.isDestroyed()) {
      return;
    }

    if (!this.options.isCurrentUser(userId)) {
      this.awaitingEnqueue = false;
      this.options.logger.debug('scheduleCloudPush: stale owner — skipping', {
        userId,
        currentUserId: callbacks.getCurrentSnapshotUserId(),
      });
      return;
    }

    let holdDelay: number;
    try {
      holdDelay = callbacks.getNonCriticalHoldDelay();
    } catch (error: unknown) {
      this.options.logger.error('scheduleCloudPush: non-critical hold delay check failed', {
        userId,
        error,
      });
      return;
    }

    if (holdDelay > 0) {
      this.cloudPushTimer.schedule(rerun, holdDelay);
      return;
    }

    const scheduleRetry = (): void => {
      if (generation !== this.pushGeneration || this.options.isDestroyed()) return;
      if (!this.options.isCurrentUser(userId)) {
        this.awaitingEnqueue = false;
        return;
      }
      if (attempt.retries >= CLOUD_PUSH_RETRY_LIMIT) {
        this.options.logger.error('scheduleCloudPush: focus push retained after retry limit', {
          stage: attempt.persisted ? 'enqueue' : 'local-persist',
        });
        return;
      }
      const retryDelay = CLOUD_PUSH_RETRY_BASE_MS * (2 ** attempt.retries);
      attempt.retries++;
      this.cloudPushTimer.schedule(rerun, retryDelay);
    };

    attempt.running = true;
    void this.persistThenEnqueue(userId, frozenSnapshot, callbacks, generation, attempt)
      .then(enqueued => {
        attempt.running = false;
        if (!enqueued) scheduleRetry();
      })
      .catch(error => {
        attempt.running = false;
        this.options.logger.error('scheduleCloudPush: focus session enqueue failed', {
          userId,
          error,
        });
        scheduleRetry();
      });
  }

  private async persistThenEnqueue(
    userId: string,
    frozenSnapshot: DockSnapshot,
    callbacks: DockCloudPushSchedulerCallbacks,
    generation: number,
    attempt: DockCloudPushAttempt,
  ): Promise<boolean> {
    if (!attempt.persisted) {
      // Panel-only changes never schedule another push. Carry the latest view flag
      // into local persistence, then freeze that exact value for every enqueue retry.
      const expanded = callbacks.getPanelExpansion?.() ?? frozenSnapshot.isDockExpanded;
      const snapshot = expanded === frozenSnapshot.isDockExpanded ? frozenSnapshot : { ...frozenSnapshot, isDockExpanded: expanded };
      attempt.persisted = await callbacks.persistLocalSnapshotImmediately(snapshot, userId);
      if (attempt.persisted) attempt.persistedSnapshot = snapshot;
    }
    if (!attempt.persisted || generation !== this.pushGeneration || this.options.isDestroyed()) {
      return false;
    }

    if (!this.options.isCurrentUser(userId)) {
      this.options.logger.debug('scheduleCloudPush: owner changed after local persist — skipping enqueue', {
        userId,
        currentUserId: callbacks.getCurrentSnapshotUserId(),
      });
      return false;
    }

    const enqueued = await this.options.enqueueFocusSessionSync(userId, attempt.persistedSnapshot ?? frozenSnapshot);
    if (enqueued && generation === this.pushGeneration) {
      this.awaitingEnqueue = false;
      this.terminalPush = undefined;
    }
    return enqueued;
  }
}
