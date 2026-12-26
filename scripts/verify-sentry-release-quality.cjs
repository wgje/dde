#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_API_BASE_URL = 'https://us.sentry.io';
const DEFAULT_POLL_MS = 10_000;
const DEFAULT_TIMEOUT_SECONDS = 240;
const ALLOWED_DROP_REASONS = new Set([
  'sample_rate',
  'before_send',
  'event_processor',
  'network_error',
  // Sentry's default inbound health-check filter drops matching transactions intentionally.
  'filtered-transaction',
]);
const CORE_WEB_VITAL_NAMES = [
  'browser.web_vitals.lcp',
  'browser.web_vitals.inp',
  'browser.web_vitals.cls',
  'browser.web_vitals.ttfb',
];
const WEB_VITAL_NAMES = [...CORE_WEB_VITAL_NAMES, 'browser.web_vitals.fcp'];

class SentryApiError extends Error {
  constructor(label, status, body) {
    super(`${label} returned HTTP ${status}: ${String(body || '').slice(0, 300)}`);
    this.name = 'SentryApiError';
    this.status = status;
  }
}

function readPositiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveOptions(overrides = {}) {
  const release = String(overrides.release || process.env.SENTRY_RELEASE || '').trim();
  if (!release) throw new Error('SENTRY_RELEASE is required');
  const version = release.startsWith('nanoflow@') ? release : `nanoflow@${release}`;
  const sha = version.slice('nanoflow@'.length).toLowerCase();
  const rawNonce = String(overrides.nonce || process.env.SENTRY_ACCEPTANCE_NONCE || sha.slice(0, 16)).trim().toLowerCase();
  const nonce = /^[a-f0-9]{40}$/.test(rawNonce) ? rawNonce.slice(0, 16) : rawNonce;
  const attributionToken = String(overrides.token ?? process.env.SENTRY_AUTH_TOKEN ?? '').trim();
  const telemetryToken = String(overrides.readToken ?? process.env.SENTRY_RELEASE_READ_TOKEN ?? '').trim();
  return {
    apiBaseUrl: String(overrides.apiBaseUrl || process.env.SENTRY_API_BASE_URL || DEFAULT_API_BASE_URL).replace(/\/$/, ''),
    token: telemetryToken || attributionToken,
    attributionToken: attributionToken || telemetryToken,
    org: String(overrides.org || process.env.SENTRY_ORG || 'dde-tj').trim(),
    project: String(overrides.project || process.env.SENTRY_PROJECT || 'nanoflow').trim(),
    release: version,
    sha,
    dist: String(overrides.dist || process.env.SENTRY_DIST || process.env.DEPLOYMENT_TARGET || 'production').trim(),
    deployUrl: String(overrides.deployUrl || process.env.SENTRY_DEPLOY_URL || '').trim(),
    nonce,
    receiptPath: String(overrides.receiptPath || process.env.SENTRY_BUILD_RECEIPT || '.tmp/sentry-artifacts.receipt.json'),
    outputPath: String(overrides.outputPath || process.env.SENTRY_ACCEPTANCE_RECEIPT || '.tmp/sentry-release-quality.receipt.json'),
    alertRuleId: String(overrides.alertRuleId || process.env.SENTRY_ALERT_RULE_ID || '6545543').trim(),
    pollMs: readPositiveNumber(overrides.pollMs ?? process.env.SENTRY_ACCEPTANCE_POLL_MS, DEFAULT_POLL_MS),
    timeoutMs: readPositiveNumber(overrides.timeoutMs ?? process.env.SENTRY_ACCEPTANCE_TIMEOUT_MS,
      DEFAULT_TIMEOUT_SECONDS * 1000),
    requireCoreWebVitals: overrides.requireCoreWebVitals ?? process.env.SENTRY_REQUIRE_CORE_WEB_VITALS !== 'false',
    minWebVitalSamples: Math.max(1, Math.floor(readPositiveNumber(
      overrides.minWebVitalSamples ?? process.env.SENTRY_MIN_WEB_VITAL_SAMPLES,
      20,
    ))),
    now: overrides.now || (() => Date.now()),
    sleep: overrides.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms))),
    fetchImpl: overrides.fetchImpl || fetch,
  };
}

