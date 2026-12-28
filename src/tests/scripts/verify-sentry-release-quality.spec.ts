import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
  columnsToRecords,
  verifySentryReleaseQuality,
} = require('../../../scripts/verify-sentry-release-quality.cjs');
const { interactAfterLargestContentfulPaint } = require('../../../scripts/smoke/sentry-release-acceptance.cjs');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const SHA = '1234567890abcdef1234567890abcdef12345678';
const RELEASE = `nanoflow@${SHA}`;
const NONCE = SHA.slice(0, 16);
const DEPLOY_URL = 'https://release-test.nanoflow.pages.dev';
const DEPLOY_TIME = Date.parse('2026-12-25T10:00:00.000Z');
const tempRoots: string[] = [];

function response(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createFixture(options: {
  vitals?: string[];
  vitalSamples?: number;
  sampledRawVitals?: boolean;
  vitalCountConfidence?: 'high' | 'low';
  foreignProbeFirst?: boolean;
  untaggedProbeLog?: boolean;
  contradictoryProbeLog?: boolean;
  legacyAlertRule?: boolean;
  foreignAlertProject?: boolean;
  rawEventRelease?: string;
  probeAttempt?: string;
  fingerprintAttempt?: string;
  deployFinishedAt?: string | null;
  alertTriggeredAt?: string;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-sentry-quality-'));
  tempRoots.push(root);
  const buildReceipt = path.join(root, 'build.json');
  const outputReceipt = path.join(root, 'quality.json');
  fs.writeFileSync(buildReceipt, JSON.stringify({
    schemaVersion: 1,
    release: RELEASE,
    dist: 'production',
    sourceMapCount: 4,
  }));
  const vitals = options.vitals ?? [
    'browser.web_vitals.lcp',
    'browser.web_vitals.inp',
    'browser.web_vitals.cls',
    'browser.web_vitals.ttfb',
  ];
  const vitalSamples = options.vitalSamples ?? 20;
  const probeNonce = NONCE + (options.probeAttempt ?? '');
  const traceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const fetchImpl = vi.fn(async (input: URL | RequestInfo, _init?: RequestInit) => {
    const url = new URL(String(input));
    const pathname = decodeURIComponent(url.pathname);
    const dataset = url.searchParams.get('dataset');
    if (pathname.endsWith(`/releases/${RELEASE}/commits/`)) return response([{ id: SHA }]);
    if (pathname.endsWith(`/releases/${RELEASE}/deploys/`)) {
      return response([{
        environment: 'production',
        url: DEPLOY_URL,
        dateFinished: options.deployFinishedAt === undefined ? new Date(DEPLOY_TIME).toISOString() : options.deployFinishedAt,
      }]);
    }
    if (pathname.endsWith(`/releases/${RELEASE}/`)) {
      return response({ version: RELEASE, dateReleased: '2026-12-25T10:00:01.000Z' });
    }
    if (dataset === 'errors') return response({ data: [{ event_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }] });
    if (pathname.endsWith('/events/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/json/')) {
      return response({
        event_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        release: options.rawEventRelease ?? RELEASE,
        fingerprint: ['nanoflow', 'automation', 'release.acceptance', 'sentryacceptancecause:nanoflow_acceptance', `nanoflow-${SHA}`,
          ...(options.fingerprintAttempt ? ['attempt-' + options.fingerprintAttempt] : [])],
      });
    }
    if (pathname.endsWith('/events/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/')) {
      return response({
        message: `NANOFLOW release acceptance error ${probeNonce}`,
        level: 'fatal',
        tags: {
          operation: 'release.acceptance',
          surface: 'automation',
          errorCode: 'NANOFLOW_ACCEPTANCE',
        },
        contexts: { trace: { trace_id: traceId } },
        exception: {
          values: [
            {
              type: 'SentryAcceptanceProbeError',
              value: `NANOFLOW release acceptance error ${probeNonce}`,
              stacktrace: {
                frames: [{
                  filename: 'src/services/sentry-lazy-loader.service.ts',
                  function: 'SentryLazyLoaderService.captureReleaseAcceptanceError',
                  lineNo: 857,
                }],
              },
            },
            { type: 'SentryAcceptanceCause', value: 'Synthetic acceptance cause' },
          ],
        },
        release: { version: RELEASE },
        fingerprints: ['f66ae66ecab7b4fb96d46ffe9abbcc8b'],
      });
    }
    if (pathname.endsWith('/events-dropped/')) {
      return response({
        droppedEvents: [
          { reason: 'sample_rate', outcome: 'client_discard', start: DEPLOY_TIME + 1000, end: DEPLOY_TIME + 2000, count: 4 },
          { reason: 'filtered-transaction', outcome: 'filtered', start: DEPLOY_TIME + 1000, end: DEPLOY_TIME + 2000, count: 2 },
        ],
        acceptedEvents: [{ reason: 'accepted', outcome: 'accepted', start: DEPLOY_TIME + 1000, end: DEPLOY_TIME + 2000, count: 100 }],
      });
    }
    if (dataset === 'spans') {
      return response({ data: [
        ...(options.foreignProbeFirst
          ? [{ id: 'dddddddddddddddd', trace: 'ffffffffffffffffffffffffffffffff', 'span.description': 'acceptance.release_probe' }]
          : []),
        {
          id: 'cccccccccccccccc',
          trace: traceId,
          'span.description': 'acceptance.release_probe',
          'span.op': 'observability.probe',
          'span.duration': 2,
        },
      ] });
    }
    if (pathname.endsWith(`/trace/${traceId}/`)) {
      return response([{
        description: 'acceptance.release_probe',
        op: 'observability.probe',
        parent_span_id: null,
        children: [{
          description: 'acceptance.child_span',
          op: 'observability.child',
          parent_span_id: 'cccccccccccccccc',
          children: [],
        }],
      }]);
    }
    if (dataset === 'logs') {
      if (options.untaggedProbeLog && (url.searchParams.has('environment')
        || url.searchParams.get('query')?.includes('release:'))) {
        return response({ data: [] });
      }
      return response({ data: [{
        timestamp: '2026-12-25T10:00:03.000Z',
        severity: 'warn',
        message: 'Expected state: retrying',
        trace: traceId,
        ...(options.contradictoryProbeLog ? { 'sentry.release': 'nanoflow@foreign' } : {}),
      }] });
    }
    if (dataset === 'tracemetrics' && url.searchParams.get('query')?.includes('operation.expected_state_total')) {
      return response({ data: [{
        timestamp: '2026-12-25T10:00:03.000Z',
        'metric.name': 'operation.expected_state_total',
        'metric.type': 'counter',
        'metric.unit': null,
        trace: traceId,
      }] });
    }
    if (dataset === 'tracemetrics') {
      expect(url.searchParams.get('query')).toContain('tags[synthetic,boolean]:true');
      const fields = url.searchParams.getAll('field');
      if (fields.includes('count(value)')) {
        return response({
          data: vitals.map(name => ({ 'metric.name': name, 'count(value)': vitalSamples })),
          meta: { accuracy: { confidence: vitals.map(() => ({ 'count(value)': options.vitalCountConfidence ?? 'high' })) } },
        });
      }
      if (fields.includes('p50(value)')) {
        return response({
          data: vitals.map((name, index) => {
            const start = (index + 1) * 100;
            return {
              'metric.name': name,
              'min(value)': start,
              'p50(value)': start + (vitalSamples - 1) * 0.50,
              'p95(value)': start + (vitalSamples - 1) * 0.95,
              'p99(value)': start + (vitalSamples - 1) * 0.99,
              'max(value)': start + vitalSamples - 1,
            };
          }),
          meta: { accuracy: { confidence: vitals.map(() => ({
            'p50(value)': 'low', 'p95(value)': 'low', 'p99(value)': 'low',
          })) } },
        });
      }
      const visibleRows = options.sampledRawVitals ? 3 : vitalSamples;
      return response({ data: vitals.flatMap((name, nameIndex) => Array.from({ length: visibleRows }, (_, sampleIndex) => ({
        timestamp: '2026-12-25T10:00:04.000Z',
        'metric.name': name,
        'metric.type': 'distribution',
        'metric.unit': name === 'browser.web_vitals.cls' ? null : 'millisecond',
        value: (nameIndex + 1) * 100 + sampleIndex,
        trace: traceId,
        'sentry.release': RELEASE,
      }))) });
    }
    if (pathname.endsWith('/workflows/6545543/')) {
      if (options.legacyAlertRule) return new Response('not found', { status: 404 });
      return response({
        id: '6545543',
        enabled: true,
        detectorIds: [1234],
        lastTriggered: options.alertTriggeredAt ?? '2026-12-25T10:00:05.000Z',
        actionFilters: [{ actions: [{ type: 'email', status: 'active' }] }],
      });
    }
    if (pathname.endsWith('/detectors/1234/')) {
      return response({
        id: 1234,
        enabled: true,
        projectId: options.foreignAlertProject ? '456' : '321',
        workflowIds: ['6545543'],
        type: 'issue_stream',
      });
    }
    if (pathname.endsWith('/projects/dde-tj/nanoflow/')) {
      return response({ id: '321', slug: 'nanoflow' });
    }
    if (pathname.endsWith('/rules/6545543/') && options.legacyAlertRule) {
      return response({
        id: '6545543',
        status: 'enabled',
        lastTriggered: '2026-12-25T10:00:05.000Z',
        actions: [{ type: 'email', status: 'active' }],
      });
    }
    throw new Error(`Unexpected Sentry API request: ${url.toString()}`);
  });

  return {
    root,
    buildReceipt,
    outputReceipt,
    fetchImpl,
    overrides: {
      apiBaseUrl: 'https://us.sentry.test',
      token: 'synthetic-token-not-a-secret',
      org: 'dde-tj',
      project: 'nanoflow',
      release: RELEASE,
      dist: 'production',
      deployUrl: DEPLOY_URL,
      nonce: probeNonce,
      receiptPath: buildReceipt,
      outputPath: outputReceipt,
      pollMs: 1,
      timeoutMs: 1_000,
      fetchImpl,
      sleep: async () => undefined,
      requireCoreWebVitals: true,
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('verifySentryReleaseQuality', () => {
  it('verifies release attribution, source mapping, trace/log/metric correlation, drops, and alert dispatch', async () => {
    const fixture = createFixture();
    const receipt = await verifySentryReleaseQuality(fixture.overrides);

    expect(receipt).toMatchObject({
      status: 'pass',
      release: RELEASE,
      dist: 'production',
      attribution: { commitMatched: true, deployMatched: true, deployDate: new Date(DEPLOY_TIME).toISOString() },
      error: {
        level: 'fatal',
        mappedFrame: {
          filename: 'src/services/sentry-lazy-loader.service.ts',
          lineNo: 857,
        },
        tags: {
          operation: 'release.acceptance',
          surface: 'automation',
          errorCode: 'NANOFLOW_ACCEPTANCE',
        },
      },
      trace: {
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        root: { description: 'acceptance.release_probe', parentSpanId: null },
        child: { description: 'acceptance.child_span' },
        metric: { name: 'operation.expected_state_total', type: 'counter', unit: null },
        webVitalSummary: {
          minimumSamples: 20,
          lowConfidenceCoreMetrics: [],
          cohort: 'synthetic',
          metrics: {
            'browser.web_vitals.lcp': { samples: 20, sufficientSamples: true, p50: 109.5, p95: 118.05, p99: 118.81 },
          },
        },
      },
      droppedEvents: { unexpectedReasons: [], noParentSpanRatio: 0 },
      alert: { ruleId: '6545543', status: 'enabled', actionTypes: ['email'] },
    });
    expect(fs.existsSync(fixture.outputReceipt)).toBe(true);
  });

  it('requires the matching deployment to have a completion timestamp', async () => {
    const fixture = createFixture({ deployFinishedAt: null });
    await expect(verifySentryReleaseQuality(fixture.overrides))
      .rejects.toThrow(/Sentry release attribution/);
    expect(fs.existsSync(fixture.outputReceipt)).toBe(false);
  });

  it('does not accept an alert triggered before the deployment completed', async () => {
    const fixture = createFixture({ alertTriggeredAt: '2026-12-25T09:59:59.000Z' });
    await expect(verifySentryReleaseQuality(fixture.overrides))
      .rejects.toThrow(/Sentry alert dispatch/);
    expect(fs.existsSync(fixture.outputReceipt)).toBe(false);
  });

  it('refuses raw fingerprint evidence from another release', async () => {
    const fixture = createFixture({ rawEventRelease: 'nanoflow@foreign' });
    await expect(verifySentryReleaseQuality(fixture.overrides))
      .rejects.toThrow(/source-mapped synthetic error/i);
    expect(fs.existsSync(fixture.outputReceipt)).toBe(false);
  });

  it('uses the acceptance read credential for telemetry and the release credential for attribution', async () => {
    const fixture = createFixture();
    vi.stubEnv('SENTRY_AUTH_TOKEN', 'test-release-credential');
    vi.stubEnv('SENTRY_RELEASE_READ_TOKEN', 'test-read-credential');

    await expect(verifySentryReleaseQuality({ ...fixture.overrides, token: undefined }))
      .resolves.toMatchObject({ status: 'pass' });

    const requests = fixture.fetchImpl.mock.calls.map(([input, init]) => ({
      path: new URL(String(input)).pathname,
      authorization: new Headers(init?.headers).get('authorization'),
      method: init?.method ?? 'GET',
    }));
    const attribution = requests.filter(request => request.path.includes('/releases/'));
    const telemetry = requests.filter(request => !request.path.includes('/releases/'));
    expect(attribution).toHaveLength(3);
    expect(telemetry.length).toBeGreaterThan(3);
    expect(attribution.every(request => request.authorization === 'Bearer test-release-credential')).toBe(true);
    expect(telemetry.every(request => request.authorization === 'Bearer test-read-credential')).toBe(true);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });

  it('leaves the gate red when the configured telemetry credential is denied', async () => {
    const fixture = createFixture();
    vi.stubEnv('SENTRY_AUTH_TOKEN', 'test-release-credential');
    vi.stubEnv('SENTRY_RELEASE_READ_TOKEN', 'test-denied-read-credential');
    const eventReaders: Array<string | null> = [];
    const fetchImpl = async (input: URL | RequestInfo, init?: RequestInit) => {
      if (new URL(String(input)).searchParams.get('dataset') === 'errors') {
        eventReaders.push(new Headers(init?.headers).get('authorization'));
        return new Response('permission denied', { status: 403 });
      }
      return fixture.fetchImpl(input, init);
    };

    await expect(verifySentryReleaseQuality({ ...fixture.overrides, token: undefined, fetchImpl }))
      .rejects.toThrow(/error search returned HTTP 403/);
    expect(eventReaders).toEqual(['Bearer test-denied-read-credential']);
    expect(fs.existsSync(fixture.outputReceipt)).toBe(false);
  });

  it('correlates an untagged production log through the exact probe trace', async () => {
    const fixture = createFixture({ untaggedProbeLog: true });
    await expect(verifySentryReleaseQuality(fixture.overrides)).resolves.toMatchObject({
      status: 'pass',
      trace: { log: { traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', message: 'Expected state: retrying' } },
    });
  });

  it('ignores a different root span returned before the selected error trace', async () => {
    const fixture = createFixture({ foreignProbeFirst: true });
    await expect(verifySentryReleaseQuality(fixture.overrides)).resolves.toMatchObject({
      trace: { traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    });
  });

  it('rejects a probe log whose present release contradicts the selected error trace', async () => {
    const fixture = createFixture({ contradictoryProbeLog: true });
    await expect(verifySentryReleaseQuality(fixture.overrides))
      .rejects.toThrow(/root\/child span correlation/i);
    expect(fs.existsSync(fixture.outputReceipt)).toBe(false);
  });

  it('verifies sample coverage with server counts even when raw Web Vital rows are sampled', async () => {
    const fixture = createFixture({ sampledRawVitals: true });
    await expect(verifySentryReleaseQuality(fixture.overrides)).resolves.toMatchObject({
      trace: { webVitalSummary: { metrics: { 'browser.web_vitals.ttfb': {
        samples: 20,
        sufficientSamples: true,
        sampleCountConfidence: 'high',
        percentileConfidence: { p50: 'low', p95: 'low', p99: 'low' },
      } } } },
    });
  });

  it('fails closed when the aggregate sample count has low confidence', async () => {
    const fixture = createFixture({ vitalCountConfidence: 'low' });
    await expect(verifySentryReleaseQuality(fixture.overrides))
      .rejects.toThrow(/sample coverage is insufficient/i);
    expect(fs.existsSync(fixture.outputReceipt)).toBe(false);
  });

  it('rejects a triggered alert workflow bound to a different project', async () => {
    const fixture = createFixture({ foreignAlertProject: true });
    await expect(verifySentryReleaseQuality(fixture.overrides)).rejects.toThrow(/alert dispatch/i);
    expect(fs.existsSync(fixture.outputReceipt)).toBe(false);
  });

  it('uses the legacy project rule only when the alert workflow returns not found', async () => {
    const fixture = createFixture({ legacyAlertRule: true });
    await expect(verifySentryReleaseQuality(fixture.overrides)).resolves.toMatchObject({
      alert: { ruleId: '6545543', status: 'enabled', actionTypes: ['email'] },
    });
    const paths = fixture.fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname);
    expect(paths.indexOf('/api/0/organizations/dde-tj/workflows/6545543/')).toBeGreaterThan(-1);
    expect(paths.indexOf('/api/0/organizations/dde-tj/workflows/6545543/'))
      .toBeLessThan(paths.indexOf('/api/0/projects/dde-tj/nanoflow/rules/6545543/'));
  });

  it('fails closed when a core Web Vital has fewer samples than the release comparison threshold', async () => {
    const fixture = createFixture({ vitalSamples: 19 });
    await expect(verifySentryReleaseQuality(fixture.overrides))
      .rejects.toThrow(/sample coverage is insufficient.*require at least 20 samples each/i);
  });

  it('fails closed when a required core Web Vital is absent', async () => {
    const fixture = createFixture({ vitals: ['browser.web_vitals.lcp', 'browser.web_vitals.cls'] });
    await expect(verifySentryReleaseQuality(fixture.overrides))
      .rejects.toThrow(/Core Web Vitals metrics are missing.*browser\.web_vitals\.inp/);
  });

  it('requires the fingerprint from the current attempt of the same release', async () => {
    const stale = createFixture({ probeAttempt: '02', fingerprintAttempt: '01' });
    await expect(verifySentryReleaseQuality(stale.overrides))
      .rejects.toThrow(/source-mapped synthetic error timed out/i);

    const current = createFixture({ probeAttempt: '02', fingerprintAttempt: '02' });
    await expect(verifySentryReleaseQuality(current.overrides)).resolves.toMatchObject({ status: 'pass' });
  });

  it('normalizes API table results and refuses a missing build receipt', async () => {
    expect(columnsToRecords({ data: [{ event_id: 'a' }] })).toEqual([{ event_id: 'a' }]);
    expect(columnsToRecords({ results: [{ values: { event_id: 'b' } }] })).toEqual([{ event_id: 'b' }]);
    const fixture = createFixture();
    fs.unlinkSync(fixture.buildReceipt);
    await expect(verifySentryReleaseQuality(fixture.overrides))
      .rejects.toThrow(/build receipt is missing/i);
  });
  it('waits for Web Vitals registration and a quiet LCP window before ending observation', async () => {
    const probeWindow = window as Window & {
      __nanoflowLastLcpObservedAt?: number;
      __nanoflowWebVitalsReady?: boolean;
    };
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    let ready!: () => boolean;
    let releaseWait!: () => void;
    const click = vi.fn();
    const page = {
      waitForFunction: vi.fn((test: (quietMs: number) => boolean, quietMs: number) => {
        ready = () => test(quietMs);
        return new Promise<void>(resolve => { releaseWait = resolve; });
      }),
      locator: vi.fn(() => ({ click })),
    };
    try {
      const interaction = interactAfterLargestContentfulPaint(page);
      probeWindow.__nanoflowLastLcpObservedAt = 100;
      expect(ready()).toBe(false);
      probeWindow.__nanoflowWebVitalsReady = true;
      probeWindow.__nanoflowLastLcpObservedAt = 800;
      expect(ready()).toBe(false);
      expect(click).not.toHaveBeenCalled();
      clock.mockReturnValue(1_300);
      expect(ready()).toBe(true);
      releaseWait();
      await interaction;
      expect(click).toHaveBeenCalledOnce();
      page.waitForFunction.mockRejectedValueOnce(new Error('no LCP candidate'));
      await expect(interactAfterLargestContentfulPaint(page)).rejects.toThrow('no LCP candidate');
      expect(click).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
      delete probeWindow.__nanoflowWebVitalsReady;
      delete probeWindow.__nanoflowLastLcpObservedAt;
    }
  });

  it('wires attribution, private upload, deployment probes, verification, and receipts in deployment order', () => {
    const workflow = fs.readFileSync(
      path.join(repoRoot, '.github/workflows/deploy-cloudflare-pages.yml'), 'utf8',
    );
    const uploadStart = workflow.indexOf('- name: Upload private Sentry source maps and release metadata');
    const deployStart = workflow.indexOf('- name: Deploy to Cloudflare Pages', uploadStart);
    const verifyStart = workflow.indexOf('- name: Verify deployed JavaScript asset integrity', deployStart);
    const recordStart = workflow.indexOf('- name: Record Sentry deploy', verifyStart);
    const probeStart = workflow.indexOf('- name: Run Sentry production release probe', recordStart);
    const qualityStart = workflow.indexOf('- name: Verify Sentry release quality', probeStart);
    const artifactStart = workflow.indexOf('- name: Upload Sentry release quality receipt', qualityStart);
    const uploadBlock = workflow.slice(uploadStart, deployStart);
    const recordBlock = workflow.slice(recordStart, probeStart);
    const qualityBlock = workflow.slice(qualityStart, artifactStart);

    expect(qualityBlock).toContain('SENTRY_RELEASE_READ_TOKEN: ${{ secrets.SENTRY_RELEASE_READ_TOKEN }}');
    expect(workflow.slice(0, qualityStart)).not.toContain('SENTRY_RELEASE_READ_TOKEN');
    expect(workflow.slice(artifactStart)).not.toContain('SENTRY_RELEASE_READ_TOKEN');

    expect(uploadBlock.indexOf('sentry:release:new'))
      .toBeLessThan(uploadBlock.indexOf('sentry:release:set-commits:local'));
    expect(uploadBlock.indexOf('sentry:release:set-commits:local'))
      .toBeLessThan(uploadBlock.indexOf('sentry:sourcemaps:upload'));
    expect([deployStart, verifyStart, recordStart, probeStart, qualityStart, artifactStart]
      .every(index => index >= 0)).toBe(true);
    expect(deployStart).toBeLessThan(verifyStart);
    expect(verifyStart).toBeLessThan(recordStart);
    expect(recordStart).toBeLessThan(probeStart);
    expect(probeStart).toBeLessThan(qualityStart);
    expect(qualityStart).toBeLessThan(artifactStart);
    expect(recordBlock.indexOf('sentry:release:deploy'))
      .toBeLessThan(recordBlock.indexOf('sentry:release:finalize'));
    expect(workflow).toContain('npx playwright install --with-deps chromium');
    const edgeStart = workflow.indexOf('- name: Wait for edge health', deployStart);
    const edgeBlock = workflow.slice(edgeStart, verifyStart);
    const probeBlock = workflow.slice(probeStart, qualityStart);
    expect(edgeBlock).toContain('canonical_origin="${CANONICAL_PRODUCTION_ORIGIN%/}"');
    expect(edgeBlock).toContain('origins+=("$canonical_origin")');
    expect(probeBlock).toContain("env.DEPLOYMENT_TARGET == 'production' && env.CANONICAL_PRODUCTION_ORIGIN || steps.deploy.outputs.deploy_url");
    expect(workflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
    expect(workflow.split('\n').filter(line => line.trim().startsWith('runs-on:')))
      .toEqual(['    runs-on: ubuntu-24.04', '    runs-on: ubuntu-24.04']);
    const mainSource = fs.readFileSync(path.join(repoRoot, 'main.ts'), 'utf8');
    expect(mainSource.indexOf('const INITIAL_SENTRY_RELEASE_PROBE'))
      .toBeLessThan(mainSource.indexOf('bootstrapApplication(AppComponent'));
    expect(mainSource).toContain('startupReporter.runReleaseAcceptanceProbeFromLocation(INITIAL_SENTRY_RELEASE_PROBE)');
    expect(mainSource.indexOf("new Event('nanoflow:web-vitals-ready')"))
      .toBeGreaterThan(mainSource.indexOf('webVitals.init();'));
    expect(workflow).toContain('scripts/smoke/sentry-release-acceptance.cjs');
    expect(probeBlock).toContain('--samples 20');
    expect(probeBlock).toContain('id: sentry_probe');
    expect(probeBlock).toContain('nonce="${GITHUB_SHA:0:16}0${GITHUB_RUN_ATTEMPT}"');
    expect(qualityBlock).toContain('SENTRY_ACCEPTANCE_NONCE: ${{ steps.sentry_probe.outputs.nonce }}');
    expect(workflow).toContain("SENTRY_REQUIRE_CORE_WEB_VITALS: 'true'");
    expect(workflow).toContain("SENTRY_MIN_WEB_VITAL_SAMPLES: '20'");
    expect(workflow).toContain('sentry-release-quality-production-${{ github.sha }}');
  });

});
