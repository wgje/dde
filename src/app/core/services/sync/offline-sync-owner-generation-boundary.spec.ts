import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { OfflineSyncOwnerCaptureCoordinator } from './offline-sync-owner-capture-coordinator';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const protocol = {
  minProtocolVersion: 1,
  deploymentEpoch: 1,
  capabilities: ['command-envelope-v1', 'field-lww-v1'],
};

function identityStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

describe('owner capture generation boundaries', () => {
  let coordinator: OfflineSyncOwnerCaptureCoordinator | undefined;
  afterEach(() => { coordinator?.dispose(); });

  it.each(['different-owner', 'same-owner-recommitted'])(
    'does not let retired capture failure mark the healthy current generation for retry: %s',
    async mode => {
      const entered = deferred<void>();
      const finishRetiredCapture = deferred<void>();
      let captures = 0;
      coordinator = new OfflineSyncOwnerCaptureCoordinator({
        identityStorage: identityStorage(),
        storeOptions: { indexedDb: new IDBFactory(), dbName: `owner-generation-capture-${mode}` },
        featureEnabled: true,
        requiredCapabilities: ['command-envelope-v1', 'field-lww-v1'],
        protocolProbe: async () => protocol,
        capturePendingLegacyCommands: async () => {
          if (++captures !== 1) return;
          entered.resolve();
          await finishRetiredCapture.promise;
        },
      });
      const retired = coordinator.onOwnerCommitted('owner-a');
      await entered.promise;
      const currentOwner = mode === 'different-owner' ? 'owner-b' : 'owner-a';
      if (mode === 'same-owner-recommitted') coordinator.onOwnerInvalidated();
      await coordinator.onOwnerCommitted(currentOwner);
      expect(coordinator.requiresConnectivityRetry(currentOwner)).toBe(false);
      finishRetiredCapture.reject(new Error('retired capture failed'));
      await retired;
      expect(coordinator.currentOwnerUserId()).toBe(currentOwner);
      expect(coordinator.requiresConnectivityRetry(currentOwner)).toBe(false);
    },
  );

  it.each(['success', 'failure'])(
    'does not let a retired final projection pull overwrite current retry state: %s',
    async retiredOutcome => {
      const entered = deferred<void>();
      const finishRetiredPull = deferred<void>();
      let retiredPulls = 0;
      coordinator = new OfflineSyncOwnerCaptureCoordinator({
        identityStorage: identityStorage(),
        storeOptions: { indexedDb: new IDBFactory(), dbName: `owner-generation-final-pull-${retiredOutcome}` },
        featureEnabled: true,
        requiredCapabilities: ['command-envelope-v1', 'field-lww-v1'],
        protocolProbe: async () => protocol,
        pullProjections: async owner => {
          if (owner === 'owner-b') {
            if (retiredOutcome === 'success') throw new Error('current owner needs retry');
            return;
          }
          if (++retiredPulls !== 2) return;
          entered.resolve();
          await finishRetiredPull.promise;
        },
      });
      const retired = coordinator.onOwnerCommitted('owner-a');
      await entered.promise;
      await coordinator.onOwnerCommitted('owner-b');
      const expectedRetry = retiredOutcome === 'success';
      expect(coordinator.requiresConnectivityRetry('owner-b')).toBe(expectedRetry);
      if (retiredOutcome === 'success') finishRetiredPull.resolve();
      else finishRetiredPull.reject(new Error('retired final pull failed'));
      await retired;
      expect(coordinator.currentOwnerUserId()).toBe('owner-b');
      expect(coordinator.requiresConnectivityRetry('owner-b')).toBe(expectedRetry);
    },
  );
});