function apiUrl(base, pathname, params = {}) {
  const url = new URL(`/api/0${pathname}`, base);
  for (const [key, rawValue] of Object.entries(params)) {
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const value of values) {
      if (value !== undefined && value !== null) url.searchParams.append(key, String(value));
    }
  }
  return url;
}

async function requestJson(fetchImpl, url, token, label) {
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const text = await response.text();
  if (!response.ok) throw new SentryApiError(label, response.status, text);
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

function columnsToRecords(payload) {
  if (!payload) return [];
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.results)) return payload.results.map(row => row.values || row);
  if (Array.isArray(payload)) return payload;
  return [];
}

async function poll(options, label, operation, accept) {
  const deadline = options.now() + options.timeoutMs;
  let lastError;
  let lastSnapshot;
  while (options.now() <= deadline) {
    try {
      lastSnapshot = await operation();
      const accepted = accept(lastSnapshot);
      if (accepted) return lastSnapshot;
    } catch (error) {
      lastError = error;
      if (error instanceof SentryApiError && [400, 401, 403].includes(error.status)) throw error;
    }
    await options.sleep(options.pollMs);
  }
  if (lastError) throw new Error(`${label} timed out: ${lastError.message}`, { cause: lastError });
  throw new Error(`${label} timed out with incomplete evidence: ${JSON.stringify(lastSnapshot).slice(0, 500)}`);
}

function normalizedUrlHost(value) {
  try { return new URL(value).hostname.toLowerCase(); } catch { return ''; }
}

function loadBuildReceipt(options) {
  const filename = path.resolve(options.receiptPath);
  if (!fs.existsSync(filename)) throw new Error(`Sentry build receipt is missing: ${filename}`);
  const receipt = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (receipt.release !== options.release || receipt.dist !== options.dist
    || !Number.isSafeInteger(receipt.sourceMapCount) || receipt.sourceMapCount < 1) {
    throw new Error('Sentry build receipt release/dist/sourceMapCount does not match the deployment');
  }
  return { path: filename, release: receipt.release, dist: receipt.dist, sourceMapCount: receipt.sourceMapCount };
}

async function verifyReleaseAttribution(options) {
  const releasePath = `/organizations/${options.org}/releases/${encodeURIComponent(options.release)}/`;
  const commitsPath = `${releasePath}commits/`;
  const deploysPath = `${releasePath}deploys/`;
  return poll(options, 'Sentry release attribution', async () => {
    const [release, commits, deploys] = await Promise.all([
      requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, releasePath), options.token, 'release details'),
      requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, commitsPath), options.token, 'release commits'),
      requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, deploysPath), options.token, 'release deploys'),
    ]);
    const commitRows = Array.isArray(commits) ? commits : columnsToRecords(commits);
    const deployRows = Array.isArray(deploys) ? deploys : columnsToRecords(deploys);
    const expectedHost = normalizedUrlHost(options.deployUrl);
    return {
      release,
      commits: commitRows.map(commit => String(commit.id || '').toLowerCase()),
      deploys: deployRows.map(deploy => ({
        environment: deploy.environment,
        url: deploy.url,
        dateCreated: deploy.dateCreated,
      })),
      expectedHost,
    };
  }, snapshot => {
    const commitMatches = snapshot.commits.some(id => id.startsWith(options.sha) || options.sha.startsWith(id));
    const deployMatches = snapshot.deploys.some(deploy => deploy.environment === options.dist
      && (!snapshot.expectedHost || normalizedUrlHost(deploy.url) === snapshot.expectedHost));
    return Boolean(snapshot.release?.dateReleased && commitMatches && deployMatches);
  });
}

