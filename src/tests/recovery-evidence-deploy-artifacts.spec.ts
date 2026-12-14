import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { digest16, validateRecoveryEvidenceArtifacts } = require('../../scripts/lib/recovery-evidence-artifacts.cjs') as {
  digest16(bytes: Buffer): string;
  validateRecoveryEvidenceArtifacts(input: {
    headersText: string;
    recoveryHtml: string;
    files: Map<string, Buffer>;
  }): { ok: boolean; errors: string[] };
};

function fixture() {
  const recoveryBytes = Buffer.from('recovery-entry');
  const authBytes = Buffer.from('auth-bootstrap');
  const recoveryUrl = `/recovery-assets/recovery-evidence-${digest16(recoveryBytes)}.js`;
  const authUrl = `/recovery-assets/auth-canonical-storage-bootstrap-${digest16(authBytes)}.js`;
  const headersText = [
    '/*',
    '  X-Frame-Options: DENY',
    '',
    '/assets/*',
    '  Cache-Control: public, max-age=86400, must-revalidate',
    '',
    '/recovery-assets/*.js',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
  ].join('\n');
  const recoveryHtml = `<script src="${authUrl}"></script><script type="module" src="${recoveryUrl}"></script>`;
  return {
    headersText,
    recoveryHtml,
    files: new Map([
      [authUrl, authBytes],
      [recoveryUrl, recoveryBytes],
    ]),
    authUrl,
    recoveryUrl,
  };
}

describe('recovery evidence deploy artifact fence', () => {
  it('accepts only referenced, hash-matching dedicated assets and non-overlapping headers', () => {
    const input = fixture();
    expect(validateRecoveryEvidenceArtifacts(input)).toEqual({ ok: true, errors: [] });
  });

  it('rejects a missing referenced asset', () => {
    const input = fixture();
    input.files.delete(input.recoveryUrl);
    expect(validateRecoveryEvidenceArtifacts(input).errors).toContain(`recovery-assets-missing:${input.recoveryUrl}`);
  });

  it('rejects a hash mismatch', () => {
    const input = fixture();
    input.files.set(input.recoveryUrl, Buffer.from('tampered'));
    expect(validateRecoveryEvidenceArtifacts(input).errors).toContain(`recovery-assets-hash-mismatch:${input.recoveryUrl}`);
  });

  it('accepts valid historical fingerprint files but rejects unowned or mismatched residue', () => {
    const input = fixture();
    const historical = Buffer.from('historical-recovery-entry');
    input.files.set(`/recovery-assets/recovery-evidence-${digest16(historical)}.js`, historical);
    expect(validateRecoveryEvidenceArtifacts(input).ok).toBe(true);

    input.files.set('/recovery-assets/unowned.js', Buffer.from('unowned'));
    expect(validateRecoveryEvidenceArtifacts(input).errors).toContain(
      'recovery-assets-unowned-file:/recovery-assets/unowned.js',
    );
    input.files.delete('/recovery-assets/unowned.js');
    input.files.set(input.recoveryUrl, Buffer.from('tampered'));
    expect(validateRecoveryEvidenceArtifacts(input).errors).toContain(
      `recovery-assets-hash-mismatch:${input.recoveryUrl}`,
    );
  });

  it('rejects any matching wildcard that adds a second cache-control policy', () => {
    const input = fixture();
    input.headersText += '\n/*\n  Cache-Control: no-store\n';
    const errors = validateRecoveryEvidenceArtifacts(input).errors;
    expect(errors).toContain(`recovery-assets-header-conflict:${input.recoveryUrl}`);
    expect(errors).toContain(`recovery-assets-header-conflict:${input.authUrl}`);
  });

  it('rejects a broader recovery wildcard and duplicate cache-control lines', () => {
    const input = fixture();
    input.headersText += '\n/recovery-*\n  Cache-Control: public, max-age=86400, must-revalidate\n';
    expect(validateRecoveryEvidenceArtifacts(input).errors).toContain(
      `recovery-assets-header-conflict:${input.recoveryUrl}`,
    );

    const duplicate = fixture();
    duplicate.headersText = duplicate.headersText.replace(
      '/recovery-assets/*.js\n  Cache-Control: public, max-age=31536000, immutable',
      '/recovery-assets/*.js\n  Cache-Control: public, max-age=31536000, immutable\n  Cache-Control: public, max-age=31536000, immutable',
    );
    expect(validateRecoveryEvidenceArtifacts(duplicate).errors).toContain(
      `recovery-assets-header-conflict:${duplicate.recoveryUrl}`,
    );
  });

  it('rejects stable recovery script references and conflicting cache headers', () => {
    const input = fixture();
    input.recoveryHtml = input.recoveryHtml.replace(input.authUrl, '/assets/auth-canonical-storage-bootstrap-v1.js');
    input.headersText = input.headersText.replace(
      '/recovery-assets/*.js\n  Cache-Control: public, max-age=31536000, immutable',
      '/recovery-assets/*.js\n  Cache-Control: no-store',
    );
    const errors = validateRecoveryEvidenceArtifacts(input).errors;
    expect(errors).toContain('recovery-evidence-stable-auth-script');
    expect(errors).toContain('recovery-assets-header-invalid');
  });
});
