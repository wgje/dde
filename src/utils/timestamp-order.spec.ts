import { describe, expect, it } from 'vitest';
import { compareLwwTimestamp } from './timestamp-order';

describe('compareLwwTimestamp', () => {
  it('orders PostgreSQL microseconds within one millisecond', () => {
    expect(compareLwwTimestamp('2026-12-07T04:00:00.123900+00:00', '2026-12-07T04:00:00.123100+00:00')).toBeGreaterThan(0);
  });

  it('returns zero for truly identical instants expressed with different timezone forms', () => {
    expect(compareLwwTimestamp('2026-12-07T04:00:00.123000+00:00', '2026-12-07T04:00:00.123Z')).toBe(0);
  });

  it('compares missing and invalid timestamps as epoch zero instead of treating them as ties', () => {
    const valid = '1970-01-01T00:00:00.001Z';
    expect(compareLwwTimestamp(undefined, valid)).toBeLessThan(0);
    expect(compareLwwTimestamp('not-a-time', valid)).toBeLessThan(0);
    expect(compareLwwTimestamp(valid, undefined)).toBeGreaterThan(0);
  });

  it('keeps missing and invalid timestamps equal to zero', () => {
    expect(compareLwwTimestamp(undefined, '1970-01-01T00:00:00.000Z')).toBe(0);
    expect(compareLwwTimestamp('not-a-time', '1970-01-01T00:00:00.000Z')).toBe(0);
    expect(compareLwwTimestamp(undefined, undefined)).toBe(0);
  });
});