function extractExceptionValues(event) {
  const values = [];
  const push = exception => {
    if (!exception || typeof exception !== 'object') return;
    if (Array.isArray(exception.values)) values.push(...exception.values);
    else values.push(exception);
  };
  push(event.exception);
  for (const entry of event.entries || []) {
    if (entry?.type === 'exception') push(entry.data);
  }
  return values;
}

function extractTraceId(event) {
  const trace = event.contexts?.trace || event.context?.trace;
  return typeof trace?.trace_id === 'string' ? trace.trace_id : '';
}

function eventTag(event, key) {
  if (event.tags && !Array.isArray(event.tags) && typeof event.tags === 'object') return event.tags[key];
  return (event.tags || []).find(tag => tag?.key === key)?.value;
}

async function findMappedProbeError(options) {
  const eventsPath = `/organizations/${options.org}/events/`;
  const detailPath = eventId => `/projects/${options.org}/${options.project}/events/${eventId}/`;
  return poll(options, 'source-mapped synthetic error', async () => {
    const payload = await requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, eventsPath, {
      dataset: 'errors', project: options.project, environment: options.dist, statsPeriod: '30m',
      per_page: 20, query: `release:"${options.release}" operation:release.acceptance`,
      field: ['event_id', 'timestamp', 'title'],
    }), options.token, 'error search');
    const candidates = columnsToRecords(payload);
    for (const candidate of candidates.slice(0, 10)) {
      const eventId = candidate.event_id || candidate.id;
      if (!eventId) continue;
      const detail = await requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, detailPath(eventId), {
        environment: options.dist,
      }), options.token, 'error detail');
      const exceptions = extractExceptionValues(detail);
      const main = exceptions.find(item => item.type === 'SentryAcceptanceProbeError');
      if (!main || !String(main.value || detail.message || detail.title || '').includes(options.nonce)) continue;
      const frames = exceptions.flatMap(item => item.stacktrace?.frames || item.frames || []);
      const mappedFrame = frames.find(frame => /sentry-lazy-loader\.service\.ts$/i.test(String(frame.filename || ''))
        && Number(frame.lineNo) > 0
        && /releaseacceptance|release_acceptance/i.test(String(frame.function || '').replace(/[^a-zA-Z0-9_]/g, '')));
      // The event detail endpoint exposes grouping hashes in fingerprints.
      // The raw event endpoint preserves the SDK's custom fingerprint values.
      const raw = await requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl,
        detailPath(eventId) + 'json/'), options.token, 'raw error fingerprint');
      if (raw?.event_id !== eventId || raw?.release !== options.release) continue;
      return {
        eventId,
        message: main.value || detail.message,
        level: detail.level || eventTag(detail, 'level'),
        exceptions: exceptions.map(item => item.type),
        traceId: extractTraceId(detail),
        mappedFrame: mappedFrame ? {
          filename: mappedFrame.filename,
          function: mappedFrame.function,
          lineNo: mappedFrame.lineNo,
        } : null,
        fingerprint: Array.isArray(raw.fingerprint) ? raw.fingerprint : null,
        tags: {
          operation: eventTag(detail, 'operation'),
          surface: eventTag(detail, 'surface'),
          errorCode: eventTag(detail, 'errorCode'),
        },
        release: detail.release?.version || detail.release,
      };
    }
    return null;
  }, value => Boolean(value?.mappedFrame
    && value.release === options.release
    && /^[a-f0-9]{32}$/i.test(value.traceId)
    && value.exceptions.includes('SentryAcceptanceCause')
    && value.tags.operation === 'release.acceptance'
    && value.tags.surface === 'automation'
    && value.tags.errorCode === 'NANOFLOW_ACCEPTANCE'
    && Array.isArray(value.fingerprint)
    && value.fingerprint.includes(`nanoflow-${options.sha}`)));
}

function webVitalBuckets(payload) {
  const buckets = new Map();
  const confidences = payload?.meta?.accuracy?.confidence;
  columnsToRecords(payload).forEach((row, index) => {
    const name = row?.['metric.name'];
    if (!WEB_VITAL_NAMES.includes(name)) return;
    if (buckets.has(name)) throw new Error(`Sentry returned duplicate Web Vital buckets for ${name}`);
    buckets.set(name, { row, confidence: confidences?.[index] });
  });
  return buckets;
}

