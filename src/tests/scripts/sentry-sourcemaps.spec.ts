import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const { prepareSentrySourcemaps } = createRequire(import.meta.url)('../../../scripts/ci/prepare-sentry-sourcemaps.cjs');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-sentry-map-'));
  roots.push(root);
  const browser = path.join(root, 'dist/browser');
  fs.mkdirSync(browser, { recursive: true });
  fs.writeFileSync(path.join(browser, 'main-ABC123.js'), 'console.log(1);');
  fs.writeFileSync(path.join(browser, 'main-ABC123.js.map'), JSON.stringify({ version: 3, sources: ['main.ts'], mappings: 'AAAA' }));
  fs.writeFileSync(path.join(browser, 'ngsw.json'), '{}');
  return { root, browser };
}
describe('private Sentry sourcemap staging', () => {
  it('gates production on a DSN and a step-scoped private release upload before deployment', () => {
    const workflow = fs.readFileSync(path.resolve('.github/workflows/deploy-cloudflare-pages.yml'), 'utf8');
    expect(workflow).toContain('NG_APP_SENTRY_DSN is required for monitored production deployment');
    expect(workflow).toContain('scripts: true, styles: false, vendor: true, hidden: true');
    expect(workflow).toContain('SENTRY_ORG: dde-tj');
    expect(workflow).toContain('SENTRY_PROJECT: nanoflow');
    expect(workflow).toContain('npm run sentry:sourcemaps:upload -- --validate --wait');
    const upload = workflow.indexOf('- name: Upload private Sentry sourcemaps before deployment');
    const guard = workflow.indexOf('- name: Assert sourcemaps are not deployed');
    const deploy = workflow.indexOf('- name: Deploy to Cloudflare Pages');
    expect(upload).toBeGreaterThan(0);
    expect(guard).toBeGreaterThan(upload);
    expect(deploy).toBeGreaterThan(guard);
    expect(workflow.slice(0, upload)).not.toContain('SENTRY_AUTH_TOKEN:');
    expect(workflow.slice(workflow.indexOf('- name: Run deployment quality guards'))).not.toContain('SENTRY_AUTH_TOKEN:');
  });
  it('preserves runtime and service worker bytes while removing public maps', () => {
    const { root, browser } = fixture();
    const before = fs.readFileSync(path.join(browser, 'main-ABC123.js'));
    const result = prepareSentrySourcemaps(root);
    expect(result.scripts).toBe(1);
    expect(fs.readFileSync(path.join(browser, 'main-ABC123.js'))).toEqual(before);
    expect(fs.readFileSync(path.join(browser, 'ngsw.json'), 'utf8')).toBe('{}');
    expect(fs.existsSync(path.join(browser, 'main-ABC123.js.map'))).toBe(false);
    expect(fs.readFileSync(path.join(result.staging, 'main-ABC123.js'))).toEqual(before);
    expect(fs.existsSync(path.join(result.staging, 'main-ABC123.js.map'))).toBe(true);
  });
  it('fails closed before removing any map when a lazy chunk map is missing', () => {
    const { root, browser } = fixture();
    fs.writeFileSync(path.join(browser, 'chunk-DEF123.js'), 'export {};');
    expect(() => prepareSentrySourcemaps(root)).toThrow();
    expect(fs.existsSync(path.join(browser, 'main-ABC123.js.map'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'tmp/sentry-sourcemaps'))).toBe(false);
  });
  it('rejects publicly referenced maps and refuses stale staging reuse', () => {
    const { root, browser } = fixture();
    fs.appendFileSync(path.join(browser, 'main-ABC123.js'), '//# sourceMappingURL=main-ABC123.js.map');
    expect(() => prepareSentrySourcemaps(root)).toThrow('sentry-map-not-hidden');
    fs.writeFileSync(path.join(browser, 'main-ABC123.js'), 'console.log(1);');
    fs.mkdirSync(path.join(root, 'tmp/sentry-sourcemaps'), { recursive: true });
    expect(() => prepareSentrySourcemaps(root)).toThrow('sentry-map-unsafe-path');
  });
});
