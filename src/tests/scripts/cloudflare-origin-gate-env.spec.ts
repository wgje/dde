import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 15_000, hookTimeout: 15_000 });

const repoRoot = path.resolve(__dirname, '../../..');
interface OriginGateResolver {
  resolveCloudflareOriginGateEnv: (input: {
    deploymentTarget?: string;
    originGateMode?: string;
    readOnlyPreview?: string;
    normalizeNonPreviewMode?: boolean;
    nonPreviewReadOnlyParser?: 'trimmed' | 'raw';
  }) => {
    deploymentTarget: string;
    originGateMode: string;
    readOnlyPreview: boolean;
  };
}
const { resolveCloudflareOriginGateEnv } = createRequire(import.meta.url)(
  '../../../scripts/lib/cloudflare-origin-gate-env.cjs',
) as OriginGateResolver;
const generators = ['set-env.cjs', 'ensure-env-files.cjs'] as const;
type GeneratorScript = (typeof generators)[number];
const tempRoots: string[] = [];
const fixtureKey = 'sb_publishable_testkeyforbrowserbuild_12345678';

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_PATH: path.join(repoRoot, 'node_modules'),
  };
  for (const key of [
    'NG_APP_DEPLOYMENT_TARGET',
    'NG_APP_ORIGIN_GATE_MODE',
    'NG_APP_READ_ONLY_PREVIEW',
    'NG_APP_CANONICAL_ORIGIN',
    'NG_APP_SUPABASE_URL',
    'NG_APP_SUPABASE_ANON_KEY',
    'NG_APP_SENTRY_ENVIRONMENT',
    'NG_APP_SUPABASE_PROJECT_ALIAS',
    'NG_APP_DEV_SENTRY_DSN',
    'DEV_SENTRY_DSN',
    'SENTRY_DSN',
  ]) {
    delete env[key];
  }
  return env;
}

function createFixture(scriptName: GeneratorScript): string {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflare-origin-gate-'));
  tempRoots.push(fixtureRoot);
  const scriptsDir = path.join(fixtureRoot, 'scripts');
  const libDir = path.join(scriptsDir, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'scripts', scriptName), path.join(scriptsDir, scriptName));
  fs.copyFileSync(
    path.join(repoRoot, 'scripts/lib/supabase-browser-key-safety.cjs'),
    path.join(libDir, 'supabase-browser-key-safety.cjs'),
  );
  fs.copyFileSync(
    path.join(repoRoot, 'scripts/lib/cloudflare-origin-gate-env.cjs'),
    path.join(libDir, 'cloudflare-origin-gate-env.cjs'),
  );
  if (scriptName === 'set-env.cjs') {
    fs.copyFileSync(
      path.join(repoRoot, 'scripts/write-file-if-changed.cjs'),
      path.join(scriptsDir, 'write-file-if-changed.cjs'),
    );
    fs.copyFileSync(
      path.join(repoRoot, 'scripts/lib/sentry-browser-config.cjs'),
      path.join(libDir, 'sentry-browser-config.cjs'),
    );
    fs.copyFileSync(path.join(repoRoot, 'index.html'), path.join(fixtureRoot, 'index.html'));
  }
  return fixtureRoot;
}

function runGenerator(scriptName: GeneratorScript, overrides: Record<string, string> = {}) {
  const root = createFixture(scriptName);
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', scriptName)], {
    cwd: root,
    env: {
      ...cleanEnv(),
      NG_APP_SUPABASE_URL: 'https://dryrun.invalid',
      NG_APP_SUPABASE_ANON_KEY: fixtureKey,
      ...overrides,
    },
    encoding: 'utf8',
    windowsHide: true,
  });
  return { root, result };
}

function readGeneratedEnvironment(root: string) {
  const source = fs.readFileSync(path.join(root, 'src/environments/environment.ts'), 'utf8');
  return {
    deploymentTarget: source.match(/deploymentTarget:\s*['"]([^'"]+)['"]/)?.[1],
    originGateMode: source.match(/originGateMode:\s*['"]([^'"]+)['"]/)?.[1],
    readOnlyPreview: source.match(/readOnlyPreview:\s*(true|false)/)?.[1],
  };
}

function output(result: ReturnType<typeof spawnSync>): string {
  return `${String(result.stdout ?? '')}${String(result.stderr ?? '')}`;
}

