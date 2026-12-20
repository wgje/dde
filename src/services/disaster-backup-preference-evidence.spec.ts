import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FOCUS_PREFERENCES, type FocusPreferences } from '../models';
import {
  readDisasterBackupLocalPreferenceEvidence,
  readDisasterBackupPreferenceRawEvidence,
  resolveDisasterBackupPreferenceEvidence,
} from './disaster-backup-preference-evidence';
import {
  FOCUS_PREFERENCES_STORAGE_KEY,
  getUserPreferenceStorageKey,
  LOCAL_COLOR_MODE_STORAGE_KEY,
} from './preference-storage-keys';
import { focusPreferences } from '../state/focus-preferences.state';

describe('DisasterBackup preference evidence', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    focusPreferences.set({ ...DEFAULT_FOCUS_PREFERENCES });
  });

  it('prefers durable local evidence over remote values when live in-memory state was persisted', () => {
    const localFocus: FocusPreferences = {
      ...DEFAULT_FOCUS_PREFERENCES,
      routineResetHourLocal: 6,
      updatedAt: '2026-12-16T00:00:00.000Z',
    };
    localStorage.setItem('nanoflow.theme', 'forest');
    localStorage.setItem(LOCAL_COLOR_MODE_STORAGE_KEY, JSON.stringify('dark'));
    localStorage.setItem(getUserPreferenceStorageKey('user-1', 'autoResolveConflicts'), 'false');
    localStorage.setItem(FOCUS_PREFERENCES_STORAGE_KEY, JSON.stringify(localFocus));

    const resolved = resolveDisasterBackupPreferenceEvidence(
      readDisasterBackupLocalPreferenceEvidence('user-1'),
      {
        theme: 'ocean',
        colorMode: 'light',
        autoResolveConflicts: true,
        focusPreferences: { ...DEFAULT_FOCUS_PREFERENCES, routineResetHourLocal: 22 },
      },
    );

    expect(resolved.values).toEqual({
      theme: 'forest',
      colorMode: 'dark',
      autoResolveConflicts: false,
      focusPreferences: localFocus,
    });
    expect(resolved.coverage).toEqual({
      status: 'complete',
      local: {
        theme: 'present',
        colorMode: 'present',
        autoResolveConflicts: 'present',
        focusPreferences: 'present',
      },
      remoteFallbackFields: [],
      invalidFields: [],
      unreadableFields: [],
    });
  });

  it('uses remote row evidence only when a readable local key is genuinely missing', () => {
    const resolved = resolveDisasterBackupPreferenceEvidence(
      readDisasterBackupLocalPreferenceEvidence('user-1'),
      {
        theme: 'ocean',
        colorMode: 'light',
        autoResolveConflicts: false,
        focusPreferences: { ...DEFAULT_FOCUS_PREFERENCES, routineResetHourLocal: 7 },
      },
    );

    expect(resolved.values).toEqual({
      theme: 'ocean',
      colorMode: 'light',
      autoResolveConflicts: false,
      focusPreferences: { ...DEFAULT_FOCUS_PREFERENCES, routineResetHourLocal: 7 },
    });
    expect(resolved.coverage).toMatchObject({
      status: 'complete',
      local: {
        theme: 'missing',
        colorMode: 'missing',
        autoResolveConflicts: 'missing',
        focusPreferences: 'missing',
      },
      remoteFallbackFields: ['theme', 'colorMode', 'autoResolveConflicts', 'focusPreferences'],
      invalidFields: [],
      unreadableFields: [],
    });
  });

  it('keeps unpersisted live Theme DOM and Focus state ahead of conflicting remote values', () => {
    const liveFocus: FocusPreferences = {
      ...DEFAULT_FOCUS_PREFERENCES,
      routineResetHourLocal: 5,
      updatedAt: '2026-12-16T01:00:00.000Z',
    };
    document.documentElement.setAttribute('data-theme', 'forest');
    focusPreferences.set(liveFocus);
    const originalGetItem = localStorage.getItem.bind(localStorage);
    vi.spyOn(localStorage, 'getItem').mockImplementation((key: string) => {
      if (key === 'nanoflow.theme' || key === FOCUS_PREFERENCES_STORAGE_KEY) {
        throw new DOMException('blocked', 'SecurityError');
      }
      return originalGetItem(key);
    });

    const resolved = resolveDisasterBackupPreferenceEvidence(
      readDisasterBackupLocalPreferenceEvidence('user-1'),
      {
        theme: 'ocean',
        focusPreferences: { ...DEFAULT_FOCUS_PREFERENCES, routineResetHourLocal: 22 },
      },
    );

    expect(resolved.values.theme).toBe('forest');
    expect(resolved.values.focusPreferences).toEqual(liveFocus);
    expect(resolved.coverage.local.theme).toBe('present');
    expect(resolved.coverage.local.focusPreferences).toBe('present');
    expect(resolved.coverage.status).toBe('complete');
  });

  it('marks unreadable local preference storage partial instead of pretending local values are absent', () => {
    const originalGetItem = localStorage.getItem.bind(localStorage);
    vi.spyOn(localStorage, 'getItem').mockImplementation((key: string) => {
      if (key === 'nanoflow.theme'
        || key === LOCAL_COLOR_MODE_STORAGE_KEY
        || key === FOCUS_PREFERENCES_STORAGE_KEY
        || key.includes('.autoResolveConflicts')) {
        throw new DOMException('blocked', 'SecurityError');
      }
      return originalGetItem(key);
    });

    const local = readDisasterBackupLocalPreferenceEvidence('user-1');
    const resolved = resolveDisasterBackupPreferenceEvidence(local, {
      theme: 'ocean',
      colorMode: 'light',
      autoResolveConflicts: false,
      focusPreferences: DEFAULT_FOCUS_PREFERENCES,
    });

    expect(local.theme.status).toBe('unreadable');
    expect(local.colorMode.status).toBe('unreadable');
    expect(local.autoResolveConflicts.status).toBe('unreadable');
    expect(local.focusPreferences.status).toBe('unreadable');
    expect(resolved.coverage).toEqual({
      status: 'partial',
      local: {
        theme: 'unreadable',
        colorMode: 'unreadable',
        autoResolveConflicts: 'unreadable',
        focusPreferences: 'unreadable',
      },
      remoteFallbackFields: ['theme', 'colorMode', 'autoResolveConflicts', 'focusPreferences'],
      invalidFields: [],
      unreadableFields: ['theme', 'colorMode', 'autoResolveConflicts', 'focusPreferences'],
    });
  });

  it('preserves exact owner-scoped preference bytes while marking unreadable keys as unreadable', () => {
    localStorage.setItem(LOCAL_COLOR_MODE_STORAGE_KEY, '  "dark"  ');
    const originalGetItem = localStorage.getItem.bind(localStorage);
    vi.spyOn(localStorage, 'getItem').mockImplementation((key: string) => {
      if (key === 'nanoflow.theme' || key === FOCUS_PREFERENCES_STORAGE_KEY) {
        throw new DOMException('blocked', 'SecurityError');
      }
      return originalGetItem(key);
    });

    const raw = readDisasterBackupPreferenceRawEvidence('user-1');

    expect(raw).toMatchObject({
      schemaVersion: 1,
      source: 'browser-local-preferences',
      ownerUserId: 'user-1',
      fields: {
        theme: { storage: { storageKey: 'nanoflow.theme', readStatus: 'unreadable', raw: null } },
        colorMode: { storage: { storageKey: LOCAL_COLOR_MODE_STORAGE_KEY, readStatus: 'present', raw: '  "dark"  ' } },
        focusPreferences: { storage: { storageKey: FOCUS_PREFERENCES_STORAGE_KEY, readStatus: 'unreadable', raw: null } },
      },
    });
  });
});
