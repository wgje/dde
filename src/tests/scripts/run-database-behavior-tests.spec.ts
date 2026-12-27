import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

const projectRoot = process.cwd();
const scriptPath = path.join(projectRoot, 'scripts', 'run-database-behavior-tests.cjs');
const runner = createRequire(import.meta.url)(scriptPath) as {
  runCli: (argv: string[], deps?: unknown) => {
    exitCode: number;
    report: any;
    reportPath: string | null;
    help?: string;
  };
  parseArgs: (argv: string[]) => { values: Record<string, unknown>; errors: string[] };
  validateInspect: (identity: unknown, options: Record<string, string>) => Array<{ code: string }>;
  isContained: (root: string, candidate: string) => boolean;
  psqlArgs: (destination: string | null, extra?: string[]) => string[];
  dockerRunArgs: (containerId: string, destination: string, statementTimeoutMs: number) => string[];
  BEHAVIOR_TEST_FILES: readonly string[];
  DEFAULT_EXPECT_COUNT: number;
  DATABASE: string;
  SCRATCH_ROOT: string;
};

const CONTAINER_ID = 'a'.repeat(64);
const SANDBOX_ID = '0f0f0f0f-1111-4222-8333-444455556666';
const CONTAINER_NAME = 'codex-pg-sql-behavior';
const tempRoots: string[] = [];
const FILE_NAMES = [...runner.BEHAVIOR_TEST_FILES].sort();

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

interface Fixture {
  root: string;
  reportDir: string;
  fileHashes: Record<string, string>;
}

function createFixture(fileCount = FILE_NAMES.length): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'nflow-db-behavior-'));
  tempRoots.push(root);
  mkdirSync(path.join(root, 'supabase', 'tests', 'database'), { recursive: true });
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  writeFileSync(path.join(root, 'scripts', 'init-supabase.sql'), '-- init\nSELECT 1;\n');
  const fileHashes: Record<string, string> = {};
  for (const name of FILE_NAMES.slice(0, fileCount)) {
    const body = `-- ${name}\nBEGIN;\nSELECT '${name}';\nROLLBACK;\n`;
    writeFileSync(path.join(root, 'supabase', 'tests', 'database', name), body);
    fileHashes[name] = sha256(body);
  }
  const reportDir = path.join(root, '..', `${path.basename(root)}-report`);
  tempRoots.push(reportDir);
  return { root, reportDir, fileHashes };
}

interface ExecCall {
  file: string;
  args: string[];
  timeoutMs?: number;
}

function identity(overrides: Record<string, unknown> = {}) {
  return {
    Id: CONTAINER_ID,
    Name: `/${CONTAINER_NAME}`,
    Image: 'sha256:' + 'b'.repeat(64),
    Config: { Labels: { 'codex.postgres-sandbox.managed': 'true', 'codex.postgres-sandbox.id': SANDBOX_ID } },
    State: { Running: true, Status: 'running' },
    Mounts: [{ Type: 'volume', Name: 'codex-pg-data' }],
    HostConfig: { NetworkMode: 'none', RestartPolicy: { Name: 'no' }, PortBindings: {} },
    ...overrides,
  };
}

const PREFLIGHT_JSON = JSON.stringify({
  database: 'sandbox',
  nanoflowApp: true,
  authUid: true,
  authUsers: true,
  storageObjects: true,
  storageBuckets: true,
  vaultSecrets: true,
  roles: true,
  fingerprint: 'c'.repeat(32),
});

interface Scenario {
  identity?: unknown;
  inspect?: { status: number; stdout: string; stderr: string };
  preflight?: { status: number; stdout: string; stderr: string };
  perFile?: (name: string) => { status: number; stdout?: string; stderr?: string; timedOut?: boolean };
  hashMismatch?: (name: string) => boolean;
  mkdirStatus?: number;
}

