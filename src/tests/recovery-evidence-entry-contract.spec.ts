import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const entryDir = path.join(root, 'src', 'recovery-evidence');

function read(relativePath: string): string {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function readAllEntrySources(): string {
  return ['main.ts', 'retry-queue-evidence-entry.ts', 'retry-queue-evidence-auth.ts', 'retry-queue-evidence-download.ts']
    .map(file => fs.readFileSync(path.join(entryDir, file), 'utf8'))
    .join('\n');
}

describe('recovery evidence static entry contract', () => {
  it('keeps the template outside index/main/Angular and injects the verified Supabase origin at build time', () => {
    const html = read('src/recovery-evidence/recovery-evidence.html');

    expect(html).toContain('__NANOFLOW_SUPABASE_CONNECT_SRC__');
    expect(html).toContain('__NANOFLOW_RECOVERY_AUTH_BOOTSTRAP_SCRIPT_URL__');
    expect(html).toContain('__NANOFLOW_RECOVERY_EVIDENCE_SCRIPT_URL__');
    expect(html).not.toContain('/assets/auth-canonical-storage-bootstrap-v1.js');
    expect(html).not.toContain('/assets/recovery-evidence-v1.js');
    expect(html).toContain("script-src 'self'");
    expect(html).toContain('width=device-width, initial-scale=1');
    expect(html).not.toContain('user-scalable=no');
    expect(html).not.toContain('frame-ancestors');
    expect(html).toContain("style-src 'unsafe-inline'");
    expect(html).not.toContain('app-root');
    expect(html).not.toContain('index.html');
    expect(html).not.toContain('startSessionPrewarm');
    expect(html).not.toContain('provideServiceWorker');
    expect(html).not.toContain('serviceWorker');
  });

  it('imports only pure recovery modules and reuses the existing read-only helpers', () => {
    const sources = readAllEntrySources();

    expect(sources).toContain('readRetryQueueRawEvidence');
    expect(sources).toContain('peekBundle');
    expect(sources).toContain('resolvePersistedSessionRecord');
    expect(sources).toContain('/auth/v1/user');
    expect(sources).toContain("redirect: 'error'");
    expect(sources).toContain('expectedSupabaseUrl');
    expect(sources).toContain('isCurrent');
    expect(sources).not.toContain('@angular/');
    expect(sources).not.toContain('AuthService');
    expect(sources).not.toContain('RetryQueueService');
    expect(sources).not.toContain('SimpleSyncService');
    expect(sources).not.toContain('bootstrapApplication');
    expect(sources).not.toContain('provideServiceWorker');
    expect(sources).not.toContain('app.routes');
  });

  it('contains no business or auth storage writes in the entry sources', () => {
    const sources = readAllEntrySources();
    expect(sources).not.toContain('localStorage.setItem');
    expect(sources).not.toContain('localStorage.removeItem');
    expect(sources).not.toContain('sessionStorage');
    expect(sources).not.toContain('indexedDB.open');
  });

  it('wires the generated bundle and HTML into build/start after config generation', () => {
    const packageJson = JSON.parse(read('package.json')) as { scripts?: Record<string, string> };
    expect(packageJson.scripts?.['build:recovery-evidence']).toBe('node scripts/build-recovery-evidence-entry.cjs');
    expect(packageJson.scripts?.build).toContain('npm run config && npm run build:recovery-evidence &&');
    expect(packageJson.scripts?.start).toContain('npm run config && npm run build:recovery-evidence &&');

    const buildScript = read('scripts/build-recovery-evidence-entry.cjs');
    expect(buildScript).toContain('esbuild.buildSync');
    expect(buildScript).toContain("createHash('sha256')");
    expect(buildScript).toContain('recovery-evidence-${fingerprint}.js');
    expect(buildScript).toContain('auth-canonical-storage-bootstrap-${authBootstrapFingerprint}.js');
    expect(buildScript).toContain('/recovery-assets/');
    expect(buildScript).toContain('recovery-evidence.html');
    expect(buildScript).toContain('__NANOFLOW_SUPABASE_CONNECT_SRC__');
    expect(buildScript).toContain('__NANOFLOW_RECOVERY_EVIDENCE_SCRIPT_URL__');
    expect(buildScript).toContain('__NANOFLOW_RECOVERY_AUTH_BOOTSTRAP_SCRIPT_URL__');
    expect(buildScript).not.toContain('recovery-evidence-v1.js');
  });

  it('keeps generated artifacts out of the source tree', () => {
    const gitignore = read('.gitignore');
    expect(gitignore).toContain('/public/recovery-evidence.html');
    expect(gitignore).toContain('/public/assets/recovery-evidence-*.js');
    expect(gitignore).toContain('/public/assets/recovery-evidence-*.js.map');
    expect(gitignore).toContain('/public/recovery-assets/*');
    expect(gitignore).not.toContain('/public/assets/recovery-evidence-v1.js');
  });

  it('documents the stand-alone preview and explicit exception', () => {
    const docs = read('docs/development-demo-coverage.md');
    expect(docs).toContain('/recovery-evidence.html?preview=fixture&state=before');
    expect(docs).toContain('/recovery-evidence.html?preview=fixture&state=result');
    expect(docs).toContain('非 Angular');

    const contract = JSON.parse(read('scripts/contracts/demo-preview-contract.json')) as {
      exceptions?: Record<string, string>;
    };
    expect(contract.exceptions?.['recovery-evidence-entry']).toContain('Non-Angular');
  });
});
describe('recovery evidence response headers', () => {
  it('keeps normalized recovery URLs uncached and denies framing with one global policy', () => {
    const headers = read('public/_headers');
    expect(headers).toMatch(/\/recovery-evidence\.html\n  Cache-Control: no-store/);
    expect(headers).toMatch(/\/recovery-evidence\n  Cache-Control: no-store/);
    expect(headers).toMatch(/\/recovery-assets\/\*\.js\n  Cache-Control: public, max-age=31536000, immutable/);
    expect(headers).not.toMatch(/\/assets\/recovery-evidence/);
    expect(headers).toMatch(/\/\*\n(?:.*\n)*  X-Frame-Options: DENY/);
    expect(headers).not.toContain('X-Frame-Options: SAMEORIGIN');
  });
});