function finiteMetric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function summarizeWebVitals(countPayload, distributionPayload, minimumSamples) {
  const counts = webVitalBuckets(countPayload);
  const distributions = webVitalBuckets(distributionPayload);
  const metrics = {};
  for (const name of WEB_VITAL_NAMES) {
    const count = counts.get(name);
    const distribution = distributions.get(name);
    const samples = count?.row['count(value)'];
    const validSamples = Number.isSafeInteger(samples) && samples >= 0 ? samples : 0;
    const sampleCountConfidence = count?.confidence?.['count(value)'] ?? null;
    metrics[name] = {
      samples: validSamples,
      sufficientSamples: validSamples >= minimumSamples && sampleCountConfidence === 'high',
      sampleCountConfidence,
      min: finiteMetric(distribution?.row['min(value)']),
      p50: finiteMetric(distribution?.row['p50(value)']),
      p95: finiteMetric(distribution?.row['p95(value)']),
      p99: finiteMetric(distribution?.row['p99(value)']),
      max: finiteMetric(distribution?.row['max(value)']),
      percentileConfidence: {
        p50: distribution?.confidence?.['p50(value)'] ?? null,
        p95: distribution?.confidence?.['p95(value)'] ?? null,
        p99: distribution?.confidence?.['p99(value)'] ?? null,
      },
    };
  }
  const lowConfidenceCoreMetrics = CORE_WEB_VITAL_NAMES.filter(name => !metrics[name].sufficientSamples);
  return {
    minimumSamples,
    names: WEB_VITAL_NAMES.filter(name => {
      const { samples, p50, p95, p99 } = metrics[name];
      return samples > 0 && p50 !== null && p95 !== null && p99 !== null;
    }).sort(),
    metrics,
    lowConfidenceCoreMetrics,
    cohort: 'synthetic',
  };
}

function flattenTraceNodes(nodes, depth = 0, rows = []) {
  for (const node of nodes || []) {
    rows.push({ node, depth });
    flattenTraceNodes(node.children || [], depth + 1, rows);
  }
  return rows;
}

function spanDescription(node) {
  return String(node.description || node.name || node.transaction || '');
}

