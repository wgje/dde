import { isStructuralTaskPayload, type QueuedAction } from '../../../../services/action-queue.types';
import type { OfflineCommandStore } from '../../../../services/sync/offline-command-store';
import type {
  OfflineSyncCapabilityDecision,
  OfflineSyncTransportMode,
} from '../../../../services/sync/offline-sync-capability-gate';
import { resolveOfflineSyncRollout, type OfflineSyncRolloutDecision } from '../../../../services/sync/offline-sync-rollout';
import { OfflineSyncCommandCoordinator } from '../../../../services/sync/offline-sync-command-coordinator';
import {
  configureOfflineSyncCaptureHooks,
  getOfflineSyncCaptureHooks,
  type OfflineSyncCaptureHooks,
} from './offline-sync-capture-registry';
import {
  configureOfflineSyncActionCaptureHooks,
  getOfflineSyncActionCaptureHooks,
  type FocusOfflineReplayState,
  type OfflineSyncActionCaptureHooks,
} from '../../../../services/sync/offline-sync-action-capture-registry';
import {
  queuedActionToOfflineCommand,
  retryQueueItemToOfflineCommand,
  type LegacyOfflineCommandAdapterContext,
  type LegacyOfflineCommandAdapterResult,
} from './legacy-offline-command-adapter';
import type { RetryQueueItem } from './retry-queue.types';

export interface OfflineSyncCaptureRuntimeOptions {
  readonly store: OfflineCommandStore;
  readonly enabled: boolean;
  readonly capability: OfflineSyncCapabilityDecision;
  readonly ownerUserId: string;
  readonly installationId: string;
  readonly deviceId: string;
  readonly focusReplayState?: (ownerUserId: string, action: QueuedAction) => Promise<FocusOfflineReplayState>;
  readonly onFocusCommandCaptured?: () => void;
}

export interface OfflineSyncCaptureRuntime {
  readonly rollout: OfflineSyncRolloutDecision;
  readonly mode: OfflineSyncTransportMode;
  install(): void;
  dispose(): void;
}

/** Rejects before any adaptation. Identity, not a boolean: superseded hooks must not capture. */
function assertCaptureAllowed(isCurrent: () => boolean, rollout: OfflineSyncRolloutDecision): void {
  if (!isCurrent()) throw new Error('Offline command capture runtime is not the installed owner');
  if (rollout.mode === 'legacy') throw new Error('Offline command capture is disabled for this rollout');
}

/**
 * An absent source owner is legacy-compatible; a present one must be a string that equals the
 * captured owner. Never coerce or erase malformed values into the runtime owner.
 */
function assertExplicitSourceOwner(sourceUserId: unknown, runtimeOwnerUserId: string): void {
  if (sourceUserId === undefined) return;
  if (typeof sourceUserId !== 'string' || sourceUserId !== runtimeOwnerUserId) {
    throw new Error('Offline command capture source owner does not match the installed runtime');
  }
}

function readPayloadSourceOwner(payload: unknown): unknown {
  return typeof payload === 'object' && payload !== null && 'sourceUserId' in payload
    ? (payload as { sourceUserId?: unknown }).sourceUserId
    : undefined;
}

interface CaptureHooksInput {
  readonly enabled: boolean;
  readonly isCurrent: () => boolean;
  readonly rollout: OfflineSyncRolloutDecision;
  readonly baseContext: LegacyOfflineCommandAdapterContext;
  readonly commit: (adapted: LegacyOfflineCommandAdapterResult) => Promise<void>;
  readonly focusReplayState?: OfflineSyncCaptureRuntimeOptions['focusReplayState'];
}

function createCaptureHooks(input: CaptureHooksInput): {
  retryHooks: OfflineSyncCaptureHooks;
  actionHooks: OfflineSyncActionCaptureHooks;
} {
  const { enabled, isCurrent, rollout, baseContext, commit, focusReplayState } = input;
  return {
    retryHooks: {
      enabled,
      captureRetryQueueItem: async (item: RetryQueueItem) => {
        assertCaptureAllowed(isCurrent, rollout);
        assertExplicitSourceOwner(item.sourceUserId, baseContext.ownerUserId);
        await commit(retryQueueItemToOfflineCommand(item, baseContext));
      },
    },
    actionHooks: {
      enabled,
      ...(focusReplayState && {
        focusReplayState: async (ownerUserId, action) => {
          assertCaptureAllowed(isCurrent, rollout);
          assertExplicitSourceOwner(ownerUserId, baseContext.ownerUserId);
          return await focusReplayState(ownerUserId, action);
        },
      }),
      captureQueuedAction: async (ownerUserId: string, action: QueuedAction) => {
        assertCaptureAllowed(isCurrent, rollout);
        assertExplicitSourceOwner(ownerUserId, baseContext.ownerUserId);
        // The immutable runtime owner wins; a payload alias may not rebind the command owner.
        assertExplicitSourceOwner(readPayloadSourceOwner(action.payload), baseContext.ownerUserId);
        if (action.entityType === 'task' && isStructuralTaskPayload(action.payload)) return;
        await commit(queuedActionToOfflineCommand(action, baseContext));
      },
    },
  };
}

export function createOfflineSyncCaptureRuntime(
  options: OfflineSyncCaptureRuntimeOptions,
): OfflineSyncCaptureRuntime {
  const rollout = resolveOfflineSyncRollout({ enabled: options.enabled, capability: options.capability });
  const coordinator = new OfflineSyncCommandCoordinator({ store: options.store });
  const baseContext: LegacyOfflineCommandAdapterContext = {
    ownerUserId: options.ownerUserId,
    installationId: options.installationId,
    deviceId: options.deviceId,
  };
  const installed = { value: false };
  // Identity, not a boolean: a retained or superseded hook must reject before any store effect.
  const isCurrent = (): boolean => installed.value
    && getOfflineSyncCaptureHooks() === retryHooks
    && getOfflineSyncActionCaptureHooks() === actionHooks;
  /** Commits under the immutable runtime owner; callers must pass the guards first. */
  const commit = async (adapted: LegacyOfflineCommandAdapterResult): Promise<void> => {
    const result = await coordinator.commitEnvelope(adapted.command, adapted.command.normalizedResultPatch);
    if (adapted.command.entityType === 'focus_session' && result.persistence === 'written'
      && result.command.status === 'pending' && isCurrent()) {
      options.onFocusCommandCaptured?.();
    }
  };
  const { retryHooks, actionHooks } = createCaptureHooks({
    enabled: rollout.mode !== 'legacy',
    isCurrent,
    rollout,
    baseContext,
    commit,
    focusReplayState: options.focusReplayState,
  });
  const retireHooks = (): void => {
    if (getOfflineSyncCaptureHooks() === retryHooks) configureOfflineSyncCaptureHooks(null);
    if (getOfflineSyncActionCaptureHooks() === actionHooks) configureOfflineSyncActionCaptureHooks(null);
  };

  return {
    rollout,
    mode: rollout.mode,
    install(): void {
      if (installed.value) return;
      configureOfflineSyncCaptureHooks(retryHooks);
      configureOfflineSyncActionCaptureHooks(actionHooks);
      installed.value = true;
    },
    dispose(): void {
      if (!installed.value) return;
      retireHooks();
      installed.value = false;
    },
  };
}