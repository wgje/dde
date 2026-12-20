import { describe, expect, it, vi } from 'vitest';
import type { BackupData } from '../../supabase/functions/_shared/backup-utils';
import {
  convertBackupDataToExportData,
  restoreRetryQueueFromBackup,
} from './import-backup-conversion.helpers';
import {
  RETRY_QUEUE_RESTORE_COVERAGE_REJECTED_CODE,
  validateRetryQueueRestoreCoverage,
} from './retry-queue-restore-coverage.helpers';

const OWNER = 'user-1';

function activeProvider() {
  return {
    schemaVersion: 1 as const,
    status: 'active' as const,
    scopeId: 'memory-scope-1',
    scopeKind: 'environment' as const,
    scopeGeneration: 1,
    registrationEpoch: 1,
    registrationCount: 1,
    activeProviderCount: 1,
    requestedScopeProviderCount: 1,
  };
}

function verifiedCoverage(schemaVersion: 1 | 2 = 2) {
  return {
    schemaVersion,
    ownerUserId: OWNER,
    retryQueueContainsMemoryRows: false,
    ownerComplete: true,
    disk: { indexedDB: 'parsed', localStorage: 'parsed' },
    memory: {
      source: 'memory',
      status: 'partial',
      ownerScoped: false,
      complete: false,
      ownerComplete: true,
      provider: activeProvider(),
      restorable: false,
      mergedIntoRestorableQueue: false,
      itemCount: 1,
      ownerItemCount: 0,
      foreignItemCount: 1,
      unknownOwnerItemCount: 0,
      unsupportedItemCount: 0,
      memoryOnlyItemCount: 0,
      conflictCount: 0,
      unprovableItemCount: 0,
      fullRecoveryEligible: true,
      preservationFailure: null,
    },
    foreign: {
      status: 'present',
      memoryItemCount: 1,
      indexedDBItemCount: 1,
      localStorageItemCount: 1,
      consistent: true,
      excludedFromOwnerProjection: true,
      payloadIncluded: false,
    },
    removalFences: {
      source: 'localStorage',
      storageKeyPrefix: 'nanoflow.retry-queue.removal-fence.',
      scanStatus: 'missing',
      ownerScoped: true,
      complete: true,
      stable: true,
      scannedKeyCount: 0,
      ownerEntryCount: 0,
      pendingOwnerEntryCount: 0,
      settledOwnerEntryCount: 0,
      foreignEntryCount: 0,
      malformedEntryCount: 0,
      readErrorCount: 0,
      legacyGlobalPresent: false,
    },
  };
}

function historicalCoverage() {
  return {
    schemaVersion: 1,
    ownerUserId: OWNER,
    retryQueueContainsMemoryRows: false,
    memory: {
      source: 'memory',
      status: 'parsed',
      ownerScoped: true,
      complete: true,
      restorable: false,
      mergedIntoRestorableQueue: false,
      itemCount: 0,
      ownerItemCount: 0,
      memoryOnlyItemCount: 0,
      conflictCount: 0,
      unprovableItemCount: 0,
      fullRecoveryEligible: true,
      preservationFailure: null,
    },
  };
}

function makeBackup(localState: Record<string, unknown>): BackupData {
  return {
    version: '2.0.0',
    payloadVersion: '2.0.0',
    type: 'full',
    createdAt: '2026-12-18T00:00:00.000Z',
    tableCounts: {
      projects: 1,
      tasks: 0,
      connections: 0,
      userPreferences: 0,
      blackBoxEntries: 0,
      focusSessions: 0,
      transcriptionUsage: 0,
      routineTasks: 0,
      routineCompletions: 0,
    },
    coverage: {
      includesProjectData: true,
      includesCloudUserState: false,
      includesLocalState: true,
    },
    projects: [{ id: 'project-1', userId: OWNER, name: 'Project 1' }],
    tasks: [],
    connections: [],
    userPreferences: [],
    blackBoxEntries: [],
    focusSessions: [],
    transcriptionUsage: [],
    routineTasks: [],
    routineCompletions: [],
    localState: {
      dataSafety: { ownerUserId: OWNER },
      retryQueue: [],
      ...localState,
    },
  } as unknown as BackupData;
}

function expectRejected(
  backup: BackupData,
  reason: string,
  expectedOwnerUserId: string | undefined = OWNER,
): void {
  try {
    validateRetryQueueRestoreCoverage(backup, expectedOwnerUserId);
  } catch (error) {
    expect(error).toMatchObject({
      code: RETRY_QUEUE_RESTORE_COVERAGE_REJECTED_CODE,
      reason,
    });
    return;
  }
  throw new Error(`Expected RetryQueue coverage rejection: ${reason}`);
}

