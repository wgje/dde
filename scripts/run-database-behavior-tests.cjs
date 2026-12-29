#!/usr/bin/env node
'use strict';

// Bounded SQL behaviour runner for an EXISTING, explicitly task-owned managed sandbox.
// It never creates, starts, stops, resets or removes a container. Preparation and
// teardown belong to the caller (docs/docker-local-test-lifecycle.md).

const fsDefault = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');
const TEST_DIR_REL = path.join('supabase', 'tests', 'database');
const INIT_REL = path.join('scripts', 'init-supabase.sql');
const DATABASE = 'sandbox';
const SCRATCH_ROOT = '/tmp/codex-db-behavior';
const LABEL_MANAGED = 'codex.postgres-sandbox.managed';
const LABEL_SANDBOX_ID = 'codex.postgres-sandbox.id';
// Frozen set equality: a renamed, missing or extra SQL behaviour test is a
// refusal, never an implicit re-baseline of the runner.
const BEHAVIOR_TEST_FILES = Object.freeze([
  'active-project-connection-guard.sql',
  'attachment-cleanup-recovery.sql',
  'attachment-restore-hold-release.sql',
  'blackbox-owner-lifecycle-policy.sql',
  'blackbox-owner-revision-delta.sql',
  'blackbox-updated-at-write-invariant.sql',
  'bounded-maintenance.sql',
  'cleanup-dispatch-correlation.sql',
  'connection-identity-pre-request-private-hook.sql',
  'connection-tombstone-insert-guard.sql',
  'database-chain-access-matrix.sql',
  'fresh-optional-rls-event-hook.sql',
  'graph-integrity-delete-baseline.sql',
  'internal-rpc-acl-retirement.sql',
  'offline-command-retry.sql',
  'offline-command-tombstone-receipt.sql',
  'owner-deleted-project-tombstone-read.sql',
  'read-surface-acl-convergence-preconditions.sql',
  'read-surface-acl-convergence.sql',
  'replay-identity.sql',
  'routine-completion-identity-regression.sql',
  'storage-policy-access-matrix.sql',
  'sync-command-domain-tombstone-admission.sql',
  'sync-command-projection-tombstone-parity.sql',
  'task-active-project-guard.sql',
  'task-content-type-guard.sql',
  'task-delete-connection-cascade.sql',
  'task-delete-input-bound.sql',
  'task-metadata-null-equivalence.sql',
  'task-mutation-semantic.sql',
  'task-structure-claim-retention.sql',
  'task-structure-claim-write-fences.sql',
  'trigger-helper-acl.sql',
  'vault-helper-owner-only.sql',
  'widget-black-box-canonical-ack.sql',
  'widget-bootstrap-tickets.test.sql',
  'widget-focus-notify-expected-minutes.sql',
  'widget-focus-receipt-generation.sql',
  'widget-notify-bounded-devices.sql',
  'widget-notify-durable-outbox.sql',
  'widget-register-atomic-generation.sql',
  'widget-register-owner-history-generation.sql',
  'widget-rollout-compatibility.test.sql',
  'widget-rotate-receipts.sql',
  'widget-summary-binding-finalize.sql',
  'widget-summary-completed-dock.sql',
  'widget-summary-focus-lifecycle.sql',
  'widget-uninstall-settlement.sql',
]);
const DEFAULT_EXPECT_COUNT = BEHAVIOR_TEST_FILES.length;
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 90000;
const MAX_CAPTURE_CHARS = 4000;
const FULL_ID = /^[a-f0-9]{64}$/;
const SANDBOX_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const FORBIDDEN_DOCKER_SUBCOMMANDS = new Set(['container', 'stop', 'start', 'restart', 'kill', 'rm', 'rmi', 'prune', 'pause', 'unpause']);

