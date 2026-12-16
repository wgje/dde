import { CACHE_CONFIG } from '../config/sync.config';
import { AUTH_CONFIG } from '../config/auth.config';
import {
  DEFAULT_FOCUS_PREFERENCES,
  type ColorMode,
  type FocusPreferences,
  type ThemeType,
} from '../models';
import type {
  BackupPreferenceEvidenceCoverage,
  BackupPreferenceEvidenceField,
  BackupPreferenceEvidenceReadStatus,
} from '../../supabase/functions/_shared/backup-utils';
import {
  FOCUS_PREFERENCES_STORAGE_KEY,
  getUserPreferenceStorageKey,
  LOCAL_COLOR_MODE_STORAGE_KEY,
} from './preference-storage-keys';
import { focusPreferences } from '../state/focus-preferences.state';

const THEMES = new Set<ThemeType>(['default', 'ocean', 'forest', 'sunset', 'lavender']);
const COLOR_MODES = new Set<ColorMode>(['light', 'dark', 'system']);

export interface DisasterBackupPreferenceFieldEvidence<T> {
  status: BackupPreferenceEvidenceReadStatus;
  value: T | null;
}

export interface DisasterBackupLocalPreferenceEvidence {
  theme: DisasterBackupPreferenceFieldEvidence<ThemeType>;
  colorMode: DisasterBackupPreferenceFieldEvidence<ColorMode>;
  autoResolveConflicts: DisasterBackupPreferenceFieldEvidence<boolean>;
  focusPreferences: DisasterBackupPreferenceFieldEvidence<FocusPreferences>;
}

export interface DisasterBackupRemotePreferenceEvidence {
  theme?: unknown;
  colorMode?: unknown;
  autoResolveConflicts?: unknown;
  focusPreferences?: unknown;
}

export interface DisasterBackupPreferenceEvidence {
  theme: ThemeType;
  colorMode: ColorMode;
  autoResolveConflicts: boolean;
  focusPreferences: FocusPreferences;
}

export interface ResolvedDisasterBackupPreferenceEvidence {
  values: DisasterBackupPreferenceEvidence;
  coverage: BackupPreferenceEvidenceCoverage;
}
export interface DisasterBackupPreferenceStorageEvidence {
  storageKey: string;
  readStatus: 'present' | 'missing' | 'unreadable';
  raw: string | null;
}

/** Owner-scoped inspect-only raw bytes; never used to replace strict preference values. */
export interface DisasterBackupPreferenceRawEvidence {
  schemaVersion: 1;
  source: 'browser-local-preferences';
  ownerUserId: string | null;
  capturedAt: string;
  fields: {
    theme: {
      storage: DisasterBackupPreferenceStorageEvidence;
      liveDomValue: ThemeType | null;
    };
    colorMode: {
      storage: DisasterBackupPreferenceStorageEvidence;
    };
    autoResolveConflicts: {
      storage: DisasterBackupPreferenceStorageEvidence;
      fallbackStorage: DisasterBackupPreferenceStorageEvidence | null;
    };
    focusPreferences: {
      storage: DisasterBackupPreferenceStorageEvidence;
      liveMemory: FocusPreferences | null;
    };
  };
}

export const BACKUP_PREFERENCE_EVIDENCE_INCOMPLETE_CODE = 'BACKUP_PREFERENCE_EVIDENCE_INCOMPLETE' as const;
export type BackupPreferenceEvidenceIncompleteError = Error & {
  readonly code: typeof BACKUP_PREFERENCE_EVIDENCE_INCOMPLETE_CODE;
  readonly reason: 'preference-evidence-incomplete';
};

export function createBackupPreferenceEvidenceIncompleteError(): BackupPreferenceEvidenceIncompleteError {
  const error = new Error('Backup preference evidence is incomplete') as Error & {
    code: typeof BACKUP_PREFERENCE_EVIDENCE_INCOMPLETE_CODE;
    reason: 'preference-evidence-incomplete';
  };
  error.name = 'BackupPreferenceEvidenceIncompleteError';
  error.code = BACKUP_PREFERENCE_EVIDENCE_INCOMPLETE_CODE;
  error.reason = 'preference-evidence-incomplete';
  return error;
}

export function isBackupPreferenceEvidenceIncompleteError(
  value: unknown,
): value is BackupPreferenceEvidenceIncompleteError {
  return value instanceof Error
    && (value as { code?: unknown }).code === BACKUP_PREFERENCE_EVIDENCE_INCOMPLETE_CODE
    && (value as { reason?: unknown }).reason === 'preference-evidence-incomplete';
}

