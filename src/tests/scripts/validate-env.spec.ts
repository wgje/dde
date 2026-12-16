import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(__dirname, '../../..');
const fixtureKey = 'sb_publishable_testkeyforbrowserbuild_12345678';
const tempRoots: string[] = [];

function makeValidateEnvFixture(): { root: string; script: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-env-credential-fence-'));
  tempRoots.push(root);
  const scripts = path.join(root, 'scripts');
  const lib = path.join(scripts, 'lib');
  fs.mkdirSync(lib, { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'scripts/validate-env.cjs'), path.join(scripts, 'validate-env.cjs'));
  fs.copyFileSync(
    path.join(repoRoot, 'scripts/lib/supabase-browser-key-safety.cjs'),
    path.join(lib, 'supabase-browser-key-safety.cjs'),
  );
  fs.copyFileSync(
    path.join(repoRoot, 'scripts/lib/cloudflare-origin-gate-env.cjs'),
    path.join(lib, 'cloudflare-origin-gate-env.cjs'),
  );
  return { root, script: path.join(scripts, 'validate-env.cjs') };
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function base64Url(value: string | Uint8Array): string {
  return Buffer.from(value).toString('base64url');
}

function legacyJwt(
  payload: object | string,
  signature: string | Uint8Array = new Uint8Array(32),
): string {
  const payloadSource = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return [
    base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
    base64Url(payloadSource),
    base64Url(signature),
  ].join('.');
}

function runValidateEnv(
  overrides: Record<string, string>,
  args: string[] = ['--production'],
) {
  const fixture = makeValidateEnvFixture();
  return spawnSync(process.execPath, [fixture.script, ...args], {
    cwd: fixture.root,
    env: {
      ...process.env,
      NODE_PATH: path.join(repoRoot, 'node_modules'),
      NG_APP_SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
      NG_APP_SUPABASE_ANON_KEY: '',
      NG_APP_SENTRY_ENVIRONMENT: 'production',
      NG_APP_DEPLOYMENT_TARGET: 'production',
      NG_APP_SUPABASE_PROJECT_ALIAS: 'production',
      NG_APP_ORIGIN_GATE_MODE: '',
      NG_APP_READ_ONLY_PREVIEW: '',
      NG_APP_CANONICAL_ORIGIN: '',
      NG_APP_DEV_AUTO_LOGIN_EMAIL: '',
      NG_APP_DEV_AUTO_LOGIN_PASSWORD: '',
      ...overrides,
    },
    encoding: 'utf-8',
  });
}

function runValidateEnvWithLocal(
  overrides: Record<string, string>,
  localValues: Record<string, string> | string,
) {
  const fixture = makeValidateEnvFixture();
  const localSource = typeof localValues === 'string'
    ? localValues
    : `${Object.entries(localValues).map(([name, value]) => `${name}=${value}`).join('\n')}\n`;
  fs.writeFileSync(
    path.join(fixture.root, '.env.local'),
    localSource,
    'utf8',
  );
  return spawnSync(process.execPath, [fixture.script, '--production'], {
    cwd: fixture.root,
    env: {
      ...process.env,
      NODE_PATH: path.join(repoRoot, 'node_modules'),
      NG_APP_DEV_AUTO_LOGIN_EMAIL: '',
      NG_APP_DEV_AUTO_LOGIN_PASSWORD: '',
      ...overrides,
    },
    encoding: 'utf8',
  });
}

describe('validate-env Supabase API key validation', () => {
  it('requires non-local deployment identity for production builds', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
      NG_APP_SENTRY_ENVIRONMENT: '',
      NG_APP_DEPLOYMENT_TARGET: '',
      NG_APP_SUPABASE_PROJECT_ALIAS: '',
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('NG_APP_SENTRY_ENVIRONMENT');
    expect(result.stdout).toContain('NG_APP_DEPLOYMENT_TARGET');
    expect(result.stdout).toContain('NG_APP_SUPABASE_PROJECT_ALIAS');
  }, 10_000);

  it('rejects local fallback identities for production builds', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
      NG_APP_SENTRY_ENVIRONMENT: 'development',
      NG_APP_DEPLOYMENT_TARGET: 'local',
      NG_APP_SUPABASE_PROJECT_ALIAS: 'local',
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('不能使用本地回退值');
  }, 10_000);

  it('accepts Supabase publishable keys for production browser builds', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('环境变量验证通过');
  }, 10_000);

  it('accepts a shared-fence-valid self-host HTTPS URL in production', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_URL: 'HTTPS://CUSTOM.EXAMPLE',
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('环境变量验证通过');
  }, 10_000);

  it('rejects a non-loopback HTTP URL for production browser builds', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_URL: 'http://api.example.com',
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Supabase URL 格式异常');
  }, 10_000);

  it('allows loopback HTTP URLs during development validation', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_URL: 'http://localhost:54321',
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
    }, []);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('Supabase URL 格式异常');
  }, 10_000);

  it('rejects Supabase secret keys for production browser builds', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_ANON_KEY: 'sb_' + 'secret_do_not_ship_this_key_in_a_browser_bundle_1234567890',
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('不能使用 Supabase secret key');
  }, 10_000);

  it.each([
    'sb_publishable_testkeyforbrowserbuil_12345678',
    'sb_publishable_testkeyforbrowserbuild_1234567',
    'sb_publishable_testkeyforbrowserbuild_123456789',
  ])('rejects publishable-key shape near miss %s', invalidKey => {
    const result = runValidateEnv({ NG_APP_SUPABASE_ANON_KEY: invalidKey });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Supabase publishable key 格式异常');
  }, 10_000);

  it('rejects a canonical JWT with a non-anon role', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_ANON_KEY: legacyJwt({
        iss: 'supabase',
        role: 'authenticated',
        ref: 'abcdefghijklmnopqrst',
      }),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Supabase legacy anon JWT 格式异常');
  }, 10_000);

  it('rejects a legacy HS256 JWT with a short signature', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_ANON_KEY: legacyJwt({
        iss: 'supabase',
        role: 'anon',
        ref: 'abcdefghijklmnopqrst',
      }, 'short'),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Supabase legacy anon JWT 格式异常');
  }, 10_000);

  it('rejects decoded duplicate JWT claim names', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_ANON_KEY: legacyJwt(
        '{"iss":"supabase","role":"anon","\\u0072ole":"anon","ref":"abcdefghijklmnopqrst"}',
      ),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Supabase legacy anon JWT 格式异常');
  }, 10_000);

  it('rejects a multi-label Supabase hostname', () => {
    const result = runValidateEnv({
      NG_APP_SUPABASE_URL: 'https://nested.abcdefghijklmnopqrst.supabase.co',
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Supabase URL 格式异常');
  }, 10_000);

  it('rejects an invalid local key even when a valid process key shadows it', () => {
    const unsafeSuffix = 'must_not_be_printed';
    const result = runValidateEnvWithLocal({
      NG_APP_SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
    }, {
      NG_APP_SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
      NG_APP_SUPABASE_ANON_KEY: `sb_secret_${unsafeSuffix}`,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('不能使用 Supabase secret key');
    expect(`${result.stdout}${result.stderr}`).not.toContain(unsafeSuffix);
  }, 10_000);

  it.each([
    ['dangerous then legal', `sb_secret_hidden_duplicate\nNG_APP_SUPABASE_ANON_KEY=${fixtureKey}`],
    [
      'legal then different legal',
      `${fixtureKey}\nNG_APP_SUPABASE_ANON_KEY=sb_publishable_anotherbrowserfixture1_87654321`,
    ],
  ])('rejects %s duplicate local key definitions before normalization', (_name, keyLines) => {
    const result = runValidateEnvWithLocal({}, [
      'NG_APP_SUPABASE_URL=https://abcdefghijklmnopqrst.supabase.co',
      `NG_APP_SUPABASE_ANON_KEY=${keyLines}`,
      '',
    ].join('\n'));

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Supabase browser key 定义重复');
    expect(`${result.stdout}${result.stderr}`).not.toContain('hidden_duplicate');
  }, 10_000);

  it('keeps the Cloudflare Pages production and preview identity contract executable', () => {
    const contract = JSON.parse(fs.readFileSync(
      path.join(repoRoot, 'scripts/cloudflare-pages-version-identity-contract.json'),
      'utf8',
    )) as {
      buildCommand: string;
      forbiddenFallbackValues: string[];
      environments: Record<string, Record<string, string>>;
    };
    expect(contract.buildCommand).toBe('npm run build:strict');
    expect(contract.forbiddenFallbackValues).toEqual(expect.arrayContaining(['local', 'development']));
    expect(contract.environments.production).toEqual({
      NG_APP_SENTRY_ENVIRONMENT: 'production',
      NG_APP_DEPLOYMENT_TARGET: 'production',
      NG_APP_SUPABASE_PROJECT_ALIAS: 'production',
    });
    expect(contract.environments.preview).toEqual({
      NG_APP_SENTRY_ENVIRONMENT: 'preview',
      NG_APP_DEPLOYMENT_TARGET: 'preview',
      NG_APP_SUPABASE_PROJECT_ALIAS: 'preview',
    });
  }, 10_000);

  it('accepts the contract identity end to end before version output generation', () => {
    const contract = JSON.parse(fs.readFileSync(
      path.join(repoRoot, 'scripts/cloudflare-pages-version-identity-contract.json'),
      'utf8',
    )) as { environments: Record<string, Record<string, string>> };
    const result = runValidateEnv({
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
      ...contract.environments.production,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('环境变量验证通过');
  }, 10_000);

  function runPreviewValidateEnv(
    overrides: Record<string, string> = {},
    args: string[] = ['--production'],
  ) {
    return runValidateEnv({
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
      NG_APP_SENTRY_ENVIRONMENT: 'preview',
      NG_APP_DEPLOYMENT_TARGET: 'preview',
      NG_APP_SUPABASE_PROJECT_ALIAS: 'preview',
      ...overrides,
    }, args);
  }

  it('accepts preview validation with omitted gate values as fail-closed defaults', () => {
    const result = runPreviewValidateEnv();

    expect(result.status, result.stdout || result.stderr).toBe(0);
    expect(result.stdout).toContain('环境变量验证通过');
  }, 10_000);

  it('accepts explicit preview-dryrun off only with explicit readOnlyPreview=true', () => {
    const result = runPreviewValidateEnv({
      NG_APP_DEPLOYMENT_TARGET: 'preview-dryrun',
      NG_APP_ORIGIN_GATE_MODE: 'off',
      NG_APP_READ_ONLY_PREVIEW: 'true',
    });

    expect(result.status, result.stdout || result.stderr).toBe(0);
    expect(result.stdout).toContain('环境变量验证通过');
  }, 10_000);

  it('blocks invalid preview gate configuration even without production identity mode', () => {
    const result = runPreviewValidateEnv(
      { NG_APP_ORIGIN_GATE_MODE: 'unsafe' },
      [],
    );
    const combined = `${result.stdout}${result.stderr}`;

    expect(result.status, combined).toBe(1);
    expect(combined).toContain('cloudflare-preview-origin-gate-mode-invalid');
  }, 10_000);

  it('rejects invalid or unsafe preview gate values before build execution', () => {
    const cases = [
      { name: 'invalid mode', overrides: { NG_APP_ORIGIN_GATE_MODE: 'unsafe' } },
      {
        name: 'invalid boolean',
        overrides: { NG_APP_ORIGIN_GATE_MODE: 'read-only', NG_APP_READ_ONLY_PREVIEW: 'sometimes' },
      },
      { name: 'off without explicit true', overrides: { NG_APP_ORIGIN_GATE_MODE: 'off' } },
      {
        name: 'off plus false',
        overrides: { NG_APP_ORIGIN_GATE_MODE: 'off', NG_APP_READ_ONLY_PREVIEW: 'false' },
      },
      {
        name: 'redirect plus false',
        overrides: { NG_APP_ORIGIN_GATE_MODE: 'redirect', NG_APP_READ_ONLY_PREVIEW: 'false' },
      },
    ] as const;

    for (const testCase of cases) {
      const result = runPreviewValidateEnv(testCase.overrides);
      const combined = `${result.stdout}${result.stderr}`;

      expect(result.status, `${testCase.name}: ${combined}`).toBe(1);
      expect(combined, testCase.name).toContain('cloudflare-preview-origin-gate-');
    }
  }, 30_000);

});