// Minimal inspect template: NO .Config.Env. Only identity/isolation fields.
const INSPECT_FORMAT = '{"Id":{{json .Id}},"Name":{{json .Name}},"Image":{{json .Image}},"Config":{"Labels":{{json .Config.Labels}}},"State":{"Running":{{json .State.Running}},"Status":{{json .State.Status}}},"Mounts":{{json .Mounts}},"HostConfig":{"NetworkMode":{{json .HostConfig.NetworkMode}},"RestartPolicy":{{json .HostConfig.RestartPolicy}},"PortBindings":{{json .HostConfig.PortBindings}}}}';

// Read-only preflight. Proves the target is the prepared sandbox and fingerprints
// the current schema so the caller can bind the run to a prepared source.
const PREFLIGHT_SQL = `SELECT json_build_object(
 'database', current_database(),
 'nanoflowApp', (to_regclass('public.projects') IS NOT NULL AND to_regclass('public.tasks') IS NOT NULL AND to_regclass('public.sync_operation_log') IS NOT NULL),
 'authUid', to_regprocedure('auth.uid()') IS NOT NULL,
 'authUsers', to_regclass('auth.users') IS NOT NULL,
 'storageObjects', to_regclass('storage.objects') IS NOT NULL,
 'storageBuckets', to_regclass('storage.buckets') IS NOT NULL,
 'vaultSecrets', to_regclass('vault.decrypted_secrets') IS NOT NULL,
 'roles', (SELECT count(*)=3 FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')),
 'fingerprint', (
   SELECT md5(coalesce(string_agg(sig, E'\\n' ORDER BY sig), '')) FROM (
     SELECT 'f:'||p.oid::regprocedure::text||':'||md5(pg_get_functiondef(p.oid)) AS sig
       FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.prokind='f'
     UNION ALL
     SELECT 'r:'||c.oid::regclass::text||':'||c.relkind::text
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','v','m','p')
     UNION ALL
     SELECT 'g:'||t.tgrelid::regclass::text||':'||t.tgname FROM pg_trigger t WHERE NOT t.tgisinternal
     UNION ALL
     SELECT 'p:'||pol.schemaname||'.'||pol.tablename||'.'||pol.policyname FROM pg_policies pol WHERE pol.schemaname='public'
   ) s
 )
);`;

const HELP = `run-database-behavior-tests.cjs

Runs every SQL behaviour test in supabase/tests/database against an existing,
explicitly task-owned managed PostgreSQL sandbox.
Some suites deliberately COMMIT synthetic fixtures. Use a fresh, caller-reset
sandbox per full run; do not assume rollback-only or repeatability without reset.

Required:
  --container-id <64-lowercase-hex>       full Docker container ID
  --expect-sandbox-id <uuid>              exact codex.postgres-sandbox.id label value
  --expect-container-name <name>          exact Docker container name
  --report-dir <absolute path>            report directory OUTSIDE the repository

Optional:
  --repo-root <absolute path>             default: this checkout
  --expect-init-sha256 <hex>              default: SHA-256 of scripts/init-supabase.sql
  --expect-schema-fingerprint <hex>       bind run to a prepared schema fingerprint
  --source-head <sha>                     default: git rev-parse HEAD
  --expect-count <n>                      default: ${DEFAULT_EXPECT_COUNT}
  --timeout-ms <n>                        host bound per test (default ${DEFAULT_TIMEOUT_MS})
  --statement-timeout-ms <n>              server bound per statement (default ${DEFAULT_STATEMENT_TIMEOUT_MS})
  --database <name>                       only "sandbox" is accepted
  --plan                                  enumerate and print the plan; no Docker execution
  --help

Safety contract:
  * The container must be running, network=none, restart=no, no port bindings,
    no bind mounts, and carry both managed sandbox labels with the expected id.
  * The database is fixed to "sandbox" and is never reset or bootstrapped here.
    Frozen bootstrap is never applied to an existing application.
  * This runner never starts, stops, restarts, kills, removes or prunes any
    container. Creation, schema preparation and teardown (retaining data) are
    the caller's responsibility per docs/docker-local-test-lifecycle.md.
  * Each .sql file is copied into /tmp/codex-db-behavior/<runId>/ with docker cp
    (argv, no shell), SHA-256 verified container-side, then executed with
    psql -h /tmp -X -v ON_ERROR_STOP=1 -U postgres -d sandbox.
  * A report with every test hash, source HEAD and exit code is written to
    --report-dir. Any failure makes the aggregate exit code nonzero.
`;

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function realpathSafe(fsApi, target) {
  try {
    const fn = fsApi.realpathSync && fsApi.realpathSync.native ? fsApi.realpathSync.native : fsApi.realpathSync;
    return fn ? fn.call(fsApi, target) : path.resolve(target);
  } catch {
    return path.resolve(target);
  }
}