/** Export-only durable evidence; reads no live service and performs no write/initialization. */
export function readDisasterBackupLocalPreferenceEvidence(
  userId: string | null,
): DisasterBackupLocalPreferenceEvidence {
  return {
    theme: readThemeEvidence(),
    colorMode: readColorModeEvidence(),
    autoResolveConflicts: readAutoResolveEvidence(userId),
    focusPreferences: readFocusPreferencesEvidence(),
  };
}

export function readDisasterBackupPreferenceRawEvidence(
  userId: string | null,
): DisasterBackupPreferenceRawEvidence {
  const fallbackStorage = userId === AUTH_CONFIG.LOCAL_MODE_USER_ID
    ? readRawStorageItem(getUserPreferenceStorageKey(null, 'autoResolveConflicts'))
    : null;
  return {
    schemaVersion: 1,
    source: 'browser-local-preferences',
    ownerUserId: userId,
    capturedAt: new Date().toISOString(),
    fields: {
      theme: {
        storage: readRawStorageItem(CACHE_CONFIG.THEME_CACHE_KEY),
        liveDomValue: readLiveThemeFromDom(),
      },
      colorMode: {
        storage: readRawStorageItem(LOCAL_COLOR_MODE_STORAGE_KEY),
      },
      autoResolveConflicts: {
        storage: readRawStorageItem(getUserPreferenceStorageKey(userId, 'autoResolveConflicts')),
        fallbackStorage,
      },
      focusPreferences: {
        storage: readRawStorageItem(FOCUS_PREFERENCES_STORAGE_KEY),
        liveMemory: readLiveFocusPreferences(),
      },
    },
  };
}

function readRawStorageItem(key: string): DisasterBackupPreferenceStorageEvidence {
  try {
    if (typeof localStorage === 'undefined') {
      return { storageKey: key, readStatus: 'unreadable', raw: null };
    }
    const raw = localStorage.getItem(key);
    return raw === null
      ? { storageKey: key, readStatus: 'missing', raw: null }
      : { storageKey: key, readStatus: 'present', raw };
  } catch {
    return { storageKey: key, readStatus: 'unreadable', raw: null };
  }
}

export function resolveDisasterBackupPreferenceEvidence(
  local: DisasterBackupLocalPreferenceEvidence,
  remote: DisasterBackupRemotePreferenceEvidence = {},
): ResolvedDisasterBackupPreferenceEvidence {
  const remoteFallbackFields: BackupPreferenceEvidenceField[] = [];
  const resolve = <T>(
    field: BackupPreferenceEvidenceField,
    evidence: DisasterBackupPreferenceFieldEvidence<T>,
    remoteValue: T | null,
    fallback: T,
  ): T => {
    if (evidence.status === 'present' && evidence.value !== null) return evidence.value;
    if (evidence.status === 'missing' && remoteValue !== null) {
      remoteFallbackFields.push(field);
      return remoteValue;
    }
    if (evidence.status === 'missing' && remoteValue === null) return fallback;
    if (remoteValue !== null) remoteFallbackFields.push(field);
    return remoteValue ?? fallback;
  };
  const invalidFields = (Object.keys(local) as BackupPreferenceEvidenceField[])
    .filter(field => local[field].status === 'invalid');
  const unreadableFields = (Object.keys(local) as BackupPreferenceEvidenceField[])
    .filter(field => local[field].status === 'unreadable');

  return {
    values: {
      theme: resolve('theme', local.theme, normalizeTheme(remote.theme), 'default'),
      colorMode: resolve('colorMode', local.colorMode, normalizeColorMode(remote.colorMode), 'system'),
      autoResolveConflicts: resolve(
        'autoResolveConflicts',
        local.autoResolveConflicts,
        typeof remote.autoResolveConflicts === 'boolean' ? remote.autoResolveConflicts : null,
        true,
      ),
      focusPreferences: resolve(
        'focusPreferences',
        local.focusPreferences,
        normalizeFocusPreferences(remote.focusPreferences),
        { ...DEFAULT_FOCUS_PREFERENCES },
      ),
    },
    coverage: {
      status: invalidFields.length > 0 || unreadableFields.length > 0 ? 'partial' : 'complete',
      local: {
        theme: local.theme.status,
        colorMode: local.colorMode.status,
        autoResolveConflicts: local.autoResolveConflicts.status,
        focusPreferences: local.focusPreferences.status,
      },
      remoteFallbackFields,
      invalidFields,
      unreadableFields,
    },
  };
}

function readThemeEvidence(): DisasterBackupPreferenceFieldEvidence<ThemeType> {
  const raw = readStorageItem(CACHE_CONFIG.THEME_CACHE_KEY);
  if (raw.status === 'present') {
    const value = normalizeTheme(raw.value);
    if (value !== null) return { status: 'present', value };
  }
  const liveTheme = readLiveThemeFromDom();
  if (liveTheme !== null) return { status: 'present', value: liveTheme };
  return raw.status === 'present'
    ? { status: 'invalid', value: null }
    : { status: raw.status, value: null };
}

