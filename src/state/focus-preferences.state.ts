import { signal } from '@angular/core';
import { DEFAULT_FOCUS_PREFERENCES, type FocusPreferences } from '../models/focus';

/** Existing module-level Focus preference state, importable without FocusPreferenceService side effects. */
export const focusPreferences = signal<FocusPreferences>(DEFAULT_FOCUS_PREFERENCES);