function expectPreviewGateRejected(scriptName: GeneratorScript, overrides: Record<string, string>): void {
  const { root, result } = runGenerator(scriptName, {
    NG_APP_DEPLOYMENT_TARGET: 'preview',
    ...overrides,
  });

  expect(result.status, output(result)).toBe(1);
  expect(output(result)).toContain('cloudflare-preview-origin-gate-');
  expect(fs.existsSync(path.join(root, 'src/environments'))).toBe(false);
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe.each(generators)('%s preview origin gate safety', (scriptName) => {
  it('defaults preview and preview-* targets to read-only/true', () => {
    for (const target of ['preview', 'preview-canary']) {
      const { root, result } = runGenerator(scriptName, {
        NG_APP_DEPLOYMENT_TARGET: target,
      });

      expect(result.status, output(result)).toBe(0);
      expect(readGeneratedEnvironment(root)).toEqual({
        deploymentTarget: target,
        originGateMode: 'read-only',
        readOnlyPreview: 'true',
      });
    }
  });

  it('preserves explicit preview-dryrun off + readOnlyPreview=true', () => {
    const { root, result } = runGenerator(scriptName, {
      NG_APP_DEPLOYMENT_TARGET: 'preview-dryrun',
      NG_APP_ORIGIN_GATE_MODE: 'off',
      NG_APP_READ_ONLY_PREVIEW: 'true',
    });

    expect(result.status, output(result)).toBe(0);
    expect(readGeneratedEnvironment(root)).toEqual({
      deploymentTarget: 'preview-dryrun',
      originGateMode: 'off',
      readOnlyPreview: 'true',
    });
  });

  it('rejects invalid preview mode or boolean values without writing env files', () => {
    expectPreviewGateRejected(scriptName, { NG_APP_ORIGIN_GATE_MODE: 'unsafe' });
    expectPreviewGateRejected(scriptName, {
      NG_APP_ORIGIN_GATE_MODE: 'read-only',
      NG_APP_READ_ONLY_PREVIEW: 'sometimes',
    });
  });

  it('rejects unsafe preview gate combinations', () => {
    expectPreviewGateRejected(scriptName, { NG_APP_ORIGIN_GATE_MODE: 'off' });
    expectPreviewGateRejected(scriptName, {
      NG_APP_ORIGIN_GATE_MODE: 'off',
      NG_APP_READ_ONLY_PREVIEW: 'false',
    });
    expectPreviewGateRejected(scriptName, {
      NG_APP_ORIGIN_GATE_MODE: 'redirect',
      NG_APP_READ_ONLY_PREVIEW: 'false',
    });
  });

  it('preserves each entry point legacy boolean parsing for non-preview targets', () => {
    const expected = scriptName === 'set-env.cjs' ? 'true' : 'false';
    for (const target of ['local', 'production']) {
      const { root, result } = runGenerator(scriptName, {
        NG_APP_DEPLOYMENT_TARGET: target,
        NG_APP_READ_ONLY_PREVIEW: ' true ',
      });

      expect(result.status, output(result)).toBe(0);
      expect(readGeneratedEnvironment(root)).toEqual({
        deploymentTarget: target,
        originGateMode: 'off',
        readOnlyPreview: expected,
      });
    }
  });

  it('keeps local defaults unchanged', () => {
    const { root, result } = runGenerator(scriptName);

    expect(result.status, output(result)).toBe(0);
    expect(readGeneratedEnvironment(root)).toEqual({
      deploymentTarget: 'local',
      originGateMode: 'off',
      readOnlyPreview: 'false',
    });
  });

  it('keeps production defaults and explicit values unchanged', () => {
    const defaultProduction = runGenerator(scriptName, {
      NG_APP_DEPLOYMENT_TARGET: 'production',
    });
    expect(defaultProduction.result.status, output(defaultProduction.result)).toBe(0);
    expect(readGeneratedEnvironment(defaultProduction.root)).toEqual({
      deploymentTarget: 'production',
      originGateMode: 'off',
      readOnlyPreview: 'false',
    });

    const explicitProduction = runGenerator(scriptName, {
      NG_APP_DEPLOYMENT_TARGET: 'production',
      NG_APP_ORIGIN_GATE_MODE: 'redirect',
      NG_APP_READ_ONLY_PREVIEW: 'false',
    });
    expect(explicitProduction.result.status, output(explicitProduction.result)).toBe(0);
    expect(readGeneratedEnvironment(explicitProduction.root)).toEqual({
      deploymentTarget: 'production',
      originGateMode: 'redirect',
      readOnlyPreview: 'false',
    });
  });
});

describe('shared preview origin gate resolver', () => {
  it('uses preview fail-closed defaults and permits explicit safe modes', () => {
    expect(resolveCloudflareOriginGateEnv({
      deploymentTarget: 'preview',
    })).toEqual({
      deploymentTarget: 'preview',
      originGateMode: 'read-only',
      readOnlyPreview: true,
    });
    expect(resolveCloudflareOriginGateEnv({
      deploymentTarget: 'preview-preview',
      originGateMode: 'read-only',
      readOnlyPreview: 'false',
    })).toEqual({
      deploymentTarget: 'preview-preview',
      originGateMode: 'read-only',
      readOnlyPreview: false,
    });
    expect(resolveCloudflareOriginGateEnv({
      deploymentTarget: 'preview-export',
      originGateMode: 'export-only',
      readOnlyPreview: 'false',
    })).toEqual({
      deploymentTarget: 'preview-export',
      originGateMode: 'export-only',
      readOnlyPreview: false,
    });
    expect(resolveCloudflareOriginGateEnv({
      deploymentTarget: 'preview-dryrun',
      originGateMode: 'off',
      readOnlyPreview: 'true',
    })).toEqual({
      deploymentTarget: 'preview-dryrun',
      originGateMode: 'off',
      readOnlyPreview: true,
    });
    expect(resolveCloudflareOriginGateEnv({
      deploymentTarget: 'preview',
      originGateMode: 'read-only',
      readOnlyPreview: ' true ',
    })).toEqual({
      deploymentTarget: 'preview',
      originGateMode: 'read-only',
      readOnlyPreview: true,
    });
  });

  it('rejects invalid and unsafe preview combinations with stable codes', () => {
    const cases = [
      {
        input: { deploymentTarget: 'preview', originGateMode: 'unsafe' },
        code: 'cloudflare-preview-origin-gate-mode-invalid',
      },
      {
        input: {
          deploymentTarget: 'preview',
          originGateMode: 'read-only',
          readOnlyPreview: 'sometimes',
        },
        code: 'cloudflare-preview-origin-gate-bool-invalid',
      },
      {
        input: { deploymentTarget: 'preview', originGateMode: 'off' },
        code: 'cloudflare-preview-origin-gate-unsafe',
      },
      {
        input: {
          deploymentTarget: 'preview',
          originGateMode: 'off',
          readOnlyPreview: 'false',
        },
        code: 'cloudflare-preview-origin-gate-unsafe',
      },
      {
        input: {
          deploymentTarget: 'preview',
          originGateMode: 'redirect',
          readOnlyPreview: 'false',
        },
        code: 'cloudflare-preview-origin-gate-unsafe',
      },
    ] as const;

    for (const testCase of cases) {
      let caught: unknown;
      try {
        resolveCloudflareOriginGateEnv(testCase.input);
      } catch (error) {
        caught = error;
      }

      expect(caught, JSON.stringify(testCase.input)).toBeInstanceOf(Error);
      expect((caught as Error & { code?: string }).code).toBe(testCase.code);
      expect((caught as Error).message).toContain('preview');
    }
  });

  it('preserves legacy local and production defaults and fallback parsing', () => {
    expect(resolveCloudflareOriginGateEnv({})).toEqual({
      deploymentTarget: 'local',
      originGateMode: 'off',
      readOnlyPreview: false,
    });
    expect(resolveCloudflareOriginGateEnv({
      deploymentTarget: 'local',
      originGateMode: 'unsafe',
      readOnlyPreview: 'sometimes',
    })).toEqual({
      deploymentTarget: 'local',
      originGateMode: 'off',
      readOnlyPreview: false,
    });
    expect(resolveCloudflareOriginGateEnv({
      deploymentTarget: 'production',
      normalizeNonPreviewMode: false,
      originGateMode: 'unsafe',
      readOnlyPreview: 'sometimes',
    })).toEqual({
      deploymentTarget: 'production',
      originGateMode: 'unsafe',
      readOnlyPreview: false,
    });
    expect(resolveCloudflareOriginGateEnv({
      deploymentTarget: 'production',
      originGateMode: 'redirect',
      readOnlyPreview: 'false',
    })).toEqual({
      deploymentTarget: 'production',
      originGateMode: 'redirect',
      readOnlyPreview: false,
    });
    expect(resolveCloudflareOriginGateEnv({
      deploymentTarget: 'local',
      normalizeNonPreviewMode: true,
      nonPreviewReadOnlyParser: 'raw',
      readOnlyPreview: ' true ',
    })).toEqual({
      deploymentTarget: 'local',
      originGateMode: 'off',
      readOnlyPreview: false,
    });
    expect(resolveCloudflareOriginGateEnv({
      deploymentTarget: 'production',
      normalizeNonPreviewMode: false,
      nonPreviewReadOnlyParser: 'trimmed',
      originGateMode: 'redirect',
      readOnlyPreview: ' true ',
    })).toEqual({
      deploymentTarget: 'production',
      originGateMode: 'redirect',
      readOnlyPreview: true,
    });
  });
});
