import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { shouldDropNonActionableSentryEvent } from '../../services/sentry-lazy-loader-telemetry.helpers';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PRODUCTION_DSN = 'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@o111.ingest.us.sentry.io/111';
const DEVELOPMENT_DSN = 'https://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb@o222.ingest.us.sentry.io/222';
const PRODUCTION_ORIGIN = 'https://o111.ingest.us.sentry.io';
const DEVELOPMENT_ORIGIN = 'https://o222.ingest.us.sentry.io';
const tempRoots: string[] = [];

type EnvScript = 'set-env.cjs' | 'ensure-env-files.cjs';
type DsnSource = 'local' | 'process';

function makeFixture(scriptName: EnvScript): { root: string; env: NodeJS.ProcessEnv } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-sentry-env-'));
  tempRoots.push(root);
  const scriptsDir = path.join(root, 'scripts');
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
    fs.writeFileSync(
      path.join(root, 'index.html'),
      '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; connect-src \'self\';">',
      'utf8',
    );
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:NG_APP_|SENTRY_DSN$|DEV_SENTRY_DSN$|SENTRY_RELEASE$|GITHUB_SHA$)/.test(key)) {
      delete env[key];
    }
  }
  env.NODE_PATH = path.join(repoRoot, 'node_modules');
  return { root, env };
}

function writeInputs(
  root: string,
  env: NodeJS.ProcessEnv,
  source: DsnSource,
  includeDevelopmentDsn: boolean,
): void {
  const values: Record<string, string> = {
    NG_APP_SENTRY_ENVIRONMENT: 'production',
    NG_APP_DEPLOYMENT_TARGET: 'production',
  };
  if (source === 'process') {
    env.NG_APP_SENTRY_DSN = PRODUCTION_DSN;
    env.NG_APP_SENTRY_ENVIRONMENT = values.NG_APP_SENTRY_ENVIRONMENT;
    env.NG_APP_DEPLOYMENT_TARGET = values.NG_APP_DEPLOYMENT_TARGET;
    if (includeDevelopmentDsn) env.NG_APP_DEV_SENTRY_DSN = DEVELOPMENT_DSN;
    return;
  }

  const lines = [
    `SENTRY_DSN=${PRODUCTION_DSN}`,
    `NG_APP_SENTRY_ENVIRONMENT=${values.NG_APP_SENTRY_ENVIRONMENT}`,
    `NG_APP_DEPLOYMENT_TARGET=${values.NG_APP_DEPLOYMENT_TARGET}`,
  ];
  if (includeDevelopmentDsn) lines.push(`DEV_SENTRY_DSN=${DEVELOPMENT_DSN}`);
  fs.writeFileSync(path.join(root, '.env.local'), `${lines.join('\n')}\n`, 'utf8');
}

function runFixture(
  scriptName: EnvScript,
  source: DsnSource,
  includeDevelopmentDsn: boolean,
): { root: string; stdout: string; stderr: string } {
  const { root, env } = makeFixture(scriptName);
  writeInputs(root, env, source, includeDevelopmentDsn);
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', scriptName)], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`${scriptName} exited ${result.status}: ${result.stderr || result.stdout}`);
  }
  return { root, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function readStringField(source: string, field: string): string {
  const pattern = new RegExp(`^\\s*${field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(?:"([^"]*)"|'([^']*)')`, 'm');
  const match = source.match(pattern);
  if (!match) throw new Error(`missing string field ${field}`);
  return match[1] ?? match[2] ?? '';
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('Sentry environment isolation', () => {
  it.each([
    ['set-env.cjs', 'local'],
    ['set-env.cjs', 'process'],
    ['ensure-env-files.cjs', 'local'],
    ['ensure-env-files.cjs', 'process'],
  ] as const)(
    'uses explicit development Sentry configuration without leaking deployment values (%s, %s)',
    (scriptName, source) => {
      const { root } = runFixture(scriptName, source, true);
      const development = fs.readFileSync(path.join(root, 'src/environments/environment.development.ts'), 'utf8');
      const production = fs.readFileSync(path.join(root, 'src/environments/environment.ts'), 'utf8');

      expect(readStringField(development, 'SENTRY_DSN')).toBe(DEVELOPMENT_DSN);
      expect(readStringField(development, 'sentryEnvironment')).toBe('development');
      expect(readStringField(development, 'deploymentTarget')).toBe('local');
      expect(development).not.toContain(PRODUCTION_DSN);

      expect(readStringField(production, 'SENTRY_DSN')).toBe(PRODUCTION_DSN);
      expect(readStringField(production, 'sentryEnvironment')).toBe('production');
      expect(readStringField(production, 'deploymentTarget')).toBe('production');
      expect(production).not.toContain(DEVELOPMENT_DSN);

      if (scriptName === 'set-env.cjs') {
        const generatedIndex = fs.readFileSync(path.join(root, '.tmp/index.generated.html'), 'utf8');
        expect(generatedIndex).toContain(PRODUCTION_ORIGIN);
        expect(generatedIndex).toContain(DEVELOPMENT_ORIGIN);
        expect(generatedIndex).not.toContain('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
        expect(generatedIndex).not.toContain('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
      }
    },
  );

  it.each(['set-env.cjs', 'ensure-env-files.cjs'] as const)(
    'never falls back to the deployment DSN for local development (%s)',
    (scriptName) => {
      const { root } = runFixture(scriptName, 'local', false);
      const development = fs.readFileSync(path.join(root, 'src/environments/environment.development.ts'), 'utf8');
      const production = fs.readFileSync(path.join(root, 'src/environments/environment.ts'), 'utf8');

      expect(readStringField(development, 'SENTRY_DSN')).toBe('');
      expect(readStringField(development, 'sentryEnvironment')).toBe('development');
      expect(readStringField(development, 'deploymentTarget')).toBe('local');
      expect(development).not.toContain(PRODUCTION_DSN);
      expect(readStringField(production, 'SENTRY_DSN')).toBe(PRODUCTION_DSN);
      expect(readStringField(production, 'sentryEnvironment')).toBe('production');
    },
  );

  it('keeps terminal failures reportable while ordinary localhost events stay filtered', () => {
    expect(shouldDropNonActionableSentryEvent({
      environment: 'production',
      level: 'fatal',
      exception: { values: [{ value: 'Unhandled production failure' }] },
    })).toBe(false);
    expect(shouldDropNonActionableSentryEvent({
      environment: 'development',
      request: { url: 'http://localhost:4200/#/projects' },
      tags: { 'nanoflow.terminal_exhaustion': 'true' },
      exception: { values: [{ value: 'Recovery exhausted' }] },
    })).toBe(false);
    expect(shouldDropNonActionableSentryEvent({
      environment: 'development',
      request: { url: 'http://localhost:4200/#/projects' },
      exception: { values: [{ value: 'Expected local fixture failure' }] },
    })).toBe(true);
  });
});
