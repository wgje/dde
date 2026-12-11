import { describe, expect, it } from 'vitest';

import { toActionQueueRetryError } from './action-queue-processor-result.helpers';

describe('action queue processor result normalization', () => {
  it('preserves database transaction evidence for deferral', () => {
    const error = Object.assign(new Error('transaction aborted'), {
      code: '40001',
      errorType: 'DatabaseTransactionRetryableError',
      isRetryable: true,
    });

    expect(toActionQueueRetryError(error)).toEqual({
      code: '40001',
      message: 'transaction aborted',
      details: { errorType: 'DatabaseTransactionRetryableError', sqlState: '40001', isRetryable: true },
    });
  });

  it('keeps an explicit non-retryable override', () => {
    const error = Object.assign(new Error('transaction aborted'), {
      code: '40001',
      isRetryable: false,
    });

    expect(toActionQueueRetryError(error).details).toEqual({ sqlState: '40001', isRetryable: false });
  });
});
