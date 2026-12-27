import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  RECOVERY_EVIDENCE_SCRIPT_PLACEHOLDER,
  RECOVERY_AUTH_BOOTSTRAP_SCRIPT_PLACEHOLDER,
  buildRecoveryEvidence,
} = require('../../scripts/build-recovery-evidence-entry.cjs') as {
  RECOVERY_EVIDENCE_SCRIPT_PLACEHOLDER: string;
  RECOVERY_AUTH_BOOTSTRAP_SCRIPT_PLACEHOLDER: string;
  buildRecoveryEvidence(options: { root: string; publicDir?: string }): {
    htmlOutfile: string;
    jsOutfile: string;
    scriptUrl: string;
    fingerprint: string;
    authBootstrapOutfile: string;
    authBootstrapScriptUrl: string;
    authBootstrapFingerprint: string;
  };
};
const { validateRecoveryEvidenceArtifacts } = require('../../scripts/lib/recovery-evidence-artifacts.cjs') as {
  validateRecoveryEvidenceArtifacts(input: {
    headersText: string;
    recoveryHtml: string;
    files: Map<string, Buffer>;
  }): { ok: boolean; errors: string[] };
};

const temporaryRoots: string[] = [];

function writeFixture(root: string, entrySource: string): void {
  const environmentDir = path.join(root, 'src', 'environments');
  const entryDir = path.join(root, 'src', 'recovery-evidence');
  const publicAssetsDir = path.join(root, 'public', 'assets');
  fs.mkdirSync(environmentDir, { recursive: true });
  fs.mkdirSync(entryDir, { recursive: true });
  fs.mkdirSync(publicAssetsDir, { recursive: true });
  fs.writeFileSync(
    path.join(publicAssetsDir, 'auth-canonical-storage-bootstrap-v1.js'),
    "console.log('auth bootstrap');\n",
    'utf8',
  );
  fs.writeFileSync(
    path.join(environmentDir, 'environment.ts'),
    "export const environment = { supabaseUrl: 'https://example.supabase.co' };\n",
    'utf8',
  );
  fs.writeFileSync(path.join(entryDir, 'main.ts'), entrySource, 'utf8');
  fs.writeFileSync(
    path.join(entryDir, 'recovery-evidence.html'),
    `<!doctype html><meta http-equiv="Content-Security-Policy" content="connect-src 'self' __NANOFLOW_SUPABASE_CONNECT_SRC__"><script src="${RECOVERY_AUTH_BOOTSTRAP_SCRIPT_PLACEHOLDER}"></script><script type="module" src="${RECOVERY_EVIDENCE_SCRIPT_PLACEHOLDER}"></script>`,
    'utf8',
  );
}

function createFixtureRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-recovery-evidence-'));
  temporaryRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('recovery evidence fingerprinted build', () => {
  it('derives the asset URL from exact bundle bytes and never rewrites the same URL for changed code', () => {
    const root = createFixtureRoot();
    writeFixture(root, "console.log('first recovery entry');\n");

    const first = buildRecoveryEvidence({ root });
    const firstBytes = fs.readFileSync(first.jsOutfile);
    const firstDigest = crypto.createHash('sha256').update(firstBytes).digest('hex');
    expect(first.fingerprint).toBe(firstDigest.slice(0, 16));
    expect(path.basename(first.jsOutfile)).toBe(`recovery-evidence-${first.fingerprint}.js`);
    expect(first.scriptUrl).toBe(`/recovery-assets/recovery-evidence-${first.fingerprint}.js`);
    expect(first.authBootstrapScriptUrl).toBe(
      `/recovery-assets/auth-canonical-storage-bootstrap-${first.authBootstrapFingerprint}.js`,
    );
    expect(first.authBootstrapFingerprint).toBe(
      crypto.createHash('sha256').update(fs.readFileSync(first.authBootstrapOutfile)).digest('hex').slice(0, 16),
    );

    const firstHtml = fs.readFileSync(first.htmlOutfile, 'utf8');
    expect(firstHtml).toContain(`<script type="module" src="${first.scriptUrl}"></script>`);
    expect(firstHtml).toContain(`<script src="${first.authBootstrapScriptUrl}"></script>`);
    expect(firstHtml).not.toContain(RECOVERY_EVIDENCE_SCRIPT_PLACEHOLDER);
    expect(firstHtml).not.toContain(RECOVERY_AUTH_BOOTSTRAP_SCRIPT_PLACEHOLDER);
    expect(firstHtml).not.toContain('__NANOFLOW_SUPABASE_CONNECT_SRC__');
    expect(firstHtml).toContain("connect-src 'self' https://example.supabase.co");

    const repeated = buildRecoveryEvidence({ root });
    expect(repeated.scriptUrl).toBe(first.scriptUrl);
    expect(repeated.fingerprint).toBe(first.fingerprint);
    expect(repeated.authBootstrapScriptUrl).toBe(first.authBootstrapScriptUrl);

    writeFixture(root, "console.log('second recovery entry');\n");
    fs.writeFileSync(
      path.join(root, 'public', 'assets', 'auth-canonical-storage-bootstrap-v1.js'),
      "console.log('changed auth bootstrap');\n",
      'utf8',
    );
    const changed = buildRecoveryEvidence({ root });
    expect(changed.scriptUrl).not.toBe(first.scriptUrl);
    expect(changed.fingerprint).not.toBe(first.fingerprint);
    expect(changed.authBootstrapScriptUrl).not.toBe(first.authBootstrapScriptUrl);
    expect(fs.readFileSync(changed.htmlOutfile, 'utf8')).toContain(`src="${changed.scriptUrl}"`);
    expect(fs.existsSync(first.jsOutfile)).toBe(true);

    const recoveryAssetsDir = path.join(root, 'public', 'recovery-assets');
    const files = new Map<string, Buffer>(
      fs.readdirSync(recoveryAssetsDir)
        .map((name) => [`/recovery-assets/${name}`, fs.readFileSync(path.join(recoveryAssetsDir, name))] as [string, Buffer]),
    );
    const validation = validateRecoveryEvidenceArtifacts({
      headersText: '/recovery-assets/*.js\n  Cache-Control: public, max-age=31536000, immutable\n',
      recoveryHtml: fs.readFileSync(changed.htmlOutfile, 'utf8'),
      files,
    });
    expect(validation).toEqual({ ok: true, errors: [] });
    expect(files.has(first.scriptUrl)).toBe(true);
    expect(files.has(first.authBootstrapScriptUrl)).toBe(true);
  }, 15_000);
});