async function verifyTraceCorrelation(options, errorEvidence) {
  const spansPath = `/organizations/${options.org}/events/`;
  return poll(options, 'root/child span correlation', async () => {
    const spansPayload = await requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, spansPath, {
      dataset: 'spans', project: options.project, environment: options.dist, statsPeriod: '30m',
      per_page: 20, query: `release:"${options.release}" trace:${errorEvidence.traceId} span.description:"acceptance.release_probe"`,
      field: ['id', 'trace', 'span.description', 'span.op', 'span.duration', 'timestamp'],
    }), options.token, 'span search');
    const rows = columnsToRecords(spansPayload);
    const row = rows.find(item => item.trace === errorEvidence.traceId
      && item['span.description'] === 'acceptance.release_probe');
    if (!row?.trace) return null;
    const trace = await requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl,
      `/organizations/${options.org}/trace/${row.trace}/`, {
        statsPeriod: '30m', errorId: errorEvidence.eventId, include_links: 0,
      }), options.token, 'trace details');
    const topLevel = Array.isArray(trace) ? trace : [];
    const root = topLevel.find(node => spanDescription(node) === 'acceptance.release_probe');
    if (!root) return null;
    const flattened = flattenTraceNodes(root.children || []);
    const child = flattened.find(item => spanDescription(item.node) === 'acceptance.child_span');
    // Structured logs can omit release and environment. The source-mapped
    // error and matching root span already prove the release and exact trace.
    const logsPayload = await requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, spansPath, {
      dataset: 'logs', project: options.project, statsPeriod: '30m',
      per_page: 20, query: `trace:${row.trace} message:"Expected state: retrying"`,
      field: ['timestamp', 'severity', 'message', 'trace', 'sentry.release', 'sentry.environment'],
    }), options.token, 'probe log search');
    const log = columnsToRecords(logsPayload).find(item => item.trace === row.trace
      && item.message === 'Expected state: retrying'
      && (item['sentry.release'] == null || item['sentry.release'] === options.release)
      && (item['sentry.environment'] == null || item['sentry.environment'] === options.dist));
    const metricsPayload = await requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, spansPath, {
      dataset: 'tracemetrics', project: options.project, environment: options.dist, statsPeriod: '30m',
      per_page: 20,
      query: `release:"${options.release}" trace:${row.trace} metric.name:operation.expected_state_total`,
      field: ['timestamp', 'metric.name', 'metric.type', 'metric.unit', 'trace', 'sentry.release'],
    }), options.token, 'probe metric search');
    const metric = columnsToRecords(metricsPayload).find(item => item.trace === row.trace
      && item['metric.name'] === 'operation.expected_state_total');
    const vitalsQuery = {
      dataset: 'tracemetrics', project: options.project, environment: options.dist, statsPeriod: '30m',
      per_page: 100, query: `release:"${options.release}" tags[synthetic,boolean]:true metric.name:[${WEB_VITAL_NAMES.join(',')}]`,
    };
    // Fetch counts separately. Adding distribution fields can lower Sentry's
    // sampling accuracy, and sampled raw rows cannot prove the count threshold.
    const [vitalCounts, vitalDistributions] = await Promise.all([
      requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, spansPath, {
        ...vitalsQuery, field: ['metric.name', 'count(value)'],
      }), options.token, 'web vital sample counts'),
      requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, spansPath, {
        ...vitalsQuery, field: ['metric.name', 'min(value)', 'p50(value)', 'p95(value)', 'p99(value)', 'max(value)'],
      }), options.token, 'web vital distributions'),
    ]);
    const webVitalSummary = summarizeWebVitals(vitalCounts, vitalDistributions, options.minWebVitalSamples);
    return {
      traceId: row.trace,
      root: {
        description: spanDescription(root),
        op: root.op || root['span.op'],
        parentSpanId: root.parent_span_id || null,
      },
      child: child ? {
        description: spanDescription(child.node),
        op: child.node.op || child.node['span.op'],
        parentSpanId: child.node.parent_span_id || null,
      } : null,
      log: log ? { severity: log.severity, message: log.message, traceId: log.trace } : null,
      metric: metric ? {
        name: metric['metric.name'], type: metric['metric.type'], unit: metric['metric.unit'] ?? null,
        traceId: metric.trace,
      } : null,
      webVitals: webVitalSummary.names,
      webVitalSummary,
    };
  }, value => {
    const baseEvidenceReady = Boolean(value?.root.description === 'acceptance.release_probe'
      && value.root.parentSpanId == null
      && value.child?.description === 'acceptance.child_span'
      && value.log?.message === 'Expected state: retrying'
      && value.metric?.name === 'operation.expected_state_total'
      && value.metric?.type === 'counter'
      && value.traceId === errorEvidence.traceId);
    if (!baseEvidenceReady) return false;
    if (options.requireCoreWebVitals) {
      const missing = CORE_WEB_VITAL_NAMES.filter(name => !value.webVitals?.includes(name));
      if (missing.length > 0) {
        throw new Error(`Core Web Vitals metrics are missing for ${options.release}: ${missing.join(', ')}`);
      }
      if (value.webVitalSummary.lowConfidenceCoreMetrics.length > 0) {
        throw new Error(`Core Web Vitals sample coverage is insufficient for ${options.release}: `
          + `${value.webVitalSummary.lowConfidenceCoreMetrics.join(', ')} require at least `
          + `${options.minWebVitalSamples} samples each`);
      }
    }
    return true;
  });
}

function issueAlertActions(rule) {
  return rule.actions?.length ? rule.actions : rule.actionFilters?.flatMap(group => group.actions || []) || [];
}