function fakeExec(fixture: Fixture, scenario: Scenario = {}) {
  const calls: ExecCall[] = [];
  const exec = (file: string, args: string[], options: { timeoutMs?: number } = {}) => {
    calls.push({ file, args, timeoutMs: options.timeoutMs });
    if (file === 'docker' && args[0] === 'inspect') {
      return scenario.inspect ?? { status: 0, stdout: JSON.stringify(scenario.identity ?? identity()), stderr: '', timedOut: false };
    }
    if (file === 'docker' && args[0] === 'exec' && args.some(arg => arg.includes('json_build_object'))) {
      return scenario.preflight ?? { status: 0, stdout: `${PREFLIGHT_JSON}\n`, stderr: '', timedOut: false };
    }
    if (file === 'docker' && args[0] === 'exec' && args.includes('mkdir')) {
      return { status: scenario.mkdirStatus ?? 0, stdout: '', stderr: '', timedOut: false };
    }
    if (file === 'docker' && args[0] === 'cp') {
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    }
    if (file === 'docker' && args[0] === 'exec' && args.includes('sha256sum')) {
      const destination = args[args.length - 1];
      const name = path.basename(destination);
      const hash = scenario.hashMismatch?.(name) ? 'd'.repeat(64) : fixture.fileHashes[name];
      return { status: 0, stdout: `${hash}  ${destination}\n`, stderr: '', timedOut: false };
    }
    if (file === 'docker' && args[0] === 'exec' && args.includes('psql')) {
      const destination = args[args.length - 1];
      const name = path.basename(destination);
      const result = scenario.perFile?.(name) ?? { status: 0 };
      return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', timedOut: !!result.timedOut };
    }
    return { status: 0, stdout: '', stderr: '', timedOut: false };
  };
  return { exec, calls };
}

function baseArgs(fixture: Fixture, extra: string[] = [], repoRoot = fixture.root): string[] {
  return [
    '--repo-root', repoRoot,
    '--container-id', CONTAINER_ID,
    '--expect-sandbox-id', SANDBOX_ID,
    '--expect-container-name', CONTAINER_NAME,
    '--report-dir', fixture.reportDir,
    '--source-head', 'f'.repeat(40),
    ...extra,
  ];
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const target = tempRoots.pop()!;
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
  }
});