function readColorModeEvidence(): DisasterBackupPreferenceFieldEvidence<ColorMode> {
  const raw = readStorageItem(LOCAL_COLOR_MODE_STORAGE_KEY);
  if (raw.status !== 'present') return { status: raw.status, value: null };
  try {
    const value = normalizeColorMode(JSON.parse(raw.value) as unknown);
    return value === null
      ? { status: 'invalid', value: null }
      : { status: 'present', value };
  } catch {
    return { status: 'invalid', value: null };
  }
}

function readAutoResolveEvidence(userId: string | null): DisasterBackupPreferenceFieldEvidence<boolean> {
  const primary = parseAutoResolve(readStorageItem(
    getUserPreferenceStorageKey(userId, 'autoResolveConflicts'),
  ));
  if (primary.status !== 'missing' || userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID) return primary;
  return parseAutoResolve(readStorageItem(
    getUserPreferenceStorageKey(null, 'autoResolveConflicts'),
  ));
}

function parseAutoResolve(
  raw: StorageItemRead,
): DisasterBackupPreferenceFieldEvidence<boolean> {
  if (raw.status !== 'present') return { status: raw.status, value: null };
  if (raw.value === 'true') return { status: 'present', value: true };
  if (raw.value === 'false') return { status: 'present', value: false };
  return { status: 'invalid', value: null };
}

function readFocusPreferencesEvidence(): DisasterBackupPreferenceFieldEvidence<FocusPreferences> {
  const live = readLiveFocusPreferences();
  if (live !== null) return { status: 'present', value: live };
  const raw = readStorageItem(FOCUS_PREFERENCES_STORAGE_KEY);
  if (raw.status !== 'present') return { status: raw.status, value: null };
  try {
    const parsed = JSON.parse(raw.value) as unknown;
    const value = normalizeFocusPreferencesObject(parsed);
    return value === null
      ? { status: 'invalid', value: null }
      : { status: 'present', value };
  } catch {
    return { status: 'invalid', value: null };
  }
}

function readLiveThemeFromDom(): ThemeType | null {
  let theme: ThemeType | null = null;
  try {
    if (typeof document !== 'undefined') {
      theme = normalizeTheme(document.documentElement.getAttribute('data-theme'));
    }
  } catch {
    // DOM access is optional export evidence and may be unavailable.
  }
  return theme;
}

function readLiveFocusPreferences(): FocusPreferences | null {
  let livePreferences: FocusPreferences | null = null;
  try {
    const live = focusPreferences();
    if (live && typeof live === 'object') {
      const hasTimestamp = typeof live.updatedAt === 'string' && live.updatedAt.length > 0;
      if (hasTimestamp || !sameFocusPreferences(live, DEFAULT_FOCUS_PREFERENCES)) {
        livePreferences = { ...live };
      }
    }
  } catch {
    // A failed live signal read falls back to durable storage evidence.
  }
  return livePreferences;
}

function sameFocusPreferences(left: FocusPreferences, right: FocusPreferences): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if ((left as unknown as Record<string, unknown>)[key]
      !== (right as unknown as Record<string, unknown>)[key]) {
      return false;
    }
  }
  return true;
}

type StorageItemRead =
  | { status: 'present'; value: string }
  | { status: 'missing' | 'unreadable' };

function readStorageItem(key: string): StorageItemRead {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return { status: 'unreadable' };
    const value = storage.getItem(key);
    return value === null ? { status: 'missing' } : { status: 'present', value };
  } catch {
    return { status: 'unreadable' };
  }
}

function normalizeTheme(value: unknown): ThemeType | null {
  return typeof value === 'string' && THEMES.has(value as ThemeType) ? value as ThemeType : null;
}

function normalizeColorMode(value: unknown): ColorMode | null {
  return typeof value === 'string' && COLOR_MODES.has(value as ColorMode) ? value as ColorMode : null;
}

function normalizeFocusPreferences(value: unknown): FocusPreferences | null {
  let candidate = value;
  if (typeof candidate === 'string') {
    const parsed = readJsonSafely(candidate);
    if (!parsed.ok) return null;
    candidate = parsed.value;
  }
  return normalizeFocusPreferencesObject(candidate);
}

function readJsonSafely(raw: string): { ok: true; value: unknown } | { ok: false } {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return { ok: false };
  }
  return { ok: true, value };
}

function normalizeFocusPreferencesObject(candidate: unknown): FocusPreferences | null {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  return {
    ...DEFAULT_FOCUS_PREFERENCES,
    ...(candidate as Partial<FocusPreferences>),
  };
}
