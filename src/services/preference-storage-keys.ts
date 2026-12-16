const PREFERENCE_KEY_PREFIX = 'nanoflow.preference';

export const LOCAL_COLOR_MODE_STORAGE_KEY = 'nanoflow.colorMode.local';
export const FOCUS_PREFERENCES_STORAGE_KEY = 'focus_preferences';

/** Owner-scoped preference key shared by live services and export-only evidence readers. */
export function getUserPreferenceStorageKey(userId: string | null, key: string): string {
  return `${PREFERENCE_KEY_PREFIX}.${userId || 'anonymous'}.${key}`;
}
