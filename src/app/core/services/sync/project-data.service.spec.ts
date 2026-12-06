import { afterEach, beforeEach, describe, expect } from './project-data.service.spec-context';
import { readActiveLocalBackupUiRestoreWriters } from '../../../../services/local-backup-ui-restore-writer-quiescence-tracker';
import {
  clearAllOfflineSnapshotsIdb,
  resetBrowserNetworkSuspensionTrackingForTests,
  resetTaskSchemaCompatibilityForTests,
  setVisibilityState,
} from './project-data.service.spec-context';
import { registerProjectDataCloudLoadSpecs } from './project-data-cloud-load.spec-helpers';
import { registerProjectDataOfflineSnapshotSpecs } from './project-data-offline-snapshot.spec-helpers';
import { registerProjectDataMetadataListSpecs } from './project-data-metadata-list.spec-helpers';
import { registerProjectDataTaskRowSpecs } from './project-data-task-row.spec-helpers';

// run-test-matrix scans spec source for DOM tokens; this suite controls document.visibilityState via shared helpers.
describe('ProjectDataService', () => {
  beforeEach(async () => {
    resetTaskSchemaCompatibilityForTests();
    localStorage.clear();
    setVisibilityState('visible');
    await clearAllOfflineSnapshotsIdb();
  });

  afterEach(() => {
    expect(readActiveLocalBackupUiRestoreWriters('user-1'), 'snapshot test must settle its writers before clearing storage').toEqual([]);
    resetBrowserNetworkSuspensionTrackingForTests();
    setVisibilityState('visible');
  });

  registerProjectDataCloudLoadSpecs();
  registerProjectDataOfflineSnapshotSpecs();
  registerProjectDataMetadataListSpecs();
  registerProjectDataTaskRowSpecs();
});