function isContained(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function truncateTail(value) {
  const text = String(value == null ? '' : value)
    .replace(/PGPASSWORD=[^\s;]+/gi, 'PGPASSWORD=<redacted>')
    .replace(/password=[^\s;]+/gi, 'password=<redacted>');
  return text.length > MAX_CAPTURE_CHARS ? text.slice(-MAX_CAPTURE_CHARS) : text;
}

function parseArgs(argv) {
  const values = { plan: false, help: false, database: DATABASE };
  const errors = [];
  const valueFlags = new Set([
    'container-id', 'expect-sandbox-id', 'expect-container-name', 'report-dir',
    'expect-init-sha256', 'expect-schema-fingerprint', 'timeout-ms',
    'statement-timeout-ms', 'repo-root', 'source-head', 'expect-count', 'database',
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === '--plan') { values.plan = true; continue; }
    if (raw === '--help' || raw === '-h') { values.help = true; continue; }
    if (!raw.startsWith('--')) { errors.push(`ARG_UNEXPECTED:${raw}`); continue; }
    const eq = raw.indexOf('=');
    const key = eq >= 0 ? raw.slice(2, eq) : raw.slice(2);
    if (!valueFlags.has(key)) { errors.push(`ARG_UNKNOWN:--${key}`); continue; }
    let value;
    if (eq >= 0) value = raw.slice(eq + 1);
    else if (index + 1 < argv.length && !argv[index + 1].startsWith('--')) value = argv[++index];
    if (value == null || value === '') { errors.push(`ARG_VALUE_MISSING:--${key}`); continue; }
    values[key] = value;
  }
  return { values, errors };
}

function enumerateTestFiles(repoRoot, fsApi) {
  const dir = path.join(repoRoot, TEST_DIR_REL);
  if (!fsApi.existsSync(dir)) return { error: 'TEST_DIR_MISSING:supabase/tests/database' };
  const realDir = realpathSafe(fsApi, dir);
  const names = fsApi.readdirSync(dir).filter(name => name.endsWith('.sql')).sort();
  const files = [];
  for (const name of names) {
    const absolute = path.join(dir, name);
    const stat = fsApi.lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink()) return { error: `TEST_FILE_NOT_REGULAR:${name}` };
    const real = realpathSafe(fsApi, absolute);
    if (!isContained(realDir, real) || !isContained(realpathSafe(fsApi, repoRoot), real)) {
      return { error: `TEST_FILE_ESCAPES_ROOT:${name}` };
    }
    const bytes = fsApi.readFileSync(real);
    files.push({ name, path: real, sha256: sha256(bytes), sourceBytes: bytes.length });
  }
  return { files, dir: realDir };
}

