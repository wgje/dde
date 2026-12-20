import { describe, expect, it } from 'vitest';
import { validateImportDataStructure } from './import-data-validation.helpers';

describe('import and retry raw-evidence module graph', () => {
  it('initializes import config without an uninitialized version-limit binding', async () => {
    const validation = validateImportDataStructure(null);
    const { IMPORT_CONFIG } = await import('./import.service');

    expect(IMPORT_CONFIG.MIN_SUPPORTED_VERSION).toBe('1.0');
    expect(validation).toMatchObject({ valid: false });
  });
});