describe('run-database-behavior-tests argument + refusal gate', () => {
  it('casts PostgreSQL internal char metadata to text before fingerprint concatenation', () => {
    const fixture = createFixture();
    const { exec, calls } = fakeExec(fixture);
    expect(runner.runCli(baseArgs(fixture), { exec }).exitCode).toBe(0);
    const sql = calls.flatMap(call => call.args).find(arg => arg.includes('json_build_object'));
    expect(sql).toContain("c.relkind::text");
    expect(sql).not.toMatch(/\|\|c\.relkind(?!::text)/);
  });

  it('enumerates every SQL file and emits a docker-free plan', () => {
    const fixture = createFixture();
    const { exec, calls } = fakeExec(fixture);
    const result = runner.runCli(baseArgs(fixture, ['--plan']), { exec });
    expect(calls).toHaveLength(0);
    expect(result.exitCode).toBe(0);
    expect(result.report.status).toBe('PLAN');
    expect(result.report.enumeratedCount).toBe(runner.DEFAULT_EXPECT_COUNT);
    const names = result.report.results.map((entry: any) => entry.name);
    expect(names).toEqual([...FILE_NAMES].sort());
    expect(result.report.results[0].sha256).toBe(fixture.fileHashes[names[0]]);
  });

  it('binds the explicit behaviour manifest to the real repository set', () => {
    const realNames = readdirSync(path.join(projectRoot, 'supabase', 'tests', 'database'))
      .filter(name => name.endsWith('.sql'))
      .sort();
    const manifest = [...runner.BEHAVIOR_TEST_FILES].sort();

    // Strict set equality: a missing, extra, renamed or duplicated SQL test is a
    // failure, never an implicit re-baseline of the runner.
    expect(manifest).toEqual(realNames);
    expect(runner.DEFAULT_EXPECT_COUNT).toBe(manifest.length);
    expect(new Set(manifest).size).toBe(manifest.length);
    expect(manifest).toContain('connection-identity-pre-request-private-hook.sql');
    expect(manifest).toContain('task-structure-claim-retention.sql');
    expect(manifest).toContain('widget-register-atomic-generation.sql');
    expect(manifest).toContain('widget-summary-completed-dock.sql');
    expect(manifest).toContain('widget-summary-focus-lifecycle.sql');
    expect(manifest).toContain('widget-rotate-receipts.sql');
    expect(manifest).toContain('widget-bootstrap-tickets.test.sql');
    expect(manifest).toContain('widget-rollout-compatibility.test.sql');
    expect(manifest).toContain('widget-uninstall-settlement.sql');
    expect(manifest).toContain('offline-command-tombstone-receipt.sql');
  });

  it('plans the real repository from the manifest without spawning Docker', () => {
    const fixture = createFixture();
    const { exec, calls } = fakeExec(fixture);
    const result = runner.runCli(baseArgs(fixture, ['--plan'], projectRoot), { exec });
    const realNames = readdirSync(path.join(projectRoot, 'supabase', 'tests', 'database'))
      .filter(name => name.endsWith('.sql'))
      .sort();
    expect(calls).toHaveLength(0);
    expect(result.exitCode).toBe(0);
    expect(result.report.status).toBe('PLAN');
    expect(result.report.enumeratedCount).toBe(realNames.length);
    expect(result.report.results.map((entry: any) => entry.name)).toEqual(realNames);
  });

  it('refuses an enumeration that drifts from the manifest', () => {
    const fixture = createFixture(3);
    const { exec } = fakeExec(fixture);
    const result = runner.runCli(baseArgs(fixture), { exec });
    expect(result.exitCode).toBe(1);
    expect(result.report.status).toBe('REFUSED');
    expect(result.report.refusals.map((item: any) => item.code)).toContain('ENUMERATION_MISMATCH');
  });

  it('refuses real-repository plans whose expect-count is above or below the enumeration', () => {
    const fixture = createFixture();
    const realNames = readdirSync(path.join(projectRoot, 'supabase', 'tests', 'database'))
      .filter(name => name.endsWith('.sql'))
      .sort();
    const cases: Array<[string, string]> = [
      [String(realNames.length - 1), `expected ${realNames.length - 1} SQL tests, found ${realNames.length}`],
      [String(realNames.length + 1), `expected ${realNames.length + 1} SQL tests, found ${realNames.length}`],
    ];
    for (const [count, message] of cases) {
      const { exec, calls } = fakeExec(fixture);
      const result = runner.runCli(baseArgs(fixture, ['--plan', '--expect-count', count], projectRoot), { exec });
      expect(calls).toHaveLength(0);
      expect(result.exitCode).toBe(1);
      expect(result.report.status).toBe('REFUSED');
      expect(result.report.refusals.map((item: any) => item.code)).toContain('ENUMERATION_MISMATCH');
      expect(result.report.refusals.map((item: any) => item.message)).toContain(message);
    }
  });

  it('refuses a missing, short or uppercase container id without spawning', () => {
    const fixture = createFixture();
    const withoutId = baseArgs(fixture).filter((value, index, all) => !(all[index - 1] === '--container-id') && value !== CONTAINER_ID);
    const cases: Array<[string[], string]> = [
      [withoutId, 'CONTAINER_ID_REQUIRED'],
      [[...withoutId, '--container-id', 'abcdef'], 'CONTAINER_ID_INVALID'],
      [[...withoutId, '--container-id', 'A'.repeat(64)], 'CONTAINER_ID_INVALID'],
    ];
    for (const [args, code] of cases) {
      const { exec, calls } = fakeExec(fixture);
      const result = runner.runCli(args, { exec });
      expect(result.exitCode).toBe(1);
      expect(calls).toHaveLength(0);
      expect(result.report.status).toBe('REFUSED');
      expect(result.report.refusals.map((item: any) => item.code)).toContain(code);
    }
  });

  it('refuses when the managed label or expected sandbox id is absent', () => {
    const fixture = createFixture();
    const cases: Array<[unknown, string]> = [
      [identity({ Config: { Labels: {} } }), 'SANDBOX_MANAGED_LABEL_MISSING'],
      [identity({ Config: { Labels: { 'codex.postgres-sandbox.managed': 'true', 'codex.postgres-sandbox.id': 'other' } } }), 'SANDBOX_ID_LABEL_MISMATCH'],
      [identity({ Name: '/someone-elses-db' }), 'CONTAINER_NAME_MISMATCH'],
    ];
    for (const [id, code] of cases) {
      const { exec, calls } = fakeExec(fixture, { identity: id });
      const result = runner.runCli(baseArgs(fixture), { exec });
      expect(result.exitCode).toBe(1);
      expect(result.report.refusals.map((item: any) => item.code)).toContain(code);
      // Inspect happens; no psql/exec-mutations are issued.
      expect(calls.filter(call => call.args[0] === 'exec')).toHaveLength(0);
    }
  });

  it('refuses a sandbox that is not network=none, restart=no or is stopped', () => {
    const fixture = createFixture();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ HostConfig: { NetworkMode: 'bridge', RestartPolicy: { Name: 'no' }, PortBindings: {} } }, 'SANDBOX_NETWORK_NOT_NONE'],
      [{ HostConfig: { NetworkMode: 'none', RestartPolicy: { Name: 'always' }, PortBindings: {} } }, 'SANDBOX_RESTART_POLICY_NOT_NO'],
      [{ State: { Running: false, Status: 'exited' } }, 'SANDBOX_NOT_RUNNING'],
      [{ HostConfig: { NetworkMode: 'none', RestartPolicy: { Name: 'no' }, PortBindings: { '5432/tcp': [] } } }, 'SANDBOX_PORT_BINDINGS_PRESENT'],
      [{ Mounts: [{ Type: 'bind', Source: '/some/path' }] }, 'SANDBOX_BIND_MOUNT_PRESENT'],
    ];
    for (const [override, code] of cases) {
      const { exec, calls } = fakeExec(fixture, { identity: identity(override) });
      const result = runner.runCli(baseArgs(fixture), { exec });
      expect(result.exitCode).toBe(1);
      expect(result.report.refusals.map((item: any) => item.code)).toContain(code);
      expect(calls.filter(call => call.args[0] === 'exec')).toHaveLength(0);
    }
  });

  it('refuses a manually prepared or empty schema before running any test', () => {
    const fixture = createFixture();
    const preflight = JSON.stringify({ ...JSON.parse(PREFLIGHT_JSON), nanoflowApp: false });
    const { exec, calls } = fakeExec(fixture, { preflight: { status: 0, stdout: `${preflight}\n`, stderr: '' } });
    const result = runner.runCli(baseArgs(fixture), { exec });
    expect(result.exitCode).toBe(1);
    expect(result.report.refusals.map((item: any) => item.code)).toContain('PREFLIGHT_NOT_PREPARED');
    expect(calls.filter(call => call.args[0] === 'cp')).toHaveLength(0);
  });

  it('refuses a report directory inside the repository', () => {
    const fixture = createFixture();
    const { exec, calls } = fakeExec(fixture);
    const args = baseArgs(fixture).map(value => (value === fixture.reportDir ? path.join(fixture.root, 'reports') : value));
    const result = runner.runCli(args, { exec });
    expect(result.exitCode).toBe(1);
    expect(calls).toHaveLength(0);
    expect(result.report.refusals.map((item: any) => item.code)).toContain('REPORT_DIR_INSIDE_REPOSITORY');
    expect(result.reportPath).toBeNull();
    expect(existsSync(path.join(fixture.root, 'reports'))).toBe(false);
  });

  it('rejects a missing output directory beneath a junction into the repository without writing', () => {
    const fixture = createFixture();
    const alias = `${fixture.root}-alias`;
    tempRoots.push(alias);
    symlinkSync(fixture.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const reportDir = path.join(alias, 'new-reports');
    const { exec, calls } = fakeExec(fixture);
    const args = baseArgs(fixture).map(value => value === fixture.reportDir ? reportDir : value);
    const result = runner.runCli(args, { exec });
    expect(result.exitCode).toBe(1);
    expect(calls).toHaveLength(0);
    expect(result.reportPath).toBeNull();
    expect(result.report.refusals.map((item: any) => item.code)).toContain('REPORT_DIR_INSIDE_REPOSITORY');
    expect(existsSync(path.join(fixture.root, 'new-reports'))).toBe(false);
  });

  it('refuses incomplete enumeration instead of silently skipping files', () => {
    const fixture = createFixture(3);
    const { exec } = fakeExec(fixture);
    const result = runner.runCli(baseArgs(fixture), { exec });
    expect(result.exitCode).toBe(1);
    expect(result.report.refusals.map((item: any) => item.code)).toContain('ENUMERATION_MISMATCH');
  });

  it('refuses a mismatched schema fingerprint', () => {
    const fixture = createFixture();
    const { exec } = fakeExec(fixture);
    const result = runner.runCli(baseArgs(fixture, ['--expect-schema-fingerprint', 'e'.repeat(32)]), { exec });
    expect(result.exitCode).toBe(1);
    expect(result.report.refusals.map((item: any) => item.code)).toContain('SCHEMA_FINGERPRINT_MISMATCH');
  });
});

