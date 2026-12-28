#!/usr/bin/env node
'use strict';

const { chromium } = require('@playwright/test');
const { isDeployedSmokeOrigin } = require('./deployed-smoke-origin.cjs');

function readArg(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return '';
  return process.argv[index + 1] || '';
}

function normalizeProxyServer(server) {
  return server ? server.replace(/^socks5h:/i, 'socks5:') : undefined;
}

function proxyOptions() {
  const server = normalizeProxyServer(
    process.env.PLAYWRIGHT_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY
      || process.env.ALL_PROXY || process.env.https_proxy || process.env.http_proxy || process.env.all_proxy,
  );
  if (!server) return undefined;
  const bypass = process.env.NO_PROXY || process.env.no_proxy;
  return { server, ...(bypass ? { bypass } : {}) };
}

async function interactAfterLargestContentfulPaint(page) {
  // Chromium stops recording LCP candidates at the first user input.
  await page.waitForFunction(quietMs => window.__nanoflowWebVitalsReady === true
    && Number.isFinite(window.__nanoflowLastLcpObservedAt)
    && performance.now() - window.__nanoflowLastLcpObservedAt >= quietMs, 500, { timeout: 15_000 });
  await page.locator('body').click({ position: { x: 12, y: 12 } });
}

async function main() {
  const origin = readArg('origin').replace(/\/$/, '');
  const nonce = readArg('nonce').trim().toLowerCase();
  if (!isDeployedSmokeOrigin(origin)) throw new Error('--origin must be an http(s) deployed origin');
  if (!/^[a-f0-9]{16,32}$/.test(nonce)) throw new Error('--nonce must be 16-32 hexadecimal characters');
  const requestedSamples = Number(readArg('samples') || '1');
  if (!Number.isSafeInteger(requestedSamples) || requestedSamples < 1 || requestedSamples > 50) {
    throw new Error('--samples must be an integer between 1 and 50');
  }

  const browser = await chromium.launch(proxyOptions() ? { proxy: proxyOptions() } : undefined);
  try {
    const context = await browser.newContext({ serviceWorkers: 'allow' });
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.__nanoflowSentryProbeBootstrap = false;
      window.__nanoflowSentryProbeCaptured = false;
      window.__nanoflowWebVitalsReady = false;
      window.__nanoflowLastLcpObservedAt = null;
      window.addEventListener('nanoflow:web-vitals-ready', () => {
        window.__nanoflowWebVitalsReady = true;
      }, { once: true });
      const observer = new PerformanceObserver(list => {
        if (list.getEntries().some(entry => entry.startTime > 0)) {
          window.__nanoflowLastLcpObservedAt = performance.now();
        }
      });
      observer.observe({ type: 'largest-contentful-paint', buffered: true });
      window.addEventListener('nanoflow:bootstrap-complete', () => {
        window.__nanoflowSentryProbeBootstrap = true;
      }, { once: true });
    });
    let strippedSearch = '';
    for (let sampleIndex = 0; sampleIndex < requestedSamples; sampleIndex += 1) {
      const query = sampleIndex === 0
        ? `?nanoflow_sentry_error_probe=${nonce}&nanoflow_sentry_trace_probe=1`
        : '';
      const url = `${origin}/${query}#/projects`;
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      if (!response || response.status() !== 200) {
        throw new Error(`Release acceptance page returned ${response?.status() ?? 'no response'}`);
      }
      await page.waitForFunction(() => window.__nanoflowSentryProbeBootstrap === true, null, { timeout: 45_000 });
      if (sampleIndex === 0) {
        await page.waitForFunction(() => window.__nanoflowSentryProbeCaptured === true, null, { timeout: 60_000 });
      }
      await interactAfterLargestContentfulPaint(page);
      await page.evaluate(() => {
        const shift = document.createElement('div');
        shift.setAttribute('aria-hidden', 'true');
        shift.style.cssText = 'height:240px;width:100%;display:block';
        document.body.prepend(shift);
      });
      await page.waitForTimeout(sampleIndex === 0 ? 3_500 : 3_000);
      if (sampleIndex === 0) {
        strippedSearch = await page.evaluate(() => window.location.search);
        if (strippedSearch.includes('nanoflow_sentry_')) {
          throw new Error(`Release probe query was not stripped: ${strippedSearch}`);
        }
        await page.screenshot({ path: '.tmp/sentry-release-acceptance.png' }).catch(() => undefined);
      }
      // A same-document hash navigation is not a new page-view sample. Leaving
      // the document also flushes CLS/INP Web Vitals before the next sample.
      await page.goto('about:blank');
      await page.waitForTimeout(1_000);
    }
    console.log(JSON.stringify({
      status: 'pass',
      origin,
      nonce,
      samples: requestedSamples,
      probes: ['error', 'linked-cause', 'root-span', 'child-span', 'expected-state-log', 'metric', 'web-vitals'],
      strippedQuery: true,
      finalSearch: strippedSearch,
    }));
  } finally {
    await browser.close();
  }
}

module.exports = { interactAfterLargestContentfulPaint };

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  });
}
