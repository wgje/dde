import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRecoveryEvidenceFilename,
  dispatchRecoveryEvidenceDownload,
  RECOVERY_EVIDENCE_REVOKE_DELAY_MS,
} from './retry-queue-evidence-download';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('buildRecoveryEvidenceFilename', () => {
  it('uses a stable inspect-only filename', () => {
    expect(buildRecoveryEvidenceFilename(new Date('2026-12-14T05:06:07.000Z')))
      .toBe('nanoflow-retry-queue-raw-evidence-2026-12-14T05-06-07.json');
  });
});

describe('dispatchRecoveryEvidenceDownload', () => {
  it('clicks once and revokes the Blob URL after the cleanup delay', () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const createObjectURL = vi.fn(() => 'blob:recovery-evidence');
    const revokeObjectURL = vi.fn();
    const setTimeoutFn = vi.fn((callback: () => void, delayMs: number) => {
      expect(delayMs).toBe(RECOVERY_EVIDENCE_REVOKE_DELAY_MS);
      callback();
      return 1;
    });

    dispatchRecoveryEvidenceDownload({ sample: true }, {
      urlApi: { createObjectURL, revokeObjectURL },
      setTimeoutFn,
    });

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(setTimeoutFn).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:recovery-evidence');
    expect(document.querySelectorAll('a[download^="nanoflow-retry-queue-raw-evidence-"]')).toHaveLength(0);
  });
});