'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { apiUrl, requestJson, resolveOptions, CORE_WEB_VITAL_NAMES } = require('./verify-sentry-release-quality.cjs');

const DAY_MS = 86_400_000;
const DAYS = 7;
const MAX_LOW_CONFIDENCE_RATIO = 0.01;
const AGGREGATES = ['count', 'p50', 'p95', 'p99'];

async function collectMetric(options, metric, days) {
  const unit = metric.endsWith('.cls') ? 'none' : 'millisecond';
  const axes = AGGREGATES.map(aggregate => aggregate + '(value,' + metric + ',distribution,' + unit + ')');
  const url = apiUrl(options.apiBaseUrl, '/organizations/' + options.org + '/events-timeseries/', {
    dataset: 'tracemetrics',
    project: options.project,
    environment: options.dist,
    query: 'tags[synthetic,boolean]:false',
    interval: '1d',
    start: new Date(days[0]).toISOString(),
    end: new Date(days.at(-1) + DAY_MS).toISOString(),
    yAxis: axes,
  });
  const payload = await requestJson(options.fetchImpl, url, options.token, 'real-user Web Vitals ' + metric);
  const series = axes.map(axis => {
    const matches = payload.timeSeries?.filter(item => item.yAxis === axis);
    if (matches?.length !== 1 || !Array.isArray(matches[0].values) || matches[0].meta?.interval !== DAY_MS) {
      throw new Error('Invalid Sentry daily series for ' + axis);
    }
    const data = matches[0].values;
    const byTimestamp = new Map(data.map(bucket => [bucket.timestamp, bucket]));
    if (data.length !== byTimestamp.size) throw new Error('Duplicate Sentry daily bucket for ' + axis);
    return byTimestamp;
  });
  const daily = days.map(day => {
    const [count, ...percentiles] = series.map(axis => axis.get(day));
    const closed = [count, ...percentiles].every(bucket => bucket?.incomplete === false);
    const samples = Number.isSafeInteger(count?.value) && count.value >= 0 ? count.value : null;
    const populated = closed && samples > 0;
    const values = populated ? Object.fromEntries(AGGREGATES.slice(1).map((name, index) => {
      const bucket = percentiles[index];
      return [name, { value: Number.isFinite(bucket.value) ? bucket.value : null, confidence: bucket.confidence ?? null }];
    })) : null;
    return {
      day: new Date(day).toISOString(),
      closed,
      samples,
      sampleCountConfidence: count?.confidence ?? null,
      percentiles: values,
    };
  });
  const populated = daily.filter(day => day.percentiles);
  const lowConfidenceDays = populated.filter(day => Object.values(day.percentiles)
    .some(percentile => percentile.value === null || percentile.confidence !== 'high')).length;
  const lowConfidenceRatio = populated.length ? lowConfidenceDays / populated.length : null;
  return {
    unit: unit === 'none' ? null : unit,
    daily,
    populatedDays: populated.length,
    lowConfidenceDays,
    lowConfidenceRatio,
    status: populated.length === days.length
      && populated.every(day => day.sampleCountConfidence === 'high' && day.samples >= options.minWebVitalSamples)
      && lowConfidenceRatio < MAX_LOW_CONFIDENCE_RATIO ? 'pass' : 'insufficient',
  };
}

async function reportRealUserPerformance(overrides = {}) {
  const options = resolveOptions(overrides);
  if (!options.token) throw new Error('Sentry telemetry read credential is required');
  const end = Math.floor(options.now() / DAY_MS) * DAY_MS;
  const days = Array.from({ length: DAYS }, (_, index) => end - (DAYS - index) * DAY_MS);
  const results = await Promise.all(CORE_WEB_VITAL_NAMES.map(name => collectMetric(options, name, days)));
  return {
    schemaVersion: 1,
    release: options.release,
    releaseScope: 'all-production-releases',
    environment: options.dist,
    cohortFilter: 'tags[synthetic,boolean]:false',
    start: new Date(days[0]).toISOString(),
    end: new Date(end).toISOString(),
    minimumSamplesPerDay: options.minWebVitalSamples,
    maxLowConfidenceRatioExclusive: MAX_LOW_CONFIDENCE_RATIO,
    metrics: Object.fromEntries(CORE_WEB_VITAL_NAMES.map((name, index) => [name, results[index]])),
    status: results.every(metric => metric.status === 'pass') ? 'pass' : 'insufficient',
  };
}

function formatPerformanceSummary(report) {
  const lines = [
    '## Sentry real-user Web Vitals',
    '',
    'Coverage: **' + report.status + '**',
    '',
    'UTC window: ' + report.start.slice(0, 10) + ' to ' + report.end.slice(0, 10) + ' (exclusive)',
    '',
    'Production release at report time: ' + report.release + '. The series includes all production releases.',
    '',
    '| Metric | Populated days | Low-confidence days | Daily samples, oldest first |',
    '| --- | ---: | ---: | --- |',
  ];
  for (const [metric, stats] of Object.entries(report.metrics)) {
    const counts = stats.daily.map(day => day.closed ? day.samples ?? 'unavailable' : 'incomplete');
    lines.push('| ' + metric + ' | ' + stats.populatedDays + '/7 | ' + stats.lowConfidenceDays + ' | ' + counts.join(', ') + ' |');
  }
  lines.push('', 'Daily P50, P95, P99 and confidence are available in the JSON artifact.', '');
  return lines.join('\n');
}

if (require.main === module) {
  reportRealUserPerformance().then(report => {
    const filename = path.resolve('.tmp/sentry-real-user-performance.json');
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, JSON.stringify(report, null, 2) + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatPerformanceSummary(report));
    }
    console.log('Real-user Web Vitals: ' + report.status + ' (' + report.start + ' to ' + report.end + ')');
    if (report.status !== 'pass') {
      console.log('::warning::Real-user Web Vitals have missing, sparse, or low-confidence daily data. See the Sentry report artifact.');
    }
  }).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

module.exports = { formatPerformanceSummary, reportRealUserPerformance };