function validateInspect(identity, options) {
  const labels = (identity && identity.Config && identity.Config.Labels) || {};
  const name = String((identity && identity.Name) || '').replace(/^\//, '');
  const check = (ok, code, message) => (ok ? null : { code, message });
  return [
    check(identity && identity.Id === options.containerId, 'CONTAINER_ID_MISMATCH', 'verified container Id does not match --container-id'),
    check(name === options.containerName, 'CONTAINER_NAME_MISMATCH', `container name "${name}" does not match expected "${options.containerName}"`),
    check(labels[LABEL_MANAGED] === 'true', 'SANDBOX_MANAGED_LABEL_MISSING', `label ${LABEL_MANAGED}=true is required`),
    check(labels[LABEL_SANDBOX_ID] === options.sandboxId, 'SANDBOX_ID_LABEL_MISMATCH', `label ${LABEL_SANDBOX_ID} does not match --expect-sandbox-id`),
    check(identity && identity.State && identity.State.Running === true, 'SANDBOX_NOT_RUNNING', 'sandbox container is not running'),
    check(identity && identity.HostConfig && identity.HostConfig.NetworkMode === 'none', 'SANDBOX_NETWORK_NOT_NONE', 'sandbox must run with network=none'),
    check(identity && identity.HostConfig && identity.HostConfig.RestartPolicy && identity.HostConfig.RestartPolicy.Name === 'no', 'SANDBOX_RESTART_POLICY_NOT_NO', 'sandbox must run with restart=no'),
    check(identity && identity.HostConfig && identity.HostConfig.PortBindings && Object.keys(identity.HostConfig.PortBindings).length === 0, 'SANDBOX_PORT_BINDINGS_PRESENT', 'sandbox must not publish ports'),
    check(!(identity && Array.isArray(identity.Mounts) && identity.Mounts.some(mount => mount && mount.Type === 'bind')), 'SANDBOX_BIND_MOUNT_PRESENT', 'sandbox must not use bind mounts'),
  ].filter(Boolean);
}

function psqlArgs(destination, extra = []) {
  return ['psql', '-h', '/tmp', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', DATABASE, '-p', '5432', ...extra, ...(destination ? ['-f', destination] : [])];
}

function dockerRunArgs(containerId, destination, statementTimeoutMs) {
  return ['exec', '-e', 'PGCONNECT_TIMEOUT=5', '-e', `PGOPTIONS=-c statement_timeout=${statementTimeoutMs}`, containerId, ...psqlArgs(destination)];
}

function defaultExec(file, args, options = {}) {
  const result = spawnSync(file, args, {
    encoding: 'utf8',
    timeout: options.timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  const errorCode = result.error ? String(result.error.code || result.error.message || 'SPAWN_ERROR') : null;
  return {
    status: typeof result.status === 'number' ? result.status : null,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    timedOut: errorCode === 'ETIMEDOUT' || result.signal === 'SIGTERM',
    errorCode,
  };
}

function defaultReadSourceHead(repoRoot) {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', timeout: 5000, windowsHide: true });
  return result.status === 0 ? String(result.stdout || '').trim() : 'UNKNOWN';
}

function makeRunId(date) {
  const stamp = date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

function writeReport(fsApi, reportDir, report) {
  fsApi.mkdirSync(reportDir, { recursive: true });
  const file = path.join(reportDir, `run-database-behavior-tests-${report.runId}.json`);
  const temp = `${file}.${process.pid}.tmp`;
  fsApi.writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8' });
  fsApi.renameSync(temp, file);
  return file;
}

function runCli(argv, deps = {}) {
  const fsApi = deps.fs || fsDefault;
  const now = deps.now || Date.now;
  const clock = deps.clock || (() => new Date());
  const readSourceHead = deps.readSourceHead || defaultReadSourceHead;
  const execRaw = deps.exec || defaultExec;
  const exec = (file, args, options) => {
    if (FORBIDDEN_DOCKER_SUBCOMMANDS.has(args[0]) && file === 'docker') {
      throw Object.assign(new Error(`forbidden docker subcommand: ${args[0]}`), { code: 'FORBIDDEN_DOCKER_SUBCOMMAND' });
    }
    return execRaw(file, args, options);
  };

  const parsed = parseArgs(argv);
  const values = parsed.values;
  if (values.help) return { exitCode: 0, report: null, reportPath: null, help: HELP };

  const runId = makeRunId(clock());
  const refusals = parsed.errors.map(error => ({ code: error.split(':')[0], message: error }));
  const addRefusal = (code, message) => refusals.push({ code, message });

  const repoRoot = path.resolve(values['repo-root'] || DEFAULT_REPO_ROOT);
  const containerId = String(values['container-id'] || '');
  const sandboxId = String(values['expect-sandbox-id'] || '');
  const containerName = String(values['expect-container-name'] || '');
  const expectedCount = values['expect-count'] == null ? DEFAULT_EXPECT_COUNT : Number(values['expect-count']);
  const timeoutMs = values['timeout-ms'] == null ? DEFAULT_TIMEOUT_MS : Number(values['timeout-ms']);
  const statementTimeoutMs = values['statement-timeout-ms'] == null ? DEFAULT_STATEMENT_TIMEOUT_MS : Number(values['statement-timeout-ms']);

  if (!fsApi.existsSync(repoRoot)) addRefusal('REPO_ROOT_MISSING', `repository root does not exist: ${repoRoot}`);
  if (!containerId) addRefusal('CONTAINER_ID_REQUIRED', '--container-id <64-lowercase-hex> is required');
  else if (!FULL_ID.test(containerId)) addRefusal('CONTAINER_ID_INVALID', 'container ID must be the full 64-character lowercase hex ID');
  if (!sandboxId) addRefusal('SANDBOX_ID_REQUIRED', '--expect-sandbox-id <uuid> is required');
  else if (!SANDBOX_UUID.test(sandboxId)) addRefusal('SANDBOX_ID_INVALID', 'sandbox id must be a UUID');
  if (!containerName) addRefusal('CONTAINER_NAME_REQUIRED', '--expect-container-name is required');
  else if (!CONTAINER_NAME.test(containerName)) addRefusal('CONTAINER_NAME_INVALID', 'container name has invalid characters');
  if (String(values.database) !== DATABASE) addRefusal('DATABASE_FIXED_SANDBOX', 'only database "sandbox" is accepted');
  if (!Number.isInteger(expectedCount) || expectedCount <= 0) addRefusal('EXPECT_COUNT_INVALID', '--expect-count must be a positive integer');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000) addRefusal('TIMEOUT_INVALID', '--timeout-ms must be an integer >= 1000');
  if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 500) addRefusal('STATEMENT_TIMEOUT_INVALID', '--statement-timeout-ms must be an integer >= 500');
  if (Number.isInteger(timeoutMs) && Number.isInteger(statementTimeoutMs) && statementTimeoutMs >= timeoutMs) {
    addRefusal('STATEMENT_TIMEOUT_NOT_BOUNDED', '--statement-timeout-ms must be lower than --timeout-ms');
  }

  const reportDirRaw = values['report-dir'] ? String(values['report-dir']) : '';
  let reportDir = null;
  if (!reportDirRaw) addRefusal('REPORT_DIR_REQUIRED', '--report-dir <absolute path outside the repository> is required');
  else if (!path.isAbsolute(reportDirRaw)) addRefusal('REPORT_DIR_NOT_ABSOLUTE', '--report-dir must be an absolute path');
  else {
    const requested = path.resolve(reportDirRaw);
    // Resolve the nearest existing ancestor too: a missing leaf below a junction
    // must not bypass the no-repository-output boundary.
    let ancestor = requested;
    while (!fsApi.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
    const resolved = path.resolve(realpathSafe(fsApi, ancestor), path.relative(ancestor, requested));
    if (isContained(realpathSafe(fsApi, repoRoot), resolved) || isContained(repoRoot, requested)) {
      addRefusal('REPORT_DIR_INSIDE_REPOSITORY', 'report directory must be outside the repository');
      // Rejected output locations must never receive even a refusal report.
    } else reportDir = resolved;
  }

  const enumeration = fsApi.existsSync(repoRoot) ? enumerateTestFiles(repoRoot, fsApi) : { error: 'TEST_DIR_MISSING' };
  const files = enumeration.files || [];
  if (enumeration.error) addRefusal('ENUMERATION_FAILED', enumeration.error);
  else if (files.length !== expectedCount) addRefusal('ENUMERATION_MISMATCH', `expected ${expectedCount} SQL tests, found ${files.length}`);
  else if (expectedCount === DEFAULT_EXPECT_COUNT && files.some((file, index) => file.name !== BEHAVIOR_TEST_FILES[index])) {
    const firstMismatch = files.findIndex((file, index) => file.name !== BEHAVIOR_TEST_FILES[index]);
    addRefusal('ENUMERATION_MISMATCH', `SQL test set drifted from the frozen manifest at ${files[firstMismatch]?.name || 'end'}`);
  }

  let initSha256 = null;
  const initPath = path.join(repoRoot, INIT_REL);
  if (!fsApi.existsSync(initPath)) addRefusal('SCHEMA_SOURCE_MISSING', 'scripts/init-supabase.sql is missing');
  else initSha256 = sha256(fsApi.readFileSync(initPath));
  const expectedInitSha256 = values['expect-init-sha256'] ? String(values['expect-init-sha256']).toLowerCase() : initSha256;
  if (expectedInitSha256 && initSha256 && expectedInitSha256 !== initSha256) {
    addRefusal('SCHEMA_SOURCE_MISMATCH', '--expect-init-sha256 does not match the current init source');
  }
  const expectedFingerprint = values['expect-schema-fingerprint'] ? String(values['expect-schema-fingerprint']).toLowerCase() : null;
  if (expectedFingerprint && !/^[a-f0-9]{32}$/.test(expectedFingerprint)) {
    addRefusal('SCHEMA_FINGERPRINT_INVALID', '--expect-schema-fingerprint must be 32 hex characters');
  }

  const baseReport = {
    schemaVersion: 1,
    tool: 'run-database-behavior-tests',
    mode: values.plan ? 'plan' : 'execute',
    runId,
    generatedAt: clock().toISOString(),
    repoRoot,
    sourceHead: values['source-head'] ? String(values['source-head']) : null,
    initSha256,
    expectedInitSha256,
    schemaFingerprint: null,
    expectedSchemaFingerprint: expectedFingerprint,
    sandbox: {
      containerId,
      expectedSandboxId: sandboxId,
      expectedContainerName: containerName,
      database: DATABASE,
      requiredNetwork: 'none',
      requiredRestart: 'no',
    },
    expectedCount,
    enumeratedCount: files.length,
    results: [],
    refusals,
    limits: [
      'runner never creates, starts, stops, resets or removes containers',
      'caller prepares schema (current init) and retains data on teardown',
      'host timeout kills the docker exec client; PGOPTIONS statement_timeout bounds server work',
      'some suites commit fixtures; caller resets and prepares a fresh sandbox per complete run',
      'synthetic sandbox only; not production proof',
    ],
  };

  if (baseReport.sourceHead == null && refusals.length === 0) baseReport.sourceHead = String(readSourceHead(repoRoot) || 'UNKNOWN');

  if (refusals.length > 0) {
    const report = { ...baseReport, status: 'REFUSED' };
    let reportPath = null;
    if (reportDir) {
      try { reportPath = writeReport(fsApi, reportDir, report); } catch (error) { report.reportWriteError = String(error && error.message || error); }
    }
    return { exitCode: 1, report, reportPath };
  }

  const planEntries = files.map(file => {
    const destination = `${SCRATCH_ROOT}/${runId}/${file.name}`;
    return {
      name: file.name,
      sha256: file.sha256,
      sourceBytes: file.sourceBytes,
      destination,
      dockerCopy: ['cp', file.path, `${containerId}:${destination}`],
      dockerRun: dockerRunArgs(containerId, destination, statementTimeoutMs),
    };
  });

  if (values.plan) {
    const report = { ...baseReport, status: 'PLAN', results: planEntries, summary: { total: files.length, passed: 0, failed: 0, timedOut: 0, aborted: 0 } };
    const reportPath = writeReport(fsApi, reportDir, report);
    return { exitCode: 0, report, reportPath };
  }

  const inspect = exec('docker', ['inspect', '--format', INSPECT_FORMAT, containerId], { timeoutMs: 15000 });
  if (inspect.status !== 0 || !inspect.stdout.trim()) {
    const report = { ...baseReport, status: 'REFUSED', refusals: [{ code: 'CONTAINER_INSPECT_FAILED', message: truncateTail(inspect.stderr || inspect.errorCode || 'docker inspect failed') }] };
    const reportPath = writeReport(fsApi, reportDir, report);
    return { exitCode: 1, report, reportPath };
  }
  let identity;
  try { identity = JSON.parse(inspect.stdout); } catch { identity = null; }
  if (!identity) {
    const report = { ...baseReport, status: 'REFUSED', refusals: [{ code: 'CONTAINER_INSPECT_UNPARSEABLE', message: 'docker inspect output is not JSON' }] };
    const reportPath = writeReport(fsApi, reportDir, report);
    return { exitCode: 1, report, reportPath };
  }
  const identityRefusals = validateInspect(identity, { containerId, sandboxId, containerName });
  if (identityRefusals.length > 0) {
    const report = { ...baseReport, status: 'REFUSED', refusals: identityRefusals };
    const reportPath = writeReport(fsApi, reportDir, report);
    return { exitCode: 1, report, reportPath };
  }

  const preflight = exec('docker', ['exec', '-e', 'PGCONNECT_TIMEOUT=5', containerId, ...psqlArgs(null, ['-A', '-t', '-c', PREFLIGHT_SQL])], { timeoutMs: 30000 });
  if (preflight.status !== 0) {
    const report = { ...baseReport, status: 'REFUSED', refusals: [{ code: 'PREFLIGHT_FAILED', message: truncateTail(preflight.stderr || preflight.errorCode || 'preflight psql failed') }] };
    const reportPath = writeReport(fsApi, reportDir, report);
    return { exitCode: 1, report, reportPath };
  }
  let prepared = null;
  const preflightLine = String(preflight.stdout || '').split(/\r?\n/).filter(line => line.trim().startsWith('{')).pop();
  try { prepared = preflightLine ? JSON.parse(preflightLine) : null; } catch { prepared = null; }
  const preflightRefusals = [];
  if (!prepared) preflightRefusals.push({ code: 'PREFLIGHT_UNPARSEABLE', message: 'preflight psql did not return JSON' });
  else {
    if (prepared.database !== DATABASE) preflightRefusals.push({ code: 'PREFLIGHT_DATABASE_MISMATCH', message: `connected database is "${prepared.database}", expected "sandbox"` });
    const platform = ['authUid', 'authUsers', 'storageObjects', 'storageBuckets', 'vaultSecrets', 'roles'].filter(key => prepared[key] !== true);
    if (platform.length > 0) preflightRefusals.push({ code: 'PREFLIGHT_PLATFORM_MISSING', message: `missing Supabase platform prerequisites: ${platform.join(', ')}` });
    if (prepared.nanoflowApp !== true) preflightRefusals.push({ code: 'PREFLIGHT_NOT_PREPARED', message: 'sandbox does not contain the prepared NanoFlow schema; frozen bootstrap is never applied to an existing application' });
    if (expectedFingerprint && String(prepared.fingerprint || '').toLowerCase() !== expectedFingerprint) {
      preflightRefusals.push({ code: 'SCHEMA_FINGERPRINT_MISMATCH', message: 'prepared schema fingerprint does not match --expect-schema-fingerprint' });
    }
    if (!/^[a-f0-9]{32}$/.test(String(prepared.fingerprint || ''))) preflightRefusals.push({ code: 'SCHEMA_FINGERPRINT_INVALID', message: 'preflight did not return a schema fingerprint' });
  }
  if (preflightRefusals.length > 0) {
    const report = { ...baseReport, status: 'REFUSED', schemaFingerprint: prepared && prepared.fingerprint || null, refusals: preflightRefusals };
    const reportPath = writeReport(fsApi, reportDir, report);
    return { exitCode: 1, report, reportPath };
  }

  const report = { ...baseReport, schemaFingerprint: prepared.fingerprint };
  const scratch = `${SCRATCH_ROOT}/${runId}`;
  const mkdir = exec('docker', ['exec', containerId, 'mkdir', '-p', scratch], { timeoutMs: 15000 });
  if (mkdir.status !== 0) {
    report.status = 'ABORTED';
    report.refusals.push({ code: 'SCRATCH_MKDIR_FAILED', message: truncateTail(mkdir.stderr || mkdir.errorCode || 'mkdir failed') });
    const reportPath = writeReport(fsApi, reportDir, report);
    return { exitCode: 1, report, reportPath };
  }

  let aborted = false;
  for (const file of files) {
    const destination = `${scratch}/${file.name}`;
    const started = now();
    const copy = exec('docker', ['cp', file.path, `${containerId}:${destination}`], { timeoutMs: 15000 });
    if (copy.status !== 0) {
      report.results.push({ name: file.name, sha256: file.sha256, status: 'ABORTED', stage: 'copy', exitCode: copy.status, timedOut: !!copy.timedOut, durationMs: now() - started, stderrTail: truncateTail(copy.stderr || copy.errorCode || '') });
      aborted = true;
      break;
    }
    const verify = exec('docker', ['exec', containerId, 'sha256sum', destination], { timeoutMs: 15000 });
    const remoteHash = verify.status === 0 ? String(verify.stdout || '').trim().split(/\s+/)[0].toLowerCase() : null;
    if (verify.status !== 0 || remoteHash !== file.sha256) {
      report.results.push({ name: file.name, sha256: file.sha256, remoteSha256: remoteHash, status: 'ABORTED', stage: 'verify', exitCode: verify.status, timedOut: !!verify.timedOut, durationMs: now() - started, stderrTail: truncateTail(verify.stderr || verify.errorCode || 'hash mismatch') });
      aborted = true;
      break;
    }
    const run = exec('docker', dockerRunArgs(containerId, destination, statementTimeoutMs), { timeoutMs });
    const timedOut = !!run.timedOut;
    const exitCode = timedOut ? 124 : (typeof run.status === 'number' ? run.status : -1);
    report.results.push({
      name: file.name,
      sha256: file.sha256,
      status: exitCode === 0 ? 'PASS' : (timedOut ? 'TIMEOUT' : 'FAIL'),
      exitCode,
      timedOut,
      durationMs: now() - started,
      psqlArgs: psqlArgs(destination),
      stdoutTail: truncateTail(run.stdout || ''),
      stderrTail: truncateTail(run.stderr || run.errorCode || ''),
    });
  }

  const passed = report.results.filter(item => item.status === 'PASS').length;
  const failed = report.results.filter(item => item.status === 'FAIL').length;
  const timedOutCount = report.results.filter(item => item.status === 'TIMEOUT').length;
  const abortedCount = report.results.filter(item => item.status === 'ABORTED').length;
  report.summary = { total: report.results.length, enumerated: files.length, passed, failed, timedOut: timedOutCount, aborted: abortedCount };
  report.status = aborted ? 'ABORTED' : (failed + timedOutCount > 0 ? 'RED' : 'GREEN');
  const reportPath = writeReport(fsApi, reportDir, report);
  const ok = report.status === 'GREEN' && report.results.length === files.length;
  return { exitCode: ok ? 0 : 1, report, reportPath };
}

function main() {
  const result = runCli(process.argv.slice(2));
  if (result.help) { process.stdout.write(result.help); return; }
  if (result.report) {
    const summary = result.report.summary || {};
    process.stdout.write(`[db-behavior] ${result.report.status} mode=${result.report.mode} enumerated=${result.report.enumeratedCount} passed=${summary.passed || 0} failed=${summary.failed || 0} timedOut=${summary.timedOut || 0} aborted=${summary.aborted || 0}\n`);
    if (result.report.refusals && result.report.refusals.length > 0) {
      for (const refusal of result.report.refusals) process.stderr.write(`[db-behavior] ${refusal.code}: ${refusal.message}\n`);
    }
    if (result.reportPath) process.stdout.write(`[db-behavior] report: ${result.reportPath}\n`);
  }
  process.exitCode = result.exitCode;
}

if (require.main === module) main();

module.exports = {
  runCli,
  parseArgs,
  enumerateTestFiles,
  validateInspect,
  isContained,
  psqlArgs,
  dockerRunArgs,
  BEHAVIOR_TEST_FILES,
  DEFAULT_EXPECT_COUNT,
  DATABASE,
  SCRATCH_ROOT,
  TEST_DIR_REL,
  INIT_REL,
};