describe('run-database-behavior-tests execution contract', () => {
  it('runs every test with the exact bounded psql argv and never touches Env', () => {
    const fixture = createFixture();
    const { exec, calls } = fakeExec(fixture);
    const result = runner.runCli(baseArgs(fixture), { exec });

    expect(result.exitCode).toBe(0);
    expect(result.report.status).toBe('GREEN');
    expect(result.report.summary).toMatchObject({ total: runner.DEFAULT_EXPECT_COUNT, passed: runner.DEFAULT_EXPECT_COUNT, failed: 0, timedOut: 0, aborted: 0 });

    const inspect = calls.find(call => call.args[0] === 'inspect')!;
    const format = inspect.args[inspect.args.length - 1];
    expect(format).not.toContain('.Config.Env');
    expect(inspect.args).toContain('--format');

    const runs = calls.filter(call => call.args[0] === 'exec' && call.args.includes('psql') && call.args.includes('-f'));
    expect(runs).toHaveLength(runner.DEFAULT_EXPECT_COUNT);
    for (const run of runs) {
      const argv = run.args;
      const psqlIndex = argv.indexOf('psql');
      expect(argv.slice(psqlIndex, psqlIndex + 10)).toEqual([
        'psql', '-h', '/tmp', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'sandbox',
      ]);
      expect(argv[psqlIndex + 10]).toBe('-p');
      expect(argv[psqlIndex + 11]).toBe('5432');
      expect(argv[psqlIndex + 12]).toBe('-f');
      expect(argv[psqlIndex + 13]).toMatch(new RegExp(`^${runner.SCRATCH_ROOT}/[^/]+/[^/]+\\.sql$`));
    }

    const copies = calls.filter(call => call.args[0] === 'cp');
    expect(copies).toHaveLength(runner.DEFAULT_EXPECT_COUNT);
    for (const copy of copies) {
      expect(copy.args[1].startsWith(fixture.root)).toBe(true);
      expect(copy.args[2]).toMatch(new RegExp(`^${CONTAINER_ID}:${runner.SCRATCH_ROOT}/`));
    }

    const forbidden = calls.filter(call => ['stop', 'start', 'restart', 'kill', 'rm', 'prune'].includes(call.args[0]));
    expect(forbidden).toHaveLength(0);

    const reportPath = result.reportPath!;
    expect(existsSync(reportPath)).toBe(true);
    expect(runner.isContained(fixture.root, reportPath)).toBe(false);
    const written = JSON.parse(readFileSync(reportPath, 'utf8'));
    expect(written.results).toHaveLength(runner.DEFAULT_EXPECT_COUNT);
    expect(written.sourceHead).toBe('f'.repeat(40));
    expect(written.results.every((entry: any) => /^[a-f0-9]{64}$/.test(entry.sha256))).toBe(true);
  });

  it('fails the aggregate nonzero when any single test is red', () => {
    const fixture = createFixture();
    const { exec } = fakeExec(fixture, {
      perFile: name => (name === 'read-surface-acl-convergence-preconditions.sql'
        ? { status: 1, stderr: 'ERROR: precondition RED' }
        : { status: 0 }),
    });
    const result = runner.runCli(baseArgs(fixture), { exec });
    expect(result.exitCode).toBe(1);
    expect(result.report.status).toBe('RED');
    expect(result.report.summary).toMatchObject({ total: runner.DEFAULT_EXPECT_COUNT, passed: runner.DEFAULT_EXPECT_COUNT - 1, failed: 1 });
    const failed = result.report.results.find((entry: any) => entry.name === 'read-surface-acl-convergence-preconditions.sql');
    expect(failed.status).toBe('FAIL');
    expect(failed.exitCode).toBe(1);
    expect(failed.sha256).toBe(fixture.fileHashes['read-surface-acl-convergence-preconditions.sql']);
  });

  it('never reports green when a test times out or the copy hash mismatches', () => {
    const timedOutFixture = createFixture();
    const timed = fakeExec(timedOutFixture, { perFile: name => (name === 'bounded-maintenance.sql' ? { status: null as unknown as number, timedOut: true } : { status: 0 }) });
    const timedResult = runner.runCli(baseArgs(timedOutFixture), { exec: timed.exec });
    expect(timedResult.exitCode).toBe(1);
    expect(timedResult.report.status).toBe('RED');
    expect(timedResult.report.summary.timedOut).toBe(1);

    const mismatchFixture = createFixture();
    const mismatch = fakeExec(mismatchFixture, { hashMismatch: name => name === 'vault-helper-owner-only.sql' });
    const mismatchResult = runner.runCli(baseArgs(mismatchFixture), { exec: mismatch.exec });
    expect(mismatchResult.exitCode).toBe(1);
    expect(mismatchResult.report.status).toBe('ABORTED');
    expect(mismatchResult.report.results.at(-1).stage).toBe('verify');
    expect(mismatchResult.report.summary.passed).toBe(
      [...runner.BEHAVIOR_TEST_FILES].sort().indexOf('vault-helper-owner-only.sql')
    );
  });

  it('aborts and reports rather than continuing when a fixture copy fails', () => {
    const fixture = createFixture();
    const calls: ExecCall[] = [];
    const exec = (file: string, args: string[]) => {
      calls.push({ file, args });
      if (file === 'docker' && args[0] === 'inspect') return { status: 0, stdout: JSON.stringify(identity()), stderr: '', timedOut: false };
      if (file === 'docker' && args[0] === 'exec' && args.some(arg => arg.includes('json_build_object'))) return { status: 0, stdout: `${PREFLIGHT_JSON}\n`, stderr: '', timedOut: false };
      if (file === 'docker' && args[0] === 'cp') return { status: 1, stdout: '', stderr: 'cp failed', timedOut: false };
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    };
    const result = runner.runCli(baseArgs(fixture), { exec });
    expect(result.exitCode).toBe(1);
    expect(result.report.status).toBe('ABORTED');
    expect(result.report.summary).toMatchObject({ total: 1, aborted: 1 });
    expect(calls.filter(call => call.args.includes('psql'))).toHaveLength(1);
  });

  it('serializes the exact argv builders with a fixed sandbox database and no shell', () => {
    expect(runner.psqlArgs('/tmp/x.sql')).toEqual(['psql', '-h', '/tmp', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'sandbox', '-p', '5432', '-f', '/tmp/x.sql']);
    const argv = runner.dockerRunArgs(CONTAINER_ID, '/tmp/x.sql', 90000);
    expect(argv.slice(0, 4)).toEqual(['exec', '-e', 'PGCONNECT_TIMEOUT=5', '-e']);
    expect(argv[4]).toBe('PGOPTIONS=-c statement_timeout=90000');
    expect(argv[5]).toBe(CONTAINER_ID);
    expect(argv).not.toContain('sh');
    expect(argv).not.toContain('-c');
  });

  it('parses flags without inventing values and rejects unknown flags', () => {
    const parsed = runner.parseArgs(['--container-id', CONTAINER_ID, '--bogus', 'x']);
    expect(parsed.values['container-id']).toBe(CONTAINER_ID);
    expect(parsed.values.plan).toBe(false);
    expect(parsed.errors).toContain('ARG_UNKNOWN:--bogus');
  });

  it('validateInspect is pure and only checks identity/isolation fields', () => {
    const options = { containerId: CONTAINER_ID, sandboxId: SANDBOX_ID, containerName: CONTAINER_NAME };
    expect(runner.validateInspect(identity(), options)).toEqual([]);
    expect(runner.validateInspect(identity({ Config: { Labels: { 'codex.postgres-sandbox.managed': 'true' } } }), options).map(item => item.code)).toContain('SANDBOX_ID_LABEL_MISMATCH');
  });
});
