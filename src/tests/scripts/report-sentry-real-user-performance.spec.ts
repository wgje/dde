import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { formatPerformanceSummary, reportRealUserPerformance } = require('../../../scripts/report-sentry-real-user-performance.cjs');

const DAY_MS = 86_400_000;
const END = Date.parse('2026-12-26T00:00:00.000Z');

function fixture({ sparse = false, missingAxis = false }: { sparse?: boolean; missingAxis?: boolean } = {}) {
  const fetchImpl = vi.fn(async (url: URL) => {
    const axes = url.searchParams.getAll('yAxis');
    return new Response(JSON.stringify({
      timeSeries: (missingAxis ? axes.slice(1) : axes).map(yAxis => ({
        yAxis,
        meta: { interval: DAY_MS },
        values: Array.from({ length: 8 }, (_, index) => ({
          timestamp: END - (7 - index) * DAY_MS,
          value: yAxis.startsWith('count(') ? (sparse && index === 0 ? 0 : 24) : 0,
          incomplete: index === 7 || (sparse && index === 1),
          confidence: sparse && index === 2 && yAxis.startsWith('p95(') ? 'low' : 'high',
        })),
      })),
    }), { status: 200 });
  });
  return {
    fetchImpl,
    overrides: {
      fetchImpl,
      release: '9a0f7721a625cfab2cfe9ba1ca6a202f9d697b00',
      readToken: 'test-read-credential',
      now: () => END + DAY_MS / 2,
    },
  };
}

describe('Sentry real-user performance report', () => {
  it('queries seven complete UTC days and keeps zero-valued CLS as a valid sample', async () => {
    const { fetchImpl, overrides } = fixture();
    const result = await reportRealUserPerformance(overrides);
    expect(result).toMatchObject({
      status: 'pass',
      releaseScope: 'all-production-releases',
      start: '2026-12-19T00:00:00.000Z',
      end: '2026-12-26T00:00:00.000Z',
      metrics: {
        'browser.web_vitals.cls': { unit: null, populatedDays: 7, lowConfidenceRatio: 0 },
      },
    });
    expect(result.metrics['browser.web_vitals.cls'].daily[0].percentiles.p95.value).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    for (const [url] of fetchImpl.mock.calls) {
      expect(url.pathname).toContain('/events-timeseries/');
      expect(url.searchParams.get('query')).toBe('tags[synthetic,boolean]:false');
      expect(url.searchParams.get('environment')).toBe('production');
      expect(url.searchParams.getAll('yAxis')).toHaveLength(4);
    }
  });

  it('counts empty and incomplete days against coverage without diluting the confidence ratio', async () => {
    const result = await reportRealUserPerformance(fixture({ sparse: true }).overrides);
    const lcp = result.metrics['browser.web_vitals.lcp'];
    expect(result.status).toBe('insufficient');
    expect(lcp.populatedDays).toBe(5);
    expect(lcp.lowConfidenceRatio).toBe(1 / 5);
    expect(lcp.daily[0]).toMatchObject({ closed: true, samples: 0, percentiles: null });
    expect(lcp.daily[1]).toMatchObject({ closed: false, percentiles: null });
    expect(lcp.daily).toHaveLength(7);
    const summary = formatPerformanceSummary(result);
    expect(summary).toContain('Coverage: **insufficient**');
    expect(summary).toContain('The series includes all production releases.');
    expect(summary).toContain('| browser.web_vitals.lcp | 5/7 | 1 | 0, incomplete, 24, 24, 24, 24, 24 |');
  });

  it('rejects an API response missing a requested series', async () => {
    await expect(reportRealUserPerformance(fixture({ missingAxis: true }).overrides))
      .rejects.toThrow(/Invalid Sentry daily series/);
  });
});