async function readProjectIssueAlert(options) {
  const orgPath = `/organizations/${options.org}`;
  const projectPath = `/projects/${options.org}/${options.project}/`;
  const read = (path, label) => requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl, path), options.token, label);
  let workflow;
  try {
    workflow = await read(`${orgPath}/workflows/${options.alertRuleId}/`, 'issue alert workflow');
  } catch (error) {
    if (!(error instanceof SentryApiError) || error.status !== 404) throw error;
    return read(`${projectPath}rules/${options.alertRuleId}/`, 'legacy project issue alert rule');
  }

  if (String(workflow?.id) !== options.alertRuleId || workflow.enabled !== true) return null;
  const detectorIds = workflow.detectorIds;
  if (!Array.isArray(detectorIds) || detectorIds.length === 0
    || detectorIds.some(id => !/^\d+$/.test(String(id)))) return null;
  const [project, ...detectors] = await Promise.all([
    read(projectPath, 'alert target project'),
    ...detectorIds.map(id => read(`${orgPath}/detectors/${id}/`, 'issue alert detector')),
  ]);
  if (!project?.id || ![String(project.id), project.slug].includes(options.project)) return null;
  const allBoundToProject = detectors.every((detector, index) =>
    String(detector?.id) === String(detectorIds[index])
    && detector.enabled === true
    && detector.type === 'issue_stream'
    && String(detector.projectId) === String(project.id)
    && Array.isArray(detector.workflowIds)
    && detector.workflowIds.some(id => String(id) === options.alertRuleId));
  if (!allBoundToProject) return null;
  return { ...workflow, status: 'enabled' };
}

async function verifyAlertDispatch(options) {
  return poll(options, 'Sentry alert dispatch', () => readProjectIssueAlert(options), rule => {
    if (String(rule?.id) !== options.alertRuleId || rule.status !== 'enabled'
      || (rule.environment != null && rule.environment !== options.dist)) return false;
    const activeEmail = issueAlertActions(rule).some(action =>
      action.type === 'email' && (!action.status || action.status === 'active'));
    return Boolean(activeEmail && rule.lastTriggered
      && Date.parse(rule.lastTriggered) >= options.deploymentStartedAt);
  });
}

async function readDroppedEvents(options) {
  const payload = await requestJson(options.fetchImpl, apiUrl(options.apiBaseUrl,
    `/organizations/${options.org}/events-dropped/`, {
      dataset: 'spans', project: options.project, environment: options.dist, statsPeriod: '15m', interval: '1m',
    }), options.token, 'dropped event stats');
  const droppedEvents = Array.isArray(payload?.droppedEvents) ? payload.droppedEvents : [];
  const acceptedEvents = Array.isArray(payload?.acceptedEvents) ? payload.acceptedEvents : [];
  const inWindow = row => Number(row.end || row.start || 0) >= options.deploymentStartedAt;
  const dropped = droppedEvents.filter(inWindow);
  const accepted = acceptedEvents.filter(inWindow).reduce((sum, row) => sum + Number(row.count || 0), 0);
  const byReason = {};
  for (const row of dropped) {
    const reason = String(row.reason || 'unknown');
    byReason[reason] = (byReason[reason] || 0) + Number(row.count || 0);
  }
  const noParentCount = byReason.no_parent_span || 0;
  const totalDropped = Object.values(byReason).reduce((sum, value) => sum + Number(value || 0), 0);
  const unexpectedReasons = Object.keys(byReason).filter(reason => !ALLOWED_DROP_REASONS.has(reason)
    && reason !== 'no_parent_span');
  return {
    accepted,
    dropped: totalDropped,
    byReason,
    unexpectedReasons,
    noParentSpanRatio: accepted + noParentCount > 0 ? noParentCount / (accepted + noParentCount) : 0,
  };
}