describe('RetryQueue restore coverage validation', () => {
  it('keeps packages without retryQueueCoverage on the explicit legacy path', () => {
    const backup = makeBackup({});

    expect(validateRetryQueueRestoreCoverage(backup, OWNER)).toEqual({
      mode: 'legacy-no-coverage',
    });
  });

  it('keeps the original historical schema1 coverage shape on the legacy path', () => {
    const backup = makeBackup({
      retryQueueCoverage: historicalCoverage(),
      retryQueue: [{ id: 'legacy-owner-row', sourceUserId: OWNER }],
    });

    expect(validateRetryQueueRestoreCoverage(backup, OWNER)).toEqual({
      mode: 'legacy-no-owner-completeness',
      coverageSchemaVersion: 1,
    });
    expect(convertBackupDataToExportData(backup)).not.toBeNull();
  });

  it('rejects historical schema1 coverage contaminated with new-only memory or foreign fields', () => {
    const contaminatedMemory = historicalCoverage();
    (contaminatedMemory.memory as Record<string, unknown>).ownerComplete = false;
    expectRejected(
      makeBackup({ retryQueueCoverage: contaminatedMemory }),
      'coverage-unsupported',
    );

    const contaminatedForeign = {
      ...historicalCoverage(),
      foreign: verifiedCoverage().foreign,
    };
    expectRejected(
      makeBackup({ retryQueueCoverage: contaminatedForeign }),
      'coverage-unsupported',
    );
  });

  it('accepts schema2 and explicit schema1 owner-complete evidence while preserving foreign counts', () => {
    for (const schemaVersion of [1, 2] as const) {
      const coverage = verifiedCoverage(schemaVersion);
      const backup = makeBackup({ retryQueueCoverage: coverage });

      expect(validateRetryQueueRestoreCoverage(backup, OWNER)).toEqual({
        mode: 'verified-owner-complete',
        coverageSchemaVersion: schemaVersion,
        ownerUserId: OWNER,
        ownerComplete: true,
        foreign: {
          status: 'present',
          memoryItemCount: 1,
          indexedDBItemCount: 1,
          localStorageItemCount: 1,
          consistent: true,
          excludedFromOwnerProjection: true,
          payloadIncluded: false,
        },
      });
    }
  });

  it('rejects explicit undefined, accessor coverage and missing schema version instead of treating them as legacy', () => {
    expectRejected(makeBackup({ retryQueueCoverage: undefined }), 'coverage-invalid');

    const accessorBackup = makeBackup({});
    Object.defineProperty(accessorBackup.localState!, 'retryQueueCoverage', {
      enumerable: true,
      get: () => {
        throw new Error('getter must not run');
      },
    });
    expectRejected(accessorBackup, 'coverage-invalid');

    const missingVersion = verifiedCoverage() as Record<string, unknown>;
    delete missingVersion.schemaVersion;
    expectRejected(makeBackup({ retryQueueCoverage: missingVersion }), 'coverage-invalid');
  });

  it('rejects an own accessor ownerComplete without invoking it', () => {
    const coverage = verifiedCoverage();
    let getterReads = 0;
    Object.defineProperty(coverage, 'ownerComplete', {
      enumerable: true,
      get: () => {
        getterReads += 1;
        return true;
      },
    });

    expectRejected(makeBackup({ retryQueueCoverage: coverage }), 'owner-coverage-incomplete');
    expect(getterReads).toBe(0);
  });

  it.each([
    ['schema2 false', { ...verifiedCoverage(2), ownerComplete: false }],
    ['schema1 false', { ...verifiedCoverage(1), ownerComplete: false }],
    ['schema2 missing', (() => {
      const coverage = verifiedCoverage(2) as Record<string, unknown>;
      delete coverage.ownerComplete;
      return coverage;
    })()],
    ['schema2 string', { ...verifiedCoverage(2), ownerComplete: 'true' }],
  ])('rejects a new-format package with ownerComplete %s', (_label, coverage) => {
    expectRejected(makeBackup({ retryQueueCoverage: coverage }), 'owner-coverage-incomplete');
  });

  it('rejects incomplete memory proof and contradictory memory counts', () => {
    const ownerFalse = verifiedCoverage();
    ownerFalse.memory.ownerComplete = false;
    expectRejected(makeBackup({ retryQueueCoverage: ownerFalse }), 'memory-coverage-incomplete');

    const notEligible = verifiedCoverage();
    notEligible.memory.fullRecoveryEligible = false;
    expectRejected(makeBackup({ retryQueueCoverage: notEligible }), 'memory-coverage-incomplete');

    const missingMemoryOnly = verifiedCoverage() as Record<string, unknown>;
    delete (missingMemoryOnly.memory as Record<string, unknown>).memoryOnlyItemCount;
    expectRejected(makeBackup({ retryQueueCoverage: missingMemoryOnly }), 'memory-coverage-incomplete');

    const contradictoryTotal = verifiedCoverage();
    contradictoryTotal.memory.itemCount = 3;
    expectRejected(makeBackup({ retryQueueCoverage: contradictoryTotal }), 'memory-coverage-incomplete');
  });

  it('rejects owner mismatches against the restore owner, dataSafety owner and project owner', () => {
    const coverage = verifiedCoverage();
    expectRejected(makeBackup({ retryQueueCoverage: coverage }), 'owner-mismatch', 'user-2');

    const dataSafetyMismatch = makeBackup({ retryQueueCoverage: coverage });
    dataSafetyMismatch.localState!.dataSafety = { ownerUserId: 'user-2' } as never;
    expectRejected(dataSafetyMismatch, 'owner-mismatch');

    const projectMismatch = makeBackup({ retryQueueCoverage: coverage });
    projectMismatch.projects[0].userId = 'user-2';
    expectRejected(projectMismatch, 'owner-mismatch');
  });

  it('rejects missing, non-active or contradictory provider metadata', () => {
    const missingProvider = verifiedCoverage() as Record<string, unknown>;
    delete (missingProvider.memory as Record<string, unknown>).provider;
    expectRejected(makeBackup({ retryQueueCoverage: missingProvider }), 'provider-invalid');

    const destroyedProvider = verifiedCoverage();
    destroyedProvider.memory.provider = {
      ...activeProvider(),
      status: 'destroyed',
      registrationEpoch: null,
      registrationCount: 1,
      activeProviderCount: 0,
      requestedScopeProviderCount: 0,
    } as never;
    expectRejected(makeBackup({ retryQueueCoverage: destroyedProvider }), 'provider-invalid');

    const impossibleActive = verifiedCoverage();
    impossibleActive.memory.provider = {
      ...activeProvider(),
      scopeGeneration: 0,
      registrationEpoch: 2,
      registrationCount: 1,
    };
    expectRejected(makeBackup({ retryQueueCoverage: impossibleActive }), 'provider-invalid');
  });

  it('rejects missing, unverified or count-contradictory foreign coverage', () => {
    const missingForeign = verifiedCoverage() as Record<string, unknown>;
    delete missingForeign.foreign;
    expectRejected(makeBackup({ retryQueueCoverage: missingForeign }), 'foreign-coverage-invalid');

    const unverifiedForeign = verifiedCoverage();
    unverifiedForeign.foreign = {
      ...unverifiedForeign.foreign,
      status: 'unverified',
      consistent: null,
    } as never;
    expectRejected(makeBackup({ retryQueueCoverage: unverifiedForeign }), 'foreign-coverage-invalid');

    const statusMismatch = verifiedCoverage();
    statusMismatch.foreign = {
      ...statusMismatch.foreign,
      status: 'none',
    };
    expectRejected(makeBackup({ retryQueueCoverage: statusMismatch }), 'foreign-coverage-invalid');

    const memoryCountMismatch = verifiedCoverage();
    memoryCountMismatch.memory.foreignItemCount = 2;
    memoryCountMismatch.memory.itemCount = 2;
    expectRejected(makeBackup({ retryQueueCoverage: memoryCountMismatch }), 'foreign-coverage-invalid');
  });

  it('rejects missing retryQueue arrays and foreign or malformed queue rows', () => {
    const missingQueue = makeBackup({ retryQueueCoverage: verifiedCoverage() });
    delete (missingQueue.localState as Record<string, unknown>).retryQueue;
    expectRejected(missingQueue, 'retry-queue-invalid');

    const foreignQueue = makeBackup({
      retryQueueCoverage: verifiedCoverage(),
      retryQueue: [{ id: 'foreign', sourceUserId: 'user-2' }],
    });
    expectRejected(foreignQueue, 'retry-queue-invalid');

    const malformedQueue = makeBackup({
      retryQueueCoverage: verifiedCoverage(),
      retryQueue: [null],
    });
    expectRejected(malformedQueue, 'retry-queue-invalid');
  });

  it('blocks preview conversion before an incomplete new-format package is shown as restorable', () => {
    const invalidBackup = makeBackup({
      retryQueueCoverage: { ...verifiedCoverage(), ownerComplete: false },
    });

    expect(convertBackupDataToExportData(invalidBackup)).toBeNull();
    expect(convertBackupDataToExportData(makeBackup({
      retryQueueCoverage: verifiedCoverage(),
    }))).not.toBeNull();
  });

  it('rejects full RetryQueue restore before touching the restore target', async () => {
    const restoreFromBackupItems = vi.fn(async () => 1);
    const restoreJournal = vi.fn(() => ({ restored: 0, alreadyPresent: 0 }));
    const invalidBackup = makeBackup({
      retryQueueCoverage: { ...verifiedCoverage(), ownerComplete: false },
      retryQueue: [{
        id: '11111111-1111-4111-8111-111111111111',
        operationId: '22222222-2222-4222-8222-222222222222',
        sourceUserId: OWNER,
      }],
    });

    await expect(restoreRetryQueueFromBackup(invalidBackup, OWNER, {
      restoreFromBackupItems,
      restorePersistedRetryQueueRemovalFenceJournal: restoreJournal,
    })).rejects.toMatchObject({
      code: RETRY_QUEUE_RESTORE_COVERAGE_REJECTED_CODE,
      reason: 'owner-coverage-incomplete',
    });
    expect(restoreFromBackupItems).not.toHaveBeenCalled();
    expect(restoreJournal).not.toHaveBeenCalled();
  });
});
