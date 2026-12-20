/** Supported import/export format bounds. Kept dependency-free to avoid import graph cycles. */
export const IMPORT_DATA_VERSION_LIMITS = {
  MIN_SUPPORTED_VERSION: '1.0',
  MAX_SUPPORTED_VERSION: '2.1',
} as const;