async function verifyDroppedEvents(options) {
  return poll(options, 'dropped event policy', () => readDroppedEvents(options), drop => {
    return drop.accepted > 0 && drop.unexpectedReasons.length === 0 && drop.noParentSpanRatio <= 0.01;
  });
}

async function verifySentryReleaseQuality(overrides = {}) {
  const options = resolveOptions(overrides);
  if (!options.token) throw new Error('SENTRY_RELEASE_READ_TOKEN or SENTRY_AUTH_TOKEN is required for release quality verification');
  if (!/^[a-f0-9]{16,32}$/.test(options.nonce)) throw new Error('Acceptance nonce must be 16-32 hex characters');
  const buildReceipt = loadBuildReceipt(options);
  const attribution = await verifyReleaseAttribution({ ...options, token: options.attributionToken });
  const matchingDeploy = attribution.deploys.find(deploy => deploy.environment === options.dist
    && (!attribution.expectedHost || normalizedUrlHost(deploy.url) === attribution.expectedHost));
  const deploymentStartedAt = Date.parse(matchingDeploy?.dateCreated || '') || (options.now() - 15 * 60_000);
  const scopedOptions = { ...options, deploymentStartedAt };
  const errorEvidence = await findMappedProbeError(scopedOptions);
  const traceEvidence = await verifyTraceCorrelation(scopedOptions, errorEvidence);
  if (options.requireCoreWebVitals) {
    const missing = CORE_WEB_VITAL_NAMES.filter(name => !traceEvidence.webVitals.includes(name));
    if (missing.length > 0) {
      throw new Error(`Core Web Vitals metrics are missing for ${options.release}: ${missing.join(', ')}`);
    }
    const insufficient = traceEvidence.webVitalSummary.lowConfidenceCoreMetrics;
    if (insufficient.length > 0) {
      throw new Error(`Core Web Vitals sample coverage is insufficient for ${options.release}: `
        + `${insufficient.join(', ')} require at least ${options.minWebVitalSamples} samples each`);
    }
  }
  const droppedEvents = await verifyDroppedEvents(scopedOptions);
  const alert = await verifyAlertDispatch(scopedOptions);
  const ruleActions = issueAlertActions(alert);
  const receipt = {
    schemaVersion: 2,
    generatedAt: new Date(options.now()).toISOString(),
    release: options.release,
    dist: options.dist,
    deployUrl: options.deployUrl,
    build: buildReceipt,
    attribution: {
      commitMatched: true,
      deployMatched: true,
      deployDate: matchingDeploy?.dateCreated || null,
    },
    error: errorEvidence,
    trace: traceEvidence,
    droppedEvents,
    alert: {
      ruleId: alert.id,
      status: alert.status,
      lastTriggered: alert.lastTriggered,
      actionTypes: [...new Set(ruleActions.map(action => action.type).filter(Boolean))],
    },
    status: 'pass',
  };
  fs.mkdirSync(path.dirname(path.resolve(options.outputPath)), { recursive: true });
  fs.writeFileSync(path.resolve(options.outputPath), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

if (require.main === module) {
  verifySentryReleaseQuality().then(receipt => {
    console.log(JSON.stringify({
      status: receipt.status,
      release: receipt.release,
      dist: receipt.dist,
      eventId: receipt.error.eventId,
      traceId: receipt.trace.traceId,
      webVitals: receipt.trace.webVitals,
      webVitalMinimumSamples: receipt.trace.webVitalSummary.minimumSamples,
      webVitalCohort: receipt.trace.webVitalSummary.cohort,
      noParentSpanRatio: receipt.droppedEvents.noParentSpanRatio,
      alertTriggered: receipt.alert.lastTriggered,
      receipt: path.resolve(process.env.SENTRY_ACCEPTANCE_RECEIPT || '.tmp/sentry-release-quality.receipt.json'),
    }, null, 2));
  }).catch(error => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  });
}

module.exports = {
  ALLOWED_DROP_REASONS,
  columnsToRecords,
  extractExceptionValues,
  resolveOptions,
  verifyReleaseAttribution,
  verifySentryReleaseQuality,
};
