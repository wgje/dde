#!/usr/bin/env node
'use strict';

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isNodeCommand, readCodexCodegraphMcpConfig } = require('./codegraph-codex-config.cjs');
const {
  CODEGRAPH_DEDUP_MAINTENANCE_FOCUSED_QUERY,
} = require('./codegraph-nanoflow-dedup-query.cjs');
const {
  classifySpecializedMaintenanceQuery,
} = require('./codegraph-nanoflow-specialized-query.cjs');
const {
  OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS,
  buildNanoFlowContextOutcomeV1,
  parseNanoFlowContextOutcomeV1,
} = require('./lib/codegraph-context-outcome.cjs');

const DEFAULT_CODEGRAPH_TARGET = '@colbymchenry/codegraph@1.6.2';
const REQUIRED_FRESH_FALLBACK_ENV = {
  CODEGRAPH_NO_DAEMON: '1',
  CODEGRAPH_NO_WATCH: '1',
  NANOFLOW_CODEGRAPH_CONTEXT_PACK_TIMEOUT_MS: '30000',
  NANOFLOW_CODEGRAPH_STALE_WRAPPER_AUTO_RECYCLE: '0',
};
const DEFAULT_QUERY = 'ProjectShellComponent';
const DEFAULT_TIMEOUT_MS = 60_000;
const MCP_PROTOCOL_VERSION = '2025-06-18';
const WRAPPER_TIMEOUT_HEADROOM_MIN_MS = 2_500;
const WRAPPER_TIMEOUT_HEADROOM_MAX_MS = 5_000;
const TOOLING_TRIAGE_WRAPPER_TIMEOUT_RATIO = 0.75;
const WARM_OVERLAY_ADAPTER_TIMEOUT_MS = 180_000;
const WARM_OVERLAY_WRAPPER_TIMEOUT_MS = 175_000;
const PREFLIGHT_PROCESS_START_TIMEOUT_MS = 5_000;
const ANALYZE_LOG_TIMEOUT_MS = 10_000;
const ADAPTER_TIMEOUT_EXPLICIT_ENV = 'NANOFLOW_CODEGRAPH_ADAPTER_TIMEOUT_EXPLICIT';
const ADAPTER_DEADLINE_MONOTONIC_ENV = 'NANOFLOW_CODEGRAPH_ADAPTER_DEADLINE_MONOTONIC_MS';
const TOOLING_QUALITY_FOCUSED_QUERY = 'codegraph adapter context wrapper log guard sourceOrdering sourceSelection';
const TOOLING_ISSUE_REGISTRY_FOCUSED_QUERY = 'docs/codegraph-nanoflow-adaptation-issues.md codegraph nanoflow adaptation issues';

function monotonicNowMs() {
  const timeOrigin = Number(globalThis.performance?.timeOrigin);
  const monotonicNow = Number(globalThis.performance?.now?.());
  if (Number.isFinite(timeOrigin) && Number.isFinite(monotonicNow)) {
    return timeOrigin + monotonicNow;
  }
  return Date.now();
}

function remainingBudgetMs(deadlineAtMonotonicMs, nowMs = monotonicNowMs()) {
  const deadline = Number(deadlineAtMonotonicMs);
  if (!Number.isFinite(deadline)) return null;
  return Math.max(0, Math.floor(deadline - nowMs));
}
const TOOLING_TRIAGE_ANCHOR_SEGMENTS = new Set(['codegraph', 'nanoflow', 'mcp']);
const KNOWN_OVERLAY_MCP_FAILURE_CLASSES = new Set([
  OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS,
  'overlay-empty-response',
  'overlay-invalid-json-shape',
  'overlay-nonzero-exit',
  'overlay-timeout',
  'overlay-wrapper-error',
  'overlay-current-invalid',
  'overlay-error',
]);
const KNOWN_CONTEXT_MCP_FAILURE_CLASSES = new Set([
  'base-codegraph-timeout',
  'base-codegraph-timeout-overlay-only',
  'base-codegraph-error',
  'base-codegraph-unavailable',
  'base-codegraph-child-exit',
  'context-pack-entry-error',
  'context-pack-error',
  'shared-daemon-fallback-recovery-max-wait',
  'child-stdout-stream-error',
]);
function codegraphDataDirNameFor(
  root,
  environment = process.env,
  platform = process.platform,
  readProcVersion = () => fs.readFileSync('/proc/version', 'utf8'),
) {
  const raw = String(environment.CODEGRAPH_DIR || '').trim();
  if (raw) {
    const invalid = raw === '.' || raw.includes('..') || raw.includes('/') || raw.includes('\\') || path.isAbsolute(raw);
    return invalid ? '.codegraph' : raw;
  }

  const normalizedRoot = (platform === 'win32' ? path.win32.resolve(root) : path.posix.resolve(root))
    .replace(/\\/g, '/');
  const isWindowsDriveMount = /^\/mnt\/[a-z](\/|$)/i.test(normalizedRoot);
  let isWsl = false;
  if (platform === 'linux') {
    if (environment.WSL_DISTRO_NAME || environment.WSL_INTEROP) {
      isWsl = true;
    } else {
      try {
        const version = String(readProcVersion()).toLowerCase();
        isWsl = version.includes('microsoft') || version.includes('wsl');
      } catch {
        isWsl = false;
      }
    }
  }
  if (!isWsl || !isWindowsDriveMount) return '.codegraph';

  try {
    if (fs.statSync(path.join(root, '.codegraph-wsl')).isDirectory()) return '.codegraph-wsl';
  } catch {
    // Continue through the pinned CodeGraph 1.6.2 fallback order.
  }
  return fs.existsSync(path.join(root, '.codegraph', 'codegraph.db')) ? '.codegraph' : '.codegraph-wsl';
}
function codegraphDataDir(root, environment = process.env) {
  return path.join(path.resolve(root), codegraphDataDirNameFor(root, environment));
}

function canonicalCodegraphRoot(root) {
  const resolved = path.resolve(root);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    // The root normally exists; retain the resolved path when it cannot be canonicalized.
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function codegraphSocketCandidates(root, environment = process.env) {
  const canonical = canonicalCodegraphRoot(root);
  const hash = require('node:crypto').createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  if (process.platform === 'win32') return [`\\\\.\\pipe\\codegraph-${hash}`];
  const inProject = path.join(canonical, codegraphDataDirNameFor(canonical, environment), 'daemon.sock');
  const temporary = path.join(os.tmpdir(), `codegraph-${hash}.sock`);
  return inProject.length > 100 ? [temporary] : [inProject, temporary];
}

function readDaemonIdentity(root, environment = process.env) {
  const daemonPath = path.join(codegraphDataDir(root, environment), 'daemon.pid');
  try {
    const value = JSON.parse(fs.readFileSync(daemonPath, 'utf8'));
    const pid = Number(value?.pid);
    const version = String(value?.version || '');
    const socketPath = String(value?.socketPath || '');
    const startedAt = Number(value?.startedAt);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !version || !socketPath || !Number.isFinite(startedAt)) {
      return { ok: false, path: daemonPath, reason: 'invalid-daemon-identity' };
    }
    return { ok: true, path: daemonPath, pid, version, socketPath, startedAt };
  } catch {
    return { ok: false, path: daemonPath, reason: 'missing-or-invalid-daemon-identity' };
  }
}

function readProcessStartIdentity(pid, dependencies = {}) {
  const platform = dependencies.platform || process.platform;
  const spawnProcess = dependencies.spawnSync || spawnSync;
  const nowMs = typeof dependencies.nowMs === 'function' ? dependencies.nowMs : monotonicNowMs;
  if (platform === 'win32') {
    const remainingMs = remainingBudgetMs(dependencies.deadlineAtMonotonicMs, nowMs());
    if (remainingMs !== null && remainingMs <= 0) {
      return { ok: false, reason: 'process-start-budget-exhausted', timedOut: true };
    }
    const timeoutMs = remainingMs === null
      ? PREFLIGHT_PROCESS_START_TIMEOUT_MS
      : Math.max(1, Math.min(PREFLIGHT_PROCESS_START_TIMEOUT_MS, remainingMs));
    try {
      const result = spawnProcess(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`],
        { encoding: 'utf8', windowsHide: true, timeout: timeoutMs },
      );
      if (result.error?.code === 'ETIMEDOUT' || result.status !== 0) {
        const timedOut = result.error?.code === 'ETIMEDOUT';
        return {
          ok: false,
          reason: timedOut ? 'process-start-timeout' : 'process-start-unavailable',
          ...(timedOut ? { timedOut: true } : {}),
        };
      }
      const ticks = BigInt(String(result.stdout || '').trim());
      if (ticks <= 0n) return { ok: false, reason: 'process-start-invalid' };
      const epochOffsetTicks = 621355968000000000n;
      const millisecondsFromEpoch = (ticks - epochOffsetTicks) / 10_000n;
      if (millisecondsFromEpoch <= 0n || millisecondsFromEpoch > BigInt(Number.MAX_SAFE_INTEGER)) {
        return { ok: false, reason: 'process-start-invalid' };
      }
      return { ok: true, startedAtMs: Number(millisecondsFromEpoch), source: 'Get-Process.StartTime' };
    } catch (error) {
      const timedOut = error?.code === 'ETIMEDOUT';
      return {
        ok: false,
        reason: timedOut ? 'process-start-timeout' : 'process-start-unavailable',
        ...(timedOut ? { timedOut: true } : {}),
      };
    }
  }
  if (platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${Number(pid)}/stat`, 'utf8');
      const startTicks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19]);
      if (!Number.isFinite(startTicks)) return { ok: false, reason: 'process-start-invalid' };
      const uptimeMs = Number(fs.readFileSync('/proc/uptime', 'utf8').split(/\s+/)[0]) * 1_000;
      const nowMs = Date.now();
      const bootMs = nowMs - uptimeMs;
      return { ok: true, startedAtMs: bootMs + startTicks * 10, source: 'proc.stat' };
    } catch {
      return { ok: false, reason: 'process-start-unavailable' };
    }
  }
  return { ok: false, reason: 'process-start-unsupported' };
}

function readActiveCodegraphWriterLock(root, dependencies = {}) {
  const rootPath = path.resolve(root);
  const environment = dependencies.environment || process.env;
  const lockPath = path.join(codegraphDataDir(rootPath, environment), 'writer.pid');
  const isProcessAlive = dependencies.isProcessAlive || (pid => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  });
  const readProcessStart = dependencies.readProcessStartIdentity || readProcessStartIdentity;
  let value;
  try {
    value = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return { active: false, path: lockPath, pid: null, mode: null, reason: 'missing-or-invalid' };
  }
  const pid = Number(value?.pid);
  const mode = String(value?.mode || '');
  const startedAt = Number(value?.startedAt);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { active: false, path: lockPath, pid: null, mode: mode || null, reason: 'invalid-pid' };
  }
  if (mode !== 'daemon' || !Number.isFinite(startedAt) || value?.ready !== true) {
    return { active: false, path: lockPath, pid, mode: mode || null, reason: 'writer-not-daemon-ready' };
  }
  if (!isProcessAlive(pid)) {
    return { active: false, path: lockPath, pid, mode, reason: 'stale-process' };
  }
  const daemon = readDaemonIdentity(rootPath, environment);
  if (!daemon.ok) {
    return { active: false, path: lockPath, pid, mode, reason: daemon.reason, daemon };
  }
  const daemonStartDeltaMs = Math.abs(daemon.startedAt - startedAt);
  const daemonStartMatches = Number.isFinite(daemonStartDeltaMs) && daemonStartDeltaMs <= 10_000;
  if (daemon.pid !== pid || !daemonStartMatches) {
    return { active: false, path: lockPath, pid, mode, reason: 'daemon-identity-mismatch', daemon, daemonStartDeltaMs };
  }
  const processIdentity = readProcessStart(pid, dependencies);
  const processStartMatches = processIdentity.ok
    && Math.abs(processIdentity.startedAtMs - daemon.startedAt) <= 10_000;
  if (!processStartMatches) {
    return {
      active: false,
      path: lockPath,
      pid,
      mode,
      reason: processIdentity.ok ? 'daemon-process-start-mismatch' : processIdentity.reason,
      daemon,
      processIdentity,
    };
  }
  const expectedSockets = codegraphSocketCandidates(rootPath, environment);
  if (!expectedSockets.includes(daemon.socketPath)) {
    return { active: false, path: lockPath, pid, mode, reason: 'daemon-root-mismatch', daemon, expectedSockets };
  }
  return { active: true, path: lockPath, pid, mode, reason: 'live-exact-root-daemon', daemon };
}

function resolveAdapterFallbackRuntime(root, dependencies = {}) {
  const writerLock = readActiveCodegraphWriterLock(root, dependencies);
  // An indexed project must use the upstream proxy even when writer.pid is
  // absent, stale, direct or fallback-owned. Only the upstream atomic lock can
  // decide whether to create a daemon or open a read-only fallback. A local
  // precheck cannot reserve writer ownership across process startup.
  const indexed = fs.existsSync(path.join(codegraphDataDir(root, dependencies.environment || process.env), 'codegraph.db'));
  if (!indexed) {
    return {
      mode: 'direct-session',
      writerLock,
      env: {
        ...REQUIRED_FRESH_FALLBACK_ENV,
        NANOFLOW_CODEGRAPH_ALLOW_DAEMON: '0',
      },
    };
  }
  // Keep exact-root identity evidence, but delegate lock arbitration to CodeGraph.
  return {
    mode: 'shared-daemon-proxy',
    writerLock,
    env: {
      ...REQUIRED_FRESH_FALLBACK_ENV,
      CODEGRAPH_NO_DAEMON: '0',
      CODEGRAPH_NO_WATCH: '0',
      NANOFLOW_CODEGRAPH_ALLOW_DAEMON: '1',
    },
  };
}

const TOOLING_TRIAGE_SEGMENTS = new Set([
  'adapter',
  'context',
  'doctor',
  'gate',
  'guard',
  'issue',
  'issues',
  'log',
  'logs',
  'ordering',
  'output',
  'outputs',
  'quality',
  'registry',
  'result',
  'results',
  'source',
  'stdio',
  'timeout',
  'timeouts',
  'token',
  'tokens',
  'transport',
  'truncation',
  'truncated',
  'wrapper',
]);
const TOOLING_OVERLAY_QUERY_NOISE_SEGMENTS = new Set([
  'android',
  'codegraph',
  'context',
  'logger',
  'main',
  'nanoflow',
  'noise',
  'noisy',
  'ordering',
  'output',
  'outputs',
  'pack',
  'polluted',
  'polluting',
  'pollution',
  'queries',
  'query',
  'result',
  'results',
  'service',
  'source',
  'telemetry',
  'test',
  'tests',
  'testing',
  'token',
  'tokens',
  'tooling',
  'truncated',
  'truncation',
]);
const TOOLING_QUALITY_SEGMENTS = new Set([
  'duplicate',
  'duplicates',
  'quality',
  'section',
  'sections',
  'sourceordering',
  'sourceselection',
  'selection',
]);
const TOOLING_DEDUP_MAINTENANCE_ANCHOR_SEGMENTS = new Set([
  'adapter',
  'codegraph',
  'mcp',
  'nanoflow',
  'overlay',
]);
const TOOLING_DEDUP_MAINTENANCE_INTENT_SEGMENTS = new Set([
  'audit',
  'audits',
  'boundary',
  'boundaries',
  'contract',
  'contracts',
  'dedup',
  'dedupe',
  'deduplication',
  'dup',
  'duplicate',
  'duplicates',
  'duplication',
  'hotspot',
  'hotspots',
  'upstream',
]);
const TOOLING_ISSUE_REGISTRY_ANCHOR_SEGMENTS = new Set([
  'adapter',
  'adaptation',
  'codegraph',
  'nanoflow',
]);
const TOOLING_ISSUE_REGISTRY_INTENT_SEGMENTS = new Set([
  'issue',
  'issues',
  'registry',
]);
const TOOLING_ISSUE_REGISTRY_STATUS_SEGMENTS = new Set([
  'doc',
  'docs',
  'document',
  'documentation',
  'fixed',
  'gap',
  'gaps',
  'open',
  'opened',
  'quality',
  'remaining',
  'status',
  'statuses',
]);
const TOOLING_LOCALIZED_QUERY_ALIASES = [
  { pattern: /适配/, aliases: ['adapter', 'adaptation'] },
  { pattern: /问题|错误/, aliases: ['issue'] },
  { pattern: /登记|记录/, aliases: ['registry'] },
  { pattern: /文档/, aliases: ['doc'] },
  { pattern: /质量/, aliases: ['quality'] },
  { pattern: /修复/, aliases: ['fixed'] },
];

function parseArgs(argv) {
  const parsed = {
    root: process.cwd(),
    codegraphTarget: null,
    query: DEFAULT_QUERY,
    overlayQuery: null,
    overlayLimit: 20,
    overlayQueryLimit: 40,
    maxFiles: 8,
    maxFilesExplicit: false,
    json: false,
    includeOverlayJson: false,
    printOverlay: false,
    requireOverlayMatch: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    timeoutMsExplicit: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      return argv[index];
    };

    if (arg === '--root') parsed.root = next();
    else if (arg === '--codegraph-target') parsed.codegraphTarget = next();
    else if (arg === '--query') parsed.query = next();
    else if (arg === '--overlay-query') parsed.overlayQuery = next();
    else if (arg === '--overlay-limit') parsed.overlayLimit = parsePositiveInteger(next(), arg);
    else if (arg === '--overlay-query-limit') parsed.overlayQueryLimit = parsePositiveInteger(next(), arg);
    else if (arg === '--max-files') {
      parsed.maxFiles = parsePositiveInteger(next(), arg);
      parsed.maxFilesExplicit = true;
    }
    else if (arg === '--json') parsed.json = true;
    else if (arg === '--include-overlay-json') parsed.includeOverlayJson = true;
    else if (arg === '--print-overlay') parsed.printOverlay = true;
    else if (arg === '--require-overlay-match') parsed.requireOverlayMatch = true;
    else if (arg === '--timeout-ms') {
      parsed.timeoutMs = parsePositiveInteger(next(), arg);
      parsed.timeoutMsExplicit = true;
    }
    else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  parsed.root = path.resolve(parsed.root);
  if (parsed.maxFiles < 1 || parsed.maxFiles > 20) {
    throw new Error('--max-files must be an integer between 1 and 20');
  }
  return parsed;
}

function parsePositiveInteger(value, label) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

function printHelp() {
  process.stdout.write([
    'Usage: node scripts/codegraph-adapter-context.cjs [options]',
    '',
    'Starts a fresh NanoFlow CodeGraph wrapper and calls nanoflow_context_pack.',
    'Use this as the adapter-preserving fallback when the host MCP session is stale or unavailable.',
    '',
    'Options:',
    '  --root <path>                 Project root. Defaults to cwd.',
    '  --codegraph-target <target>   CodeGraph package spec or local fake script.',
    '  --query <query>               Context-pack query.',
    '  --overlay-query <query>       Overlay query for provenance JSON. Defaults to --query.',
    '  --overlay-limit <n>           Context-pack overlay limit.',
    '  --overlay-query-limit <n>     Overlay query limit.',
    '  --max-files <n>               Maximum base CodeGraph source files for nanoflow_context_pack.',
    '                                When omitted, the wrapper may auto-narrow focused tooling queries before using its default of 8.',
    '                                On base timeout, the CLI retries once with maxFiles=1.',
    '  --json                        Print context, compact overlay summary, and diagnostics as JSON.',
    '  --include-overlay-json        With --json, include full overlay JSON instead of a compact summary.',
    '  --print-overlay               In text mode, print overlay JSON after the context pack.',
    '  --require-overlay-match       Fail when the provenance overlay query is unavailable or returns zero results.',
    '  --timeout-ms <n>              Per-request timeout.',
    '                                Temporary wrapper logs are checked for critical transport failures and current source-ordering issues.',
    '',
  ].join('\n'));
}

function deriveWrapperRequestTimeoutMs(timeoutMs, options = {}) {
  const warmWorkerEnabled = options.workerEnabled === true;
  const explicit = options.timeoutMsExplicit === true;
  const callerTimeoutMs = warmWorkerEnabled && !explicit
    ? Math.max(timeoutMs, WARM_OVERLAY_ADAPTER_TIMEOUT_MS)
    : timeoutMs;
  const baseHeadroomMs = Math.min(
    WRAPPER_TIMEOUT_HEADROOM_MAX_MS,
    Math.max(WRAPPER_TIMEOUT_HEADROOM_MIN_MS, Math.floor(callerTimeoutMs * 0.1)),
  );
  const headroomMs = explicit
    ? Math.min(baseHeadroomMs, Math.max(1, Math.floor(callerTimeoutMs * 0.25)))
    : baseHeadroomMs;
  const derived = Math.max(1, callerTimeoutMs - headroomMs);
  if (warmWorkerEnabled && !explicit) {
    return Math.max(derived, WARM_OVERLAY_WRAPPER_TIMEOUT_MS);
  }
  return shouldUseFastToolingTriageTimeout(options)
    ? Math.min(derived, Math.max(1, Math.floor(timeoutMs * TOOLING_TRIAGE_WRAPPER_TIMEOUT_RATIO)))
    : derived;
}

function shouldUseFastToolingTriageTimeout(options) {
  return !options.maxFilesExplicit && isLikelyToolingTriageQuery(options.query);
}

function isLikelyToolingTriageQuery(query) {
  const segments = new Set(adapterContextQuerySegments(query));
  const hasAnchor = [...TOOLING_TRIAGE_ANCHOR_SEGMENTS].some(segment => segments.has(segment));
  const hasTriageTerm = [...TOOLING_TRIAGE_SEGMENTS].some(segment => segments.has(segment));
  return hasAnchor && hasTriageTerm;
}

function adapterContextQuerySegments(query) {
  const rawQuery = String(query ?? '');
  const segments = rawQuery
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^a-z0-9]+/i)
    .map(segment => segment.toLowerCase())
    .filter(segment => segment.length >= 2);
  return unique([
    ...segments,
    ...localizedAdapterContextQueryAliases(rawQuery),
    ...adapterContextCompoundSegments(segments),
  ]);
}

function localizedAdapterContextQueryAliases(query) {
  const text = String(query ?? '');
  return TOOLING_LOCALIZED_QUERY_ALIASES
    .filter(entry => entry.pattern.test(text))
    .flatMap(entry => entry.aliases);
}

function adapterContextCompoundSegments(segments) {
  const aliases = [];
  for (let index = 0; index < segments.length - 1; index += 1) {
    const pair = `${segments[index]}:${segments[index + 1]}`;
    if (pair === 'code:graph') aliases.push('codegraph');
    else if (pair === 'nano:flow') aliases.push('nanoflow');
    else if (pair === 'source:selection') aliases.push('sourceselection');
    else if (pair === 'source:ordering') aliases.push('sourceordering');
    else if (pair === 'low:value') aliases.push('lowvalue');
  }
  return aliases;
}

function unique(values) {
  return [...new Set(values)];
}

function focusedAdapterOverlayQuery(query) {
  const rawQuery = String(query ?? '').trim();
  if (!rawQuery || !isLikelyToolingTriageQuery(rawQuery)) {
    return rawQuery;
  }

  const segments = adapterContextQuerySegments(rawQuery);
  const issueRegistryQuery = focusedAdapterIssueRegistryQuery(rawQuery, segments);
  if (issueRegistryQuery) {
    return issueRegistryQuery;
  }
  if (isLikelyDedupMaintenanceQuery(segments)) {
    return CODEGRAPH_DEDUP_MAINTENANCE_FOCUSED_QUERY;
  }
  const specializedMaintenanceQuery = classifySpecializedMaintenanceQuery({
    segments,
    codegraphTooling: true,
    context7Documentation: segments.includes('context7'),
  }).focusedQuery;
  if (specializedMaintenanceQuery) {
    return specializedMaintenanceQuery;
  }
  if (isLikelyToolingQualityQuery(segments)) {
    return TOOLING_QUALITY_FOCUSED_QUERY;
  }
  if (!segments.some(segment => TOOLING_OVERLAY_QUERY_NOISE_SEGMENTS.has(segment))) {
    return rawQuery;
  }

  const focused = unique(segments.filter(segment => !TOOLING_OVERLAY_QUERY_NOISE_SEGMENTS.has(segment)))
    .join(' ');
  return focused.length >= 2 ? focused : rawQuery;
}

function focusedAdapterIssueRegistryQuery(rawQuery, segments = adapterContextQuerySegments(rawQuery)) {
  const normalizedQuery = String(rawQuery ?? '').toLowerCase();
  if (normalizedQuery.includes('codegraph-nanoflow-adaptation-issues')) {
    return TOOLING_ISSUE_REGISTRY_FOCUSED_QUERY;
  }
  const segmentSet = new Set(segments);
  const hasAdapterAnchor = [...TOOLING_ISSUE_REGISTRY_ANCHOR_SEGMENTS]
    .some(segment => segmentSet.has(segment));
  const hasIssueRegistryIntent = [...TOOLING_ISSUE_REGISTRY_INTENT_SEGMENTS]
    .some(segment => segmentSet.has(segment));
  const hasStatusOrDocIntent = [...TOOLING_ISSUE_REGISTRY_STATUS_SEGMENTS]
    .some(segment => segmentSet.has(segment));
  return hasAdapterAnchor && hasIssueRegistryIntent && hasStatusOrDocIntent
    ? TOOLING_ISSUE_REGISTRY_FOCUSED_QUERY
    : '';
}

function isLikelyToolingQualityQuery(segments) {
  const segmentSet = new Set(segments);
  return segments.some(segment => TOOLING_QUALITY_SEGMENTS.has(segment))
    || (segmentSet.has('low') && segmentSet.has('value') && (
      segmentSet.has('source')
      || segmentSet.has('ordering')
      || segmentSet.has('section')
      || segmentSet.has('sections')
    ));
}

function isLikelyDedupMaintenanceQuery(segments) {
  const segmentSet = new Set(segments);
  const hasAnchor = [...TOOLING_DEDUP_MAINTENANCE_ANCHOR_SEGMENTS]
    .some(segment => segmentSet.has(segment));
  const hasMaintenanceIntent = [...TOOLING_DEDUP_MAINTENANCE_INTENT_SEGMENTS]
    .some(segment => segmentSet.has(segment));
  const hasStrongMaintenanceIntent = [
    'audit',
    'audits',
    'boundary',
    'boundaries',
    'contract',
    'contracts',
    'dedup',
    'dedupe',
    'deduplication',
    'hotspot',
    'hotspots',
    'upstream',
  ].some(segment => segmentSet.has(segment));
  return hasAnchor && hasMaintenanceIntent && hasStrongMaintenanceIntent;
}

function resolveWrapperInvocation(options) {
  const wrapperScriptPath = resolveExactRootWrapperScript(options.root);
  if (options.codegraphTarget) {
    return {
      wrapperScriptPath,
      codegraphTarget: options.codegraphTarget,
      codegraphArgs: ['serve', '--mcp', '--path', options.root],
      configEnv: {},
      configScope: 'cli-override',
      configPath: null,
      configContractOverride: false,
      configContractMismatches: [],
    };
  }

  const codexConfig = readCodexCodegraphMcpConfig(options.root);
  if (process.env.NANOFLOW_CODEGRAPH_CODEX_CONFIG && !codexConfig.exists) {
    throw new Error(`Codex MCP config not found: ${codexConfig.path}`);
  }
  if (codexConfig.parseError && process.env.NANOFLOW_CODEGRAPH_CODEX_CONFIG) {
    throw new Error(`Unsupported Codex MCP config in ${codexConfig.path}: ${codexConfig.parseError}`);
  }
  if (codexConfig.server && codexConfig.scope === 'project' && !codexConfig.appliesToRoot) {
    throw new Error(`Active project Codex CodeGraph config does not apply to ${path.resolve(options.root)}: ${codexConfig.path}`);
  }
  if (codexConfig.server) {
    const args = Array.isArray(codexConfig.server.args) ? codexConfig.server.args : [];
    if (!isNodeCommand(codexConfig.server.command) || args.length < 2) {
      throw new Error(`Unsupported Codex MCP config in ${codexConfig.path}`);
    }
    const configuredTarget = replaceWorkspaceFolder(args[1], options.root);
    const configuredWrapperScriptPath = replaceWorkspaceFolder(args[0], options.root);
    const configuredEnv = resolveConfigEnv(codexConfig.server.env ?? {});
    const configuredCodegraphArgs = args.slice(2)
      .map(arg => replaceWorkspaceFolder(arg, options.root));
    const resolvedCodegraphArgs = resolveCodegraphArgs(args.slice(2), options.root);
    const configContractMismatches = codexConfig.scope === 'override'
      ? []
      : freshFallbackConfigContractMismatches(
          configuredTarget,
          configuredEnv,
          configuredWrapperScriptPath,
          configuredCodegraphArgs,
          options.root,
        );
    const configContractOverride = configContractMismatches.length > 0;
    return {
      wrapperScriptPath,
      configuredWrapperScriptPath,
      codegraphTarget: configContractOverride ? DEFAULT_CODEGRAPH_TARGET : configuredTarget,
      codegraphArgs: resolvedCodegraphArgs,
      configEnv: configContractOverride
        ? { ...configuredEnv, ...REQUIRED_FRESH_FALLBACK_ENV }
        : configuredEnv,
      configScope: codexConfig.scope ?? null,
      configPath: codexConfig.path ?? null,
      configContractOverride,
      configContractMismatches,
    };
  }

  return {
    wrapperScriptPath,
    configuredWrapperScriptPath: null,
    codegraphTarget: DEFAULT_CODEGRAPH_TARGET,
    codegraphArgs: ['serve', '--mcp', '--path', options.root],
    configEnv: { ...REQUIRED_FRESH_FALLBACK_ENV },
    configScope: codexConfig.scope ?? null,
    configPath: codexConfig.path ?? null,
    configContractOverride: false,
    configContractMismatches: [],
  };
}

function freshFallbackConfigContractMismatches(
  codegraphTarget,
  configEnv,
  configuredWrapperScriptPath,
  codegraphArgs,
  root,
) {
  const mismatches = [];
  const expectedWrapperScriptPath = path.join(root, 'scripts', 'codegraph-nanoflow-mcp-stdio.cjs');
  if (!samePath(configuredWrapperScriptPath, expectedWrapperScriptPath)) {
    mismatches.push({
      field: 'wrapperScriptPath',
      expected: expectedWrapperScriptPath,
      actual: configuredWrapperScriptPath,
    });
  }
  const actualProjectPath = pathArgument(codegraphArgs);
  if (!actualProjectPath || !samePath(actualProjectPath, root)) {
    mismatches.push({
      field: 'codegraphArgs.path',
      expected: path.resolve(root),
      actual: actualProjectPath,
    });
  }
  if (codegraphTarget !== DEFAULT_CODEGRAPH_TARGET) {
    mismatches.push({
      field: 'codegraphTarget',
      expected: DEFAULT_CODEGRAPH_TARGET,
      actual: codegraphTarget,
    });
  }
  for (const [key, expected] of Object.entries(REQUIRED_FRESH_FALLBACK_ENV)) {
    const actual = typeof configEnv[key] === 'string' ? configEnv[key] : null;
    if (actual !== expected) {
      mismatches.push({ field: `env.${key}`, expected, actual });
    }
  }
  return mismatches;
}

function replaceWorkspaceFolder(value, root) {
  return String(value).replaceAll('${workspaceFolder}', root);
}

function resolveExactRootWrapperScript(root) {
  const resolvedRoot = path.resolve(root);
  const wrapperScriptPath = path.join(resolvedRoot, 'scripts', 'codegraph-nanoflow-mcp-stdio.cjs');
  let realRoot;
  let realWrapperScriptPath;
  try {
    realRoot = fs.realpathSync.native(resolvedRoot);
    realWrapperScriptPath = fs.realpathSync.native(wrapperScriptPath);
  } catch {
    throw new Error(`Exact-root CodeGraph wrapper is unavailable: ${wrapperScriptPath}`);
  }
  let wrapperStat;
  try {
    wrapperStat = fs.statSync(realWrapperScriptPath);
  } catch {
    throw new Error(`Exact-root CodeGraph wrapper is unavailable: ${wrapperScriptPath}`);
  }
  if (!wrapperStat.isFile() || !isPathInside(realRoot, realWrapperScriptPath)) {
    throw new Error(`Exact-root CodeGraph wrapper escapes requested root: ${wrapperScriptPath}`);
  }
  return wrapperScriptPath;
}

function resolveCodegraphArgs(args, root) {
  const resolvedRoot = path.resolve(root);
  const resolvedArgs = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = replaceWorkspaceFolder(args[index], resolvedRoot);
    if (arg === '--path' || arg === '-p') {
      if (index + 1 < args.length) index += 1;
      continue;
    }
    if (arg.startsWith('--path=') || arg.startsWith('-p=')) continue;
    resolvedArgs.push(arg);
  }
  resolvedArgs.push('--path', resolvedRoot);
  return resolvedArgs;
}

function isPathInside(root, candidate) {
  const relativePath = path.relative(root, candidate);
  return relativePath === '' || (
    relativePath !== '..'
    && !relativePath.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relativePath)
  );
}

function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

function pathArgument(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if ((arg === '--path' || arg === '-p') && index + 1 < args.length) {
      return args[index + 1];
    }
    if (arg.startsWith('--path=')) return arg.slice('--path='.length);
    if (arg.startsWith('-p=')) return arg.slice('-p='.length);
  }
  return null;
}

function readWrapperLogEvents(logPath) {
  let contents;
  try {
    contents = fs.readFileSync(logPath, 'utf8');
  } catch {
    throw new Error(`Exact-root wrapper evidence is unavailable: ${logPath}`);
  }
  return contents.split(/\r?\n/).filter(Boolean).flatMap(line => {
    try {
      const event = JSON.parse(line);
      return event && typeof event === 'object' && !Array.isArray(event) ? [event] : [];
    } catch {
      return [];
    }
  });
}

function verifyExactRootWrapperEvidence(logPath, root, expectedWrapperScriptPath) {
  const events = readWrapperLogEvents(logPath);
  const wrapperStart = events.filter(event => event.event === 'wrapper.start').at(-1);
  if (!wrapperStart) {
    throw new Error(`Exact-root wrapper evidence is missing wrapper.start: ${logPath}`);
  }
  if (!samePath(wrapperStart.scriptPath, expectedWrapperScriptPath)) {
    throw new Error([
      'Exact-root wrapper mismatch.',
      `expectedWrapper=${expectedWrapperScriptPath}`,
      `actualWrapper=${wrapperStart.scriptPath ?? 'missing'}`,
    ].join(' '));
  }
  if (!samePath(wrapperStart.projectRoot, root)) {
    throw new Error([
      'Exact-root project root mismatch.',
      `expectedRoot=${path.resolve(root)}`,
      `actualRoot=${wrapperStart.projectRoot ?? 'missing'}`,
    ].join(' '));
  }
  const actualCodegraphRoot = pathArgument(wrapperStart.codegraphArgs ?? []);
  if (!samePath(actualCodegraphRoot, root)) {
    throw new Error([
      'Exact-root CodeGraph path mismatch.',
      `expectedRoot=${path.resolve(root)}`,
      `actualCodegraphPath=${actualCodegraphRoot ?? 'missing'}`,
    ].join(' '));
  }
  return {
    requestedRoot: path.resolve(root),
    wrapperScriptPath: wrapperStart.scriptPath,
    projectRoot: wrapperStart.projectRoot,
    codegraphRoot: actualCodegraphRoot,
  };
}

function verifyExactRootOverlayEvidence(logPath, root, wrapperEvidence) {
  const events = readWrapperLogEvents(logPath);
  const overlayStart = events.filter(event => event.event === 'overlay.query.start').at(-1);
  if (!overlayStart) {
    throw new Error(`Exact-root overlay evidence is missing overlay.query.start: ${logPath}`);
  }
  const expectedSelectorPath = path.join(root, '.codegraph', 'nanoflow-generations', 'CURRENT.json');
  const actualSelectorPath = overlayStart.overlayFile?.path;
  if (!samePath(actualSelectorPath, expectedSelectorPath)) {
    throw new Error([
      'Exact-root overlay selector mismatch.',
      `expectedSelector=${expectedSelectorPath}`,
      `actualSelector=${actualSelectorPath ?? 'missing'}`,
    ].join(' '));
  }
  return {
    ...wrapperEvidence,
    overlaySelectorPath: actualSelectorPath,
    overlaySelectorExists: overlayStart.overlayFile?.exists === true,
    rootIdentityVerified: true,
    overlaySelectorPathVerified: true,
  };
}

function resolveConfigEnv(env) {
  return Object.fromEntries(
    Object.entries(env)
      .filter(([, value]) => typeof value === 'string' && !String(value).includes('${input:'))
      .map(([key, value]) => [key, String(value)]),
  );
}

function createMcpClient(child, timeoutMs, options = {}) {
  let buffer = '';
  const waiters = [];
  let stderr = '';
  let terminalState = null;
  let observedExit = null;
  const nowMs = typeof options.nowMs === 'function' ? options.nowMs : monotonicNowMs;
  const deadlineAtMonotonicMs = Number.isFinite(options.deadlineAtMonotonicMs)
    ? Number(options.deadlineAtMonotonicMs)
    : null;

  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    drainStdout();
  });

  child.stderr.on('data', chunk => {
    stderr += chunk.toString('utf8');
    if (stderr.length > 16_384) {
      stderr = stderr.slice(-16_384);
    }
  });

  child.stdout.on?.('error', error => {
    failAllPendingRequests({
      event: 'stdout-error',
      error,
    });
  });

  child.stderr.on?.('error', error => {
    failAllPendingRequests({
      event: 'stderr-error',
      error,
    });
  });

  child.stdin.on?.('error', error => {
    failAllPendingRequests({
      event: 'stdin-error',
      error,
    });
  });

  child.once?.('error', error => {
    failAllPendingRequests({
      event: 'process-error',
      error,
    });
  });

  child.once?.('exit', (code, signal) => {
    observedExit = { code, signal };
  });

  child.once?.('close', (code, signal) => {
    failAllPendingRequests({
      event: 'close',
      code: code ?? observedExit?.code ?? null,
      signal: signal ?? observedExit?.signal ?? null,
    });
  });

  function drainStdout() {
    while (waiters.length > 0) {
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex < 0) return;

      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;

      const waiter = waiters.shift();
      try {
        waiter.resolve(JSON.parse(line));
      } catch (error) {
        waiter.reject(error);
      }
    }
  }

  function failAllPendingRequests(state) {
    terminalState = {
      ...state,
      stderrTail: stderr,
      logPath: options.logPath,
    };
    for (const waiter of [...waiters]) {
      waiter.reject(buildWrapperTerminalError(waiter.label, terminalState));
    }
  }

  function request(message, label) {
    return new Promise((resolve, reject) => {
      if (terminalState) {
        reject(buildWrapperTerminalError(label, terminalState));
        return;
      }
      const remainingMs = remainingBudgetMs(deadlineAtMonotonicMs, nowMs());
      if (remainingMs !== null && remainingMs <= 0) {
        reject(new Error(
          `Timed out waiting for ${label}. Total budget deadline reached. logPath=${options.logPath ?? 'n/a'} stderrTail=${stderr}`,
        ));
        return;
      }
      const requestTimeoutMs = remainingMs === null
        ? timeoutMs
        : Math.max(1, Math.min(timeoutMs, remainingMs));
      let waiter;
      const cleanup = () => {
        clearTimeout(timer);
        const waiterIndex = waiters.indexOf(waiter);
        if (waiterIndex >= 0) {
          waiters.splice(waiterIndex, 1);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        const budgetSuffix = remainingMs === null ? '' : ' Total budget deadline reached.';
        reject(new Error(
          `Timed out waiting for ${label}.${budgetSuffix} logPath=${options.logPath ?? 'n/a'} stderrTail=${stderr}`,
        ));
      }, requestTimeoutMs);

      waiter = {
        label,
        resolve: value => {
          cleanup();
          resolve(value);
        },
        reject: error => {
          cleanup();
          reject(error);
        },
      };
      waiters.push(waiter);
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`, error => {
          if (error) {
            waiter.reject(buildWrapperTerminalError(label, {
              event: 'stdin-write-error',
              error,
              stderrTail: stderr,
              logPath: options.logPath,
            }));
          }
        });
      } catch (error) {
        waiter.reject(buildWrapperTerminalError(label, {
          event: 'stdin-write-throw',
          error,
          stderrTail: stderr,
          logPath: options.logPath,
        }));
        return;
      }
      drainStdout();
    });
  }

  function notify(message) {
    if (terminalState) {
      throw buildWrapperTerminalError('notification', terminalState);
    }
    return new Promise((resolve, reject) => {
      const payload = `${JSON.stringify(message)}\n`;
      try {
        child.stdin.write(payload, error => {
          if (error) {
            reject(buildWrapperTerminalError('notification', {
              event: 'stdin-write-error',
              error,
              stderrTail: stderr,
              logPath: options.logPath,
            }));
            return;
          }
          resolve();
        });
      } catch (error) {
        reject(buildWrapperTerminalError('notification', {
          event: 'stdin-write-throw',
          error,
          stderrTail: stderr,
          logPath: options.logPath,
        }));
      }
    });
  }

  return { request, notify, stderrTail: () => stderr };
}

async function initializeMcpClient(client, nextId) {
  const response = await client.request({
    jsonrpc: '2.0',
    id: nextId(),
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'nanoflow-codegraph-adapter-context', version: '1.0.0' },
    },
  }, 'initialize');
  const result = response?.result;
  if (
    typeof result?.protocolVersion !== 'string'
    || !result.capabilities
    || typeof result.capabilities !== 'object'
    || typeof result.serverInfo?.name !== 'string'
    || typeof result.serverInfo?.version !== 'string'
  ) {
    const error = response?.error;
    const detail = error
      ? `error ${error.code ?? 'unknown'}: ${error.message ?? 'unknown error'}`
      : 'invalid initialize result';
    throw new Error(`MCP initialize failed (${detail})`);
  }
  await client.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

function buildWrapperTerminalError(label, state) {
  const event = state?.event ?? 'unknown';
  const error = state?.error;
  const exited = event === 'close' || event === 'exit';
  const action = exited ? 'exited' : 'errored';
  const details = [
    `Wrapper process ${action} before ${label}.`,
    `event=${event}`,
  ];
  if (state?.code !== undefined) details.push(`exitCode=${state.code}`);
  if (state?.signal !== undefined) details.push(`signal=${state.signal}`);
  if (error?.code) details.push(`errorCode=${error.code}`);
  if (error?.message) details.push(`errorMessage=${error.message}`);
  details.push(`logPath=${state?.logPath ?? 'n/a'}`);
  details.push(`stderrTail=${state?.stderrTail ?? ''}`);
  return new Error(details.join(' '));
}

function assertToolsList(response, label) {
  const tools = response?.result?.tools;
  if (!Array.isArray(tools)) {
    throw new Error(`${label} did not return result.tools`);
  }
  const toolNames = new Set(tools.map(tool => tool?.name));
  for (const name of ['codegraph_explore', 'nanoflow_context_pack', 'nanoflow_overlay_query']) {
    if (!toolNames.has(name)) {
      throw new Error(`${label} missing ${name}`);
    }
  }
}

function assertToolTextResponse(response, label) {
  if (response?.result?.isError) {
    throw new Error(`${label} returned MCP isError: ${response.result.content?.[0]?.text ?? ''}`);
  }
  const text = response?.result?.content?.[0]?.text;
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error(`${label} returned no text content`);
  }
  return text;
}

function extractToolTextResponse(response) {
  return response?.result?.content?.[0]?.text;
}

function compactOverlayJson(overlayJson, limit = 8) {
  const matches = Array.isArray(overlayJson?.matches) ? overlayJson.matches : [];
  const entryPoints = Array.isArray(overlayJson?.entryPoints) ? overlayJson.entryPoints : [];
  const relationshipGroupCounts = overlayJson?.relationshipGroups && typeof overlayJson.relationshipGroups === 'object'
    ? Object.fromEntries(Object.entries(overlayJson.relationshipGroups)
      .map(([kind, value]) => [kind, Array.isArray(value) ? value.length : 0]))
    : {};

  return {
    query: overlayJson?.query ?? null,
    summary: overlayJson?.summary ?? null,
    count: Number.isFinite(Number(overlayJson?.count)) ? Number(overlayJson.count) : matches.length,
    matches: matches.slice(0, limit).map(compactOverlayMatch),
    entryPoints: entryPoints.slice(0, limit).map(compactOverlayNode),
    relationshipGroupCounts,
    truncated: matches.length > limit || entryPoints.length > limit,
    omittedFields: [
      'nodes',
      'edges',
      'codeBlocks',
      'relatedFiles',
      'markdown',
      'coverage',
    ],
  };
}

function overlayUnavailableSummary(failureClass, message, rawResponse = null) {
  return {
    unavailable: true,
    failureClass,
    message: String(message ?? '').slice(0, 2_000),
    rawResponse: typeof rawResponse === 'string'
      ? rawResponse.slice(0, 4_000)
      : null,
  };
}

function serializeAdapterError(error) {
  if (!error || typeof error !== 'object') {
    return {
      name: typeof error,
      message: String(error),
    };
  }
  return {
    name: typeof error.name === 'string' ? error.name : 'Error',
    message: typeof error.message === 'string' ? error.message : String(error),
    ...(typeof error.code === 'string' || typeof error.code === 'number' ? { code: error.code } : {}),
    ...(typeof error.errno === 'string' || typeof error.errno === 'number' ? { errno: error.errno } : {}),
    ...(typeof error.syscall === 'string' ? { syscall: error.syscall } : {}),
    ...(typeof error.signal === 'string' ? { signal: error.signal } : {}),
    ...(typeof error.stack === 'string' ? { stack: error.stack } : {}),
  };
}

function classifyOverlayRequestFailure(error) {
  const diagnosticError = serializeAdapterError(error);
  if (
    diagnosticError.code === 'ETIMEDOUT'
    || /Timed out waiting for nanoflow_overlay_query/i.test(diagnosticError.message)
  ) {
    return 'overlay-request-timeout';
  }
  if (/Wrapper process (?:exited|errored) before nanoflow_overlay_query/i.test(diagnosticError.message)) {
    return 'overlay-transport-error';
  }
  return 'overlay-request-error';
}

function shouldPreserveContextAcrossCriticalLogFailure(overlayResult) {
  return overlayResult?.failureClass === 'overlay-transport-error';
}

async function requestOverlayProvenance(client, message) {
  try {
    return parseOverlayProvenanceResponse(
      await client.request(message, 'nanoflow_overlay_query'),
    );
  } catch (error) {
    const diagnosticError = serializeAdapterError(error);
    const failureClass = classifyOverlayRequestFailure(error);
    return {
      ok: false,
      text: '',
      textBytes: 0,
      matchCount: 0,
      resultCount: 0,
      nodeCount: 0,
      edgeCount: 0,
      failureClass,
      message: diagnosticError.message,
      error: diagnosticError,
      output: {
        ...overlayUnavailableSummary(failureClass, diagnosticError.message),
        error: diagnosticError,
      },
    };
  }
}

function parseOverlayProvenanceResponse(response) {
  const text = extractToolTextResponse(response);
  if (response?.result?.isError) {
    const declaredFailureClass = normalizeOverlayMcpFailureClass(
      response?.result?._meta?.nanoflowFailureClass,
    );
    if (declaredFailureClass) {
      return {
        ok: false,
        text,
        textBytes: Buffer.byteLength(text, 'utf8'),
        matchCount: 0,
        failureClass: declaredFailureClass,
        message: text || `nanoflow_overlay_query returned ${declaredFailureClass}`,
        output: overlayUnavailableSummary(declaredFailureClass, text, text || null),
      };
    }
    return {
      ok: false,
      text: '',
      textBytes: 0,
      matchCount: 0,
      failureClass: 'overlay-mcp-error',
      message: text || 'nanoflow_overlay_query returned MCP isError',
      output: overlayUnavailableSummary('overlay-mcp-error', text),
    };
  }

  if (typeof text !== 'string' || text.length === 0) {
    return {
      ok: false,
      text: '',
      textBytes: 0,
      matchCount: 0,
      failureClass: 'overlay-empty-response',
      message: 'nanoflow_overlay_query returned no text content',
      output: overlayUnavailableSummary('overlay-empty-response', 'nanoflow_overlay_query returned no text content'),
    };
  }

  try {
    const overlayJson = JSON.parse(text);
    if (!Array.isArray(overlayJson.matches)) {
      return {
        ok: false,
        text,
        textBytes: Buffer.byteLength(text, 'utf8'),
        matchCount: 0,
        failureClass: 'overlay-invalid-json-shape',
        message: 'nanoflow_overlay_query JSON response is missing matches',
        output: overlayUnavailableSummary(
          'overlay-invalid-json-shape',
          'nanoflow_overlay_query JSON response is missing matches',
          text,
        ),
      };
    }
    return {
      ok: true,
      text,
      textBytes: Buffer.byteLength(text, 'utf8'),
      matchCount: overlayJson.matches.length,
      resultCount: Number.isFinite(Number(overlayJson?.count)) ? Number(overlayJson.count) : overlayJson.matches.length,
      nodeCount: Array.isArray(overlayJson?.nodes) ? overlayJson.nodes.length : 0,
      edgeCount: Array.isArray(overlayJson?.edges) ? overlayJson.edges.length : 0,
      failureClass: 'success',
      message: null,
      overlayJson,
      output: overlayJson,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      text,
      textBytes: Buffer.byteLength(text, 'utf8'),
      matchCount: 0,
      failureClass: 'overlay-json-parse-error',
      message,
      output: overlayUnavailableSummary('overlay-json-parse-error', message, text),
    };
  }
}

function normalizeOverlayMcpFailureClass(value) {
  if (value === 'overlay-json-parse') return 'overlay-json-parse-error';
  if (value === 'overlay-json-parse-error') return value;
  if (KNOWN_OVERLAY_MCP_FAILURE_CLASSES.has(value)) return value;
  return null;
}

function normalizeContextMcpFailureClass(value) {
  if (value === 'success') return null;
  return normalizeOverlayMcpFailureClass(value)
    ?? (KNOWN_CONTEXT_MCP_FAILURE_CLASSES.has(value) ? value : null);
}

function isBaseContextFailureClass(value) {
  return typeof value === 'string' && (
    value.startsWith('base-codegraph-')
    || value === 'shared-daemon-fallback-recovery-max-wait'
    || value === 'child-stdout-stream-error'
  );
}

function hasOwn(value, key) {
  return Boolean(value && typeof value === 'object'
    && Object.prototype.hasOwnProperty.call(value, key));
}

function compactOverlayMatch(match) {
  const item = match?.item && typeof match.item === 'object' ? match.item : {};
  return {
    kind: match?.kind ?? item.kind ?? null,
    name: match?.name ?? item.name ?? item.qualifiedName ?? null,
    file: match?.file ?? item.filePath ?? null,
    line: item.startLine ?? match?.line ?? null,
    score: match?.score ?? null,
  };
}

function compactOverlayNode(node) {
  return {
    kind: node?.kind ?? null,
    name: node?.name ?? node?.qualifiedName ?? null,
    filePath: node?.filePath ?? null,
    startLine: node?.startLine ?? null,
  };
}

function parseContextOutcomeMetadata(response, text, mcpIsError, declaredFailureClass) {
  const meta = response?.result?._meta;
  if (hasOwn(meta, 'nanoflowFailureClass')
    && meta.nanoflowFailureClass !== 'success'
    && !declaredFailureClass) return null;
  const hasCanonicalMetadata = [
    'nanoflowOutcomeSchemaVersion',
    'nanoflowOutcomeStatus',
    'nanoflowContextUsable',
  ].some(key => hasOwn(meta, key));
  if (!hasCanonicalMetadata) {
    return inferContextOutcomeFromLegacyMetadata({
      text,
      mcpIsError,
      failureClass: declaredFailureClass,
    });
  }
  if (meta?.nanoflowOutcomeSchemaVersion !== 1
    || !['complete', 'partial', 'failed'].includes(meta?.nanoflowOutcomeStatus)
    || typeof meta?.nanoflowContextUsable !== 'boolean') return null;

  const status = meta.nanoflowOutcomeStatus;
  const failureClass = status === 'complete' ? null : declaredFailureClass;
  const baseFailed = status !== 'complete' && isBaseContextFailureClass(failureClass);
  const baseStatus = status === 'complete'
    ? 'available'
    : (status === 'failed' || baseFailed ? 'unavailable' : 'available');
  const overlayStatus = status === 'complete'
    ? 'available'
    : (failureClass === OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS
        ? 'stale'
        : (status === 'partial' && baseFailed ? 'available' : 'unavailable'));
  const overlayOwnsFailure = typeof failureClass === 'string'
    && failureClass.startsWith('overlay-');
  const outcome = buildNanoFlowContextOutcomeV1({
    primaryFailureClass: failureClass,
    base: {
      status: baseStatus,
      isError: baseStatus === 'unavailable',
      textBytes: baseStatus === 'available' ? Buffer.byteLength(text, 'utf8') : 0,
      failureClass: baseFailed ? failureClass : null,
    },
    overlay: {
      status: overlayStatus,
      isError: overlayStatus !== 'available',
      failureClass: overlayStatus === 'available' || !overlayOwnsFailure ? null : failureClass,
      generationId: null,
    },
  });
  return outcome.status === status && outcome.usableContext === meta.nanoflowContextUsable
    ? outcome
    : null;
}

function inferContextOutcomeFromLegacyMetadata({ text, mcpIsError, failureClass }) {
  if (!failureClass) return null;
  const textBytes = Buffer.byteLength(text, 'utf8');
  if (isBaseContextFailureClass(failureClass)) {
    const overlayAvailable = failureClass === 'base-codegraph-timeout-overlay-only';
    return buildNanoFlowContextOutcomeV1({
      primaryFailureClass: failureClass,
      base: { status: 'unavailable', isError: true, textBytes: 0, failureClass },
      overlay: {
        status: overlayAvailable ? 'available' : 'unavailable',
        isError: !overlayAvailable,
        failureClass: null,
        generationId: null,
      },
    });
  }
  const baseAvailable = hasNativeExplorationText(text)
    && text.trim() !== OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS;
  return buildNanoFlowContextOutcomeV1({
    primaryFailureClass: failureClass,
    base: {
      status: baseAvailable ? 'available' : 'unavailable',
      isError: !baseAvailable && mcpIsError,
      textBytes: baseAvailable ? textBytes : 0,
    },
    overlay: {
      status: failureClass === OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS ? 'stale' : 'unavailable',
      isError: true,
      failureClass,
      generationId: null,
    },
  });
}

function invalidContextOutcome(failureClass) {
  return buildNanoFlowContextOutcomeV1({
    primaryFailureClass: failureClass,
    base: { status: 'unavailable', isError: true, textBytes: 0, failureClass },
    overlay: { status: 'unavailable', isError: true, failureClass: null, generationId: null },
  });
}

function hasContextOutcomeMetadata(response) {
  const meta = response?.result?._meta;
  return [
    'nanoflowFailureClass',
    'nanoflowOutcomeSchemaVersion',
    'nanoflowOutcomeStatus',
    'nanoflowContextUsable',
  ].some(key => hasOwn(meta, key));
}

function inferContextOutcomeFromText({ text, mcpIsError, declaredFailureClass, baseTimedOut }) {
  const textBytes = Buffer.byteLength(text, 'utf8');
  if (text.trim() === OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS) {
    return buildNanoFlowContextOutcomeV1({
      primaryFailureClass: OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS,
      base: { status: 'unavailable', isError: true, textBytes: 0 },
      overlay: {
        status: 'stale',
        isError: true,
        failureClass: OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS,
        generationId: null,
      },
    });
  }

  if (baseTimedOut) {
    const overlayAvailable = hasNativeExplorationText(text);
    return buildNanoFlowContextOutcomeV1({
      primaryFailureClass: mcpIsError ? 'base-codegraph-timeout' : 'base-codegraph-timeout-overlay-only',
      base: {
        status: 'unavailable',
        isError: mcpIsError,
        textBytes: 0,
        failureClass: 'base-codegraph-timeout',
      },
      overlay: {
        status: overlayAvailable ? 'available' : 'unavailable',
        isError: !overlayAvailable,
        failureClass: overlayAvailable ? null : declaredFailureClass,
        generationId: null,
      },
    });
  }

  if (mcpIsError && hasNativeExplorationText(text) && text.includes('### NanoFlow Overlay Error')) {
    const overlayFailureClass = declaredFailureClass
      ?? (text.includes('NanoFlow overlay query timed out') ? 'overlay-timeout' : 'overlay-error');
    return buildNanoFlowContextOutcomeV1({
      primaryFailureClass: overlayFailureClass,
      base: { status: 'available', isError: false, textBytes },
      overlay: {
        status: overlayFailureClass === OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS ? 'stale' : 'unavailable',
        isError: true,
        failureClass: overlayFailureClass,
        generationId: null,
      },
    });
  }

  if (!mcpIsError) {
    return buildNanoFlowContextOutcomeV1({
      base: { status: textBytes > 0 ? 'available' : 'unavailable', isError: false, textBytes },
      overlay: { status: 'available', isError: false, failureClass: null, generationId: null },
    });
  }

  return buildNanoFlowContextOutcomeV1({
    primaryFailureClass: declaredFailureClass ?? 'mcp-error',
    base: { status: 'unavailable', isError: true, textBytes: 0 },
    overlay: {
      status: declaredFailureClass === OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS ? 'stale' : 'unavailable',
      isError: true,
      failureClass: declaredFailureClass,
      generationId: null,
    },
  });
}

function contextOutcomeFromResponse(response, text, mcpIsError, declaredFailureClass, baseTimedOut) {
  const structuredContent = response?.result?.structuredContent;
  if (hasOwn(structuredContent, 'outcome')) {
    return {
      outcome: parseNanoFlowContextOutcomeV1(structuredContent.outcome)
        ?? invalidContextOutcome('context-outcome-invalid'),
      source: 'structured',
    };
  }
  if (hasContextOutcomeMetadata(response)) {
    return {
      outcome: parseContextOutcomeMetadata(response, text, mcpIsError, declaredFailureClass)
        ?? invalidContextOutcome('context-outcome-metadata-invalid'),
      source: 'metadata',
    };
  }
  return {
    outcome: inferContextOutcomeFromText({ text, mcpIsError, declaredFailureClass, baseTimedOut }),
    source: 'text',
  };
}

function classifyContextPackResponse(response) {
  const text = extractToolTextResponse(response);
  const mcpIsError = Boolean(response?.result?.isError);
  const rawFailureClass = response?.result?._meta?.nanoflowFailureClass;
  const declaredFailureClass = normalizeContextMcpFailureClass(rawFailureClass);
  const baseTimedOut = hasBaseCodegraphTimeoutText(text);
  const resolvedOutcome = contextOutcomeFromResponse(
    response,
    text,
    mcpIsError,
    declaredFailureClass,
    baseTimedOut,
  );
  const outcome = resolvedOutcome.outcome;
  const failureClass = outcome.primaryFailureClass
    ?? (outcome.status === 'complete' ? 'success' : (mcpIsError ? 'mcp-error' : 'context-outcome-failed'));
  return {
    isError: !outcome.usableContext,
    mcpIsError,
    complete: outcome.status === 'complete',
    partial: outcome.status === 'partial',
    contextUsable: outcome.usableContext,
    outcome,
    outcomeSource: resolvedOutcome.source,
    failureClass,
    text: typeof text === 'string' ? text : '',
    textBytes: typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0,
  };
}

function summarizeContextPackAttempt(attempt, classified) {
  return {
    maxFiles: attempt.reportedMaxFiles,
    maxFilesExplicit: attempt.maxFilesExplicit,
    maxFilesOmitted: attempt.maxFilesOmitted,
    isError: classified.isError,
    mcpIsError: classified.mcpIsError,
    complete: classified.complete,
    partial: classified.partial,
    contextUsable: classified.contextUsable,
    outcomeStatus: classified.outcome?.status,
    failureClass: classified.failureClass,
    textBytes: classified.textBytes,
    textPreview: classified.text ? classified.text.slice(0, 240) : '',
  };
}

function hasNativeExplorationText(text) {
  return /(^|\n)(?:##\s+Exploration:|\*\*Exploration:)/.test(String(text ?? ''));
}

function hasBaseCodegraphTimeoutText(text) {
  if (typeof text !== 'string') return false;
  return text.includes('timed out waiting for base CodeGraph')
    || text.includes('Base CodeGraph timed out before returning source')
    || text.includes('No base CodeGraph context was returned.');
}

function contextPackMaxFilesAttempts(options) {
  const attempts = [{
    requestMaxFiles: options.maxFilesExplicit ? options.maxFiles : undefined,
    reportedMaxFiles: options.maxFiles,
    maxFilesExplicit: options.maxFilesExplicit,
    maxFilesOmitted: !options.maxFilesExplicit,
  }];
  if (options.maxFiles > 1) {
    attempts.push({
      requestMaxFiles: 1,
      reportedMaxFiles: 1,
      maxFilesExplicit: true,
      maxFilesOmitted: false,
    });
  }
  return attempts;
}

function isRetryableBaseTimeout(classified) {
  return classified.failureClass === 'base-codegraph-timeout'
    || classified.failureClass === 'base-codegraph-timeout-overlay-only';
}

function shouldAcceptToolingOverlayOnlyTimeout(options, attempt, classified) {
  return attempt.maxFilesOmitted
    && isLikelyToolingTriageQuery(options.query)
    && (
      classified.failureClass === 'base-codegraph-timeout-overlay-only'
      || (classified.failureClass === 'base-codegraph-timeout' && classified.partial)
    );
}

function acceptedContextPackResult(response, classified, attempts) {
  return {
    response,
    text: classified.text,
    attempts,
    complete: classified.complete,
    partial: classified.partial,
    contextUsable: classified.contextUsable,
    outcome: classified.outcome,
  };
}

async function requestContextPackWithRetries(client, nextId, options) {
  const attempts = [];
  let lastResponse = null;
  const maxFilesAttempts = contextPackMaxFilesAttempts(options);
  for (let attemptIndex = 0; attemptIndex < maxFilesAttempts.length; attemptIndex += 1) {
    const attemptConfig = maxFilesAttempts[attemptIndex];
    const isLastAttempt = attemptIndex === maxFilesAttempts.length - 1;
    const contextPackArguments = {
      query: options.query,
      overlayLimit: options.overlayLimit,
    };
    if (attemptConfig.requestMaxFiles !== undefined) {
      contextPackArguments.maxFiles = attemptConfig.requestMaxFiles;
    }
    const response = await client.request({
      jsonrpc: '2.0',
      id: nextId(),
      method: 'tools/call',
      params: {
        name: 'nanoflow_context_pack',
        arguments: contextPackArguments,
      },
    }, attemptConfig.maxFilesOmitted
      ? 'nanoflow_context_pack wrapper-default maxFiles'
      : (attemptConfig.reportedMaxFiles === options.maxFiles
          ? 'nanoflow_context_pack'
          : `nanoflow_context_pack retry maxFiles=${attemptConfig.reportedMaxFiles}`));

    lastResponse = response;
    const classified = classifyContextPackResponse(response);
    const acceptToolingTimeout = shouldAcceptToolingOverlayOnlyTimeout(
      options,
      attemptConfig,
      classified,
    );
    const effectiveClassified = acceptToolingTimeout && classified.isError
      ? {
          ...classified,
          isError: false,
          partial: true,
          failureClass: 'base-codegraph-timeout-overlay-only',
        }
      : classified;
    const attempt = summarizeContextPackAttempt(attemptConfig, effectiveClassified);
    attempts.push(attempt);

    if (acceptToolingTimeout) {
      return acceptedContextPackResult(response, effectiveClassified, attempts);
    }

    if (classified.failureClass === OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS) {
      return acceptedContextPackResult(response, classified, attempts);
    }

    if (isRetryableBaseTimeout(classified) && !isLastAttempt) {
      continue;
    }

    if (!classified.isError) {
      return acceptedContextPackResult(response, classified, attempts);
    }

    if (classified.outcomeSource !== 'text') {
      return acceptedContextPackResult(response, classified, attempts);
    }

    if (!isRetryableBaseTimeout(classified)) {
      break;
    }
  }

  assertToolTextResponse(lastResponse, 'nanoflow_context_pack');
  throw new Error('nanoflow_context_pack returned no response');
}

function logEventActiveWorkCount(event) {
  const queueLength = Number(event.childInputQueueLength ?? event.runtime?.childInputQueueLength ?? 0);
  const reasons = event.childInputQueueReasons ?? event.runtime?.childInputQueueReasons;
  const queueWork = queueLength <= 0
    ? 0
    : (!Array.isArray(reasons) || reasons.length < queueLength
      ? queueLength
      : reasons.slice(0, queueLength).filter(reason => !String(reason ?? '').startsWith('replay-')).length);
  return Number(event.activeRequestCount ?? event.runtime?.activeRequestCount ?? 0)
    + Number(event.pendingContextPackCount ?? event.runtime?.pendingContextPackCount ?? 0)
    + Number(event.pendingToolsListCount ?? event.runtime?.pendingToolsListCount ?? 0)
    + queueWork;
}

function isExpectedHostStdioExitEvent(event) {
  return (event.failureClass === 'host-stdin-closed'
      && event.expectedExit === true
      && event.transportClosedBy === 'client-stdin')
    || (event.failureClass === 'host-stdout-closed'
      && event.expectedExit === true
      && event.transportClosedBy === 'client-stdout')
    || (event.failureClass === 'host-stderr-closed'
      && event.expectedExit === true
      && event.transportClosedBy === 'client-stderr');
}

function isCriticalTransportFailureEvent(event) {
  if (event.event === 'child.exit') {
    return event.currentChild !== false && logEventActiveWorkCount(event) > 0;
  }
  if (event.event === 'wrapper.exit' || String(event.event ?? '').startsWith('wrapper.shutdown.')) {
    if (isExpectedHostStdioExitEvent(event)) return false;
    if (event.failureClass === 'client-invalid-header') return true;
    return logEventActiveWorkCount(event) > 0 || Number(event.activeRequestsAtShutdown ?? 0) > 0;
  }
  if (event.event === 'wrapper.fatal') return true;
  return event.event === 'wrapper.runtime.diagnostic' && event.fatal === true;
}

function createEmptyActiveWrappersSummary() {
  return {
    total: 0,
    matchingDisk: 0,
    staleAgainstDisk: 0,
    unknownDiskHash: 0,
    distinctScriptSha256: 0,
    distinctCodegraphTargets: 0,
    codegraphTargets: {},
    contextPackTimeoutMs: {},
    staleWrapperAutoRecycle: {},
    runtimeTopologyModes: {},
    watcherOwnership: {},
    directWatcherContentionRisk: 0,
    sharedDaemonProxyCount: 0,
    inProcessFallbackCount: 0,
    inProcessFallbackWatcherCount: 0,
    inProcessFallbackRuns: [],
    inProcessFallbackWatcherRuns: [],
    activeWindowMs: 30 * 60 * 1000,
    detailLimit: 8,
    latest: [],
  };
}

function summarizeSkippedLogTransportHealth(logPath) {
  let events;
  try {
    events = readWrapperLogEvents(logPath);
  } catch {
    return {
      transportHealthy: null,
      criticalTransportFailures: null,
      overlayTimeouts: { count: 0, byDate: {} },
      activeWrappers: createEmptyActiveWrappersSummary(),
    };
  }
  const overlayTimeoutsByDate = {};
  let overlayTimeoutsCount = 0;
  let lastContextEvidenceIndex = -1;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event.event === 'nanoflow.context.response' || event.event === 'nanoflow.context.timeout') {
      lastContextEvidenceIndex = index;
    }
    if (event.event === 'overlay.query.timeout') {
      overlayTimeoutsCount += 1;
      const dateKey = typeof event.ts === 'string' ? event.ts.slice(0, 10) : '(unknown)';
      overlayTimeoutsByDate[dateKey] = (overlayTimeoutsByDate[dateKey] ?? 0) + 1;
    }
  }
  let criticalTransportFailures = 0;
  for (let index = 0; index < events.length; index += 1) {
    // A wrapper-reported context result/timeout proves the MCP transport was healthy at
    // that point. Later shutdown artifacts caused by the adapter's own total-deadline
    // cleanup must not retroactively turn that degraded delivery into a transport failure.
    if (lastContextEvidenceIndex >= 0 && index > lastContextEvidenceIndex) continue;
    if (isCriticalTransportFailureEvent(events[index])) criticalTransportFailures += 1;
  }
  const hasWrapperStart = events.some(event => event.event === 'wrapper.start');
  const hasTransportActivity = events.some(event =>
    event.event === 'nanoflow.context.response'
    || event.event === 'nanoflow.context.timeout'
    || event.event === 'wrapper.exit'
    || event.event === 'wrapper.fatal'
    || event.event === 'wrapper.runtime.diagnostic');
  const evidenceKnown = hasWrapperStart && (hasTransportActivity || criticalTransportFailures > 0);
  return {
    transportHealthy: evidenceKnown ? criticalTransportFailures === 0 : null,
    criticalTransportFailures: evidenceKnown ? criticalTransportFailures : null,
    overlayTimeouts: { count: overlayTimeoutsCount, byDate: overlayTimeoutsByDate },
    activeWrappers: createEmptyActiveWrappersSummary(),
  };
}

function createSkippedLogAnalysis(logPath, reason) {
  const health = summarizeSkippedLogTransportHealth(logPath);
  return {
    ...health,
    currentWrapper: null,
    currentContextWrapper: null,
    currentContextSourceOrdering: null,
    currentDiskContextWrapper: null,
    currentDiskContextSourceOrdering: null,
    logGuardSkipped: true,
    logGuardSkippedReason: reason,
    logPath,
  };
}

function analyzeLog(root, logPath, options = {}) {
  const analyzerPath = path.join(root, 'scripts', 'analyze-codegraph-mcp-log.cjs');
  const analyzerArgs = [
    analyzerPath,
    logPath,
    '--json',
    '--fail-on-current-source-ordering',
    '--project-root',
    root,
  ];
  if (!options.allowCriticalTransportFailure) {
    analyzerArgs.push('--fail-on-critical');
  }
  const nowMs = typeof options.nowMs === 'function' ? options.nowMs : monotonicNowMs;
  const remainingMs = remainingBudgetMs(options.deadlineAtMonotonicMs, nowMs());
  if (remainingMs !== null && remainingMs <= 0) {
    return createSkippedLogAnalysis(logPath, 'total-budget-exhausted');
  }
  const configuredTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs)
    : ANALYZE_LOG_TIMEOUT_MS;
  const timeoutMs = remainingMs === null
    ? configuredTimeoutMs
    : Math.max(1, Math.min(configuredTimeoutMs, remainingMs));
  const result = spawnSync(
    process.execPath,
    analyzerArgs,
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: timeoutMs,
    },
  );

  if (remainingMs !== null
    && (result.error?.code === 'ETIMEDOUT' || (result.status !== 0 && remainingBudgetMs(options.deadlineAtMonotonicMs, nowMs()) <= 0))) {
    return createSkippedLogAnalysis(logPath, 'log-guard-budget-timeout');
  }
  if (result.status !== 0) {
    throw new Error([
      `MCP log guard failed with status ${result.status}`,
      result.stdout,
      result.stderr,
      result.error?.message ?? '',
    ].join('\n'));
  }

  return JSON.parse(result.stdout);
}

function createChildCloseTracker(child) {
  let closed = false;
  let closeResult = null;
  let resolveClose;
  const closePromise = new Promise(resolve => {
    resolveClose = resolve;
  });
  child.once('close', (code, signal) => {
    closed = true;
    closeResult = { code, signal };
    resolveClose(closeResult);
  });
  return {
    isClosed: () => closed,
    result: () => closeResult,
    wait(timeoutMs) {
      if (closed) return Promise.resolve(closeResult);
      return new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        closePromise.then(result => {
          clearTimeout(timer);
          resolve(result);
        });
      });
    },
  };
}

function endChildInput(child) {
  if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
  try {
    child.stdin.end();
  } catch {
    // The process may already be closing; the close tracker remains authoritative.
  }
}

function signalChild(child, signal) {
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

function terminateWindowsProcessTree(pid) {
  return new Promise(resolve => {
    if (!pid) {
      resolve({ attempted: false, code: null, signal: null, error: null });
      return;
    }
    let killer;
    try {
      killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (error) {
      resolve({ attempted: true, code: null, signal: null, error });
      return;
    }
    let settled = false;
    const settle = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    killer.once('error', error => {
      settle({ attempted: true, code: null, signal: null, error });
    });
    killer.once('close', (code, signal) => {
      settle({ attempted: true, code, signal, error: null });
    });
  });
}

async function shutdownProcessTree(child, closeTracker, options = {}) {
  if (!child || closeTracker.isClosed()) return closeTracker.result();

  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? 3_000;
  const forcedTimeoutMs = options.forcedTimeoutMs ?? 3_000;
  endChildInput(child);
  const gracefulClose = await closeTracker.wait(gracefulTimeoutMs);
  if (gracefulClose) return gracefulClose;

  if (process.platform === 'win32') {
    const taskkill = await terminateWindowsProcessTree(child.pid);
    if (taskkill.error) {
      signalChild(child, 'SIGTERM');
    }
  } else {
    signalChild(child, 'SIGTERM');
  }

  const terminatedClose = await closeTracker.wait(forcedTimeoutMs);
  if (terminatedClose) return terminatedClose;

  signalChild(child, 'SIGKILL');
  return closeTracker.wait(forcedTimeoutMs);
}

const {
  CONTRACT: WORKTREE_GENERATION_CONTRACT,
  canonicalControlBytes: canonicalWorktreeControlBytes,
} = require('./lib/codegraph-overlay-generation-format.cjs');
const WORKTREE_METADATA_MAX_BYTES = WORKTREE_GENERATION_CONTRACT.limits.controlFileBytes;
const WORKTREE_SHA256_PATTERN = new RegExp(WORKTREE_GENERATION_CONTRACT.patterns.sha256);
const WORKTREE_GENERATION_ID_PATTERN = new RegExp(WORKTREE_GENERATION_CONTRACT.patterns.generationId);
const WORKTREE_SEQUENCE_PATTERN = new RegExp(WORKTREE_GENERATION_CONTRACT.patterns.sequence);

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function isWorktreeRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactWorktreeKeys(value, expectedKeys) {
  return isWorktreeRecord(value)
    && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expectedKeys].sort());
}

function isCanonicalWorktreeTimestamp(value) {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function isWorktreeDigest(value) {
  return typeof value === 'string' && WORKTREE_SHA256_PATTERN.test(value);
}

function readWorktreeControlJson(filePath, expectedKeys = null) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > WORKTREE_METADATA_MAX_BYTES) {
    throw new Error('invalid-control-file');
  }
  const bytes = fs.readFileSync(filePath);
  const value = JSON.parse(bytes.toString('utf8'));
  if (expectedKeys && !exactWorktreeKeys(value, expectedKeys)) throw new Error('invalid-control-keys');
  if (expectedKeys && !canonicalWorktreeControlBytes(value).equals(bytes)) throw new Error('non-canonical-control');
  return { bytes, value };
}

function resolveWorktreeRelativePath(baseDirectory, relativePath) {
  if (typeof relativePath !== 'string'
    || relativePath.length < 1
    || relativePath.length > WORKTREE_GENERATION_CONTRACT.limits.pathCharacters
    || path.isAbsolute(relativePath)
    || relativePath.includes('\\')) return null;
  const parts = relativePath.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return null;
  const resolvedBase = path.resolve(baseDirectory);
  const resolved = path.resolve(resolvedBase, ...parts);
  return resolved.startsWith(`${resolvedBase}${path.sep}`) ? resolved : null;
}

function assertWorktreeFileSize(filePath, expectedBytes, maxBytes) {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > maxBytes) {
    throw new Error('invalid-file-size');
  }
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== expectedBytes) {
    throw new Error('worktree-file-mismatch');
  }
}

function isWorktreeFileDescriptor(descriptor, expectedPath) {
  return exactWorktreeKeys(descriptor, WORKTREE_GENERATION_CONTRACT.fileDescriptorKeys)
    && descriptor.path === expectedPath
    && Number.isSafeInteger(descriptor.bytes)
    && descriptor.bytes >= 1
    && isWorktreeDigest(descriptor.sha256);
}

function inspectWorktreeReceiptMetadata(root) {
  const markerPath = path.join(root, '.codegraph', 'worktree-runtime.json');
  const generationRoot = path.join(root, '.codegraph', 'nanoflow-generations');
  const currentPath = path.join(generationRoot, WORKTREE_GENERATION_CONTRACT.paths.current);
  const marker = readWorktreeControlJson(markerPath).value;
  const currentFile = readWorktreeControlJson(currentPath, WORKTREE_GENERATION_CONTRACT.currentKeys);
  const current = currentFile.value;

  let profile;
  try {
    profile = require('./lib/codegraph-overlay-current-schema.cjs')
      .selectOverlaySchemaProfile(current.overlaySchemaDigest);
  } catch {
    return { ok: false, error: 'worktree-setup-receipt-mismatch' };
  }
  const contract = WORKTREE_GENERATION_CONTRACT;
  const currentMatches = marker.schemaVersion === contract.schemaVersion
    && typeof marker.root === 'string'
    && path.resolve(marker.root).toLowerCase() === root.toLowerCase()
    && isWorktreeDigest(marker.currentSha256)
    && marker.currentSha256 === sha256Hex(currentFile.bytes)
    && marker.generationId === current.generationId
    && current.schemaVersion === contract.schemaVersion
    && current.protocol === contract.protocol
    && current.contractDigest === profile.contractDigest
    && current.overlaySchemaDigest === profile.contract.overlaySchemaDigest
    && current.sourcePolicyDigest === contract.sourcePolicyDigest
    && typeof current.generationId === 'string'
    && WORKTREE_GENERATION_ID_PATTERN.test(current.generationId)
    && typeof current.sequence === 'string'
    && WORKTREE_SEQUENCE_PATTERN.test(current.sequence)
    && isCanonicalWorktreeTimestamp(current.publishedAt)
    && ['compatibilityDigest', 'manifestDigest', 'receiptDigest'].every(key => isWorktreeDigest(current[key]));
  if (!currentMatches) return { ok: false, error: 'worktree-setup-receipt-mismatch' };

  const generationDirectory = resolveWorktreeRelativePath(generationRoot, current.generationId);
  if (!generationDirectory) return { ok: false, error: 'worktree-setup-receipt-mismatch' };
  const generationStat = fs.lstatSync(generationDirectory);
  if (!generationStat.isDirectory() || generationStat.isSymbolicLink()) {
    return { ok: false, error: 'worktree-setup-receipt-mismatch' };
  }

  const manifestFile = readWorktreeControlJson(
    path.join(generationDirectory, contract.paths.manifest),
    contract.manifestKeys,
  );
  const manifest = manifestFile.value;
  const manifestMatches = manifest.schemaVersion === contract.schemaVersion
    && manifest.protocol === contract.protocol
    && manifest.contractDigest === profile.contractDigest
    && manifest.overlaySchemaDigest === profile.contract.overlaySchemaDigest
    && manifest.sourcePolicyDigest === contract.sourcePolicyDigest
    && manifest.generationId === current.generationId
    && manifest.sequence === current.sequence
    && isWorktreeDigest(manifest.sourceManifestDigest)
    && manifestFile.bytes.length > 0
    && sha256Hex(manifestFile.bytes) === current.manifestDigest
    && Number.isSafeInteger(manifest.totalBytes)
    && manifest.totalBytes >= 1
    && manifest.totalBytes <= profile.contract.limits.generationBytes
    && isWorktreeFileDescriptor(manifest.compatibility, contract.paths.compatibility)
    && manifest.compatibility.sha256 === current.compatibilityDigest
    && isWorktreeFileDescriptor(manifest.skeleton, contract.paths.skeleton)
    && manifest.skeleton.bytes <= WORKTREE_METADATA_MAX_BYTES
    && Array.isArray(manifest.arrays)
    && manifest.arrays.length <= contract.limits.arrayCount;
  if (!manifestMatches) return { ok: false, error: 'worktree-setup-receipt-mismatch' };

  const receipt = readWorktreeControlJson(
    path.join(generationDirectory, contract.paths.receipt),
    contract.receiptKeys,
  ).value;
  const receiptProjection = Object.fromEntries(
    Object.entries(receipt).filter(([key]) => key !== 'receiptDigest'),
  );
  const receiptDigestMatches = (() => {
    try {
      return sha256Hex(canonicalWorktreeControlBytes(receiptProjection)) === receipt.receiptDigest;
    } catch {
      return false;
    }
  })();
  const receiptMatches = receipt.schemaVersion === contract.schemaVersion
    && receipt.protocol === contract.protocol
    && receipt.contractDigest === profile.contractDigest
    && receipt.overlaySchemaDigest === profile.contract.overlaySchemaDigest
    && receipt.sourcePolicyDigest === contract.sourcePolicyDigest
    && receipt.generationId === current.generationId
    && receipt.sequence === current.sequence
    && receipt.publishedAt === current.publishedAt
    && receipt.manifestDigest === current.manifestDigest
    && receipt.receiptDigest === current.receiptDigest
    && receipt.compatibilityDigest === current.compatibilityDigest
    && receipt.sourceManifestDigest === manifest.sourceManifestDigest
    && receiptDigestMatches
    && exactWorktreeKeys(receipt.barrier, contract.barrierKeys)
    && typeof receipt.barrier.owner === 'string'
    && receipt.barrier.owner.length > 0
    && Number.isSafeInteger(receipt.barrier.fence)
    && receipt.barrier.fence >= 1
    && Number.isSafeInteger(receipt.barrier.heldEpoch)
    && receipt.barrier.heldEpoch >= 0
    && ['configDigest', 'setupDigest', 'sourceManifestDigest', 'toolchainDigest']
      .every(key => isWorktreeDigest(receipt[key]));
  if (!receiptMatches) return { ok: false, error: 'worktree-setup-receipt-mismatch' };

  const compatibilityPath = resolveWorktreeRelativePath(generationDirectory, manifest.compatibility.path);
  const skeletonPath = resolveWorktreeRelativePath(generationDirectory, manifest.skeleton.path);
  if (!compatibilityPath || !skeletonPath) return { ok: false, error: 'worktree-setup-receipt-mismatch' };
  assertWorktreeFileSize(compatibilityPath, manifest.compatibility.bytes, profile.contract.limits.generationBytes);
  assertWorktreeFileSize(skeletonPath, manifest.skeleton.bytes, WORKTREE_METADATA_MAX_BYTES);
  if (sha256Hex(fs.readFileSync(skeletonPath)) !== manifest.skeleton.sha256) {
    return { ok: false, error: 'worktree-setup-receipt-mismatch' };
  }

  let payloadBytes = manifest.skeleton.bytes;
  let shardCount = 0;
  const arrayPaths = new Set();
  for (const array of manifest.arrays) {
    if (!exactWorktreeKeys(array, contract.arrayDescriptorKeys)
      || !Number.isSafeInteger(array.count)
      || array.count < 0
      || !Array.isArray(array.jsonPath)
      || array.jsonPath.length < 1
      || array.jsonPath.some(key => typeof key !== 'string' || key.length < 1)
      || !Array.isArray(array.shards)) {
      return { ok: false, error: 'worktree-setup-receipt-mismatch' };
    }
    const pathKey = JSON.stringify(array.jsonPath);
    if (arrayPaths.has(pathKey)) return { ok: false, error: 'worktree-setup-receipt-mismatch' };
    arrayPaths.add(pathKey);
    let shardRecords = 0;
    for (const shard of array.shards) {
      shardCount += 1;
      if (shardCount > contract.limits.shardCount
        || !exactWorktreeKeys(shard, contract.shardDescriptorKeys)
        || !Number.isSafeInteger(shard.count)
        || shard.count < 1
        || !Number.isSafeInteger(shard.bytes)
        || shard.bytes < 1
        || shard.bytes > contract.limits.shardBytes
        || !isWorktreeDigest(shard.sha256)) {
        return { ok: false, error: 'worktree-setup-receipt-mismatch' };
      }
      const shardPath = resolveWorktreeRelativePath(generationDirectory, shard.path);
      if (!shardPath) return { ok: false, error: 'worktree-setup-receipt-mismatch' };
      assertWorktreeFileSize(shardPath, shard.bytes, contract.limits.shardBytes);
      shardRecords += shard.count;
      payloadBytes += shard.bytes;
    }
    if (shardRecords !== array.count) return { ok: false, error: 'worktree-setup-receipt-mismatch' };
  }
  if (manifest.compatibility.bytes + payloadBytes !== manifest.totalBytes) {
    return { ok: false, error: 'worktree-setup-receipt-mismatch' };
  }

  const databasePath = path.join(root, '.codegraph', 'codegraph.db');
  if (!fs.existsSync(databasePath)) return { ok: false, error: 'worktree-setup-receipt-mismatch' };
  return {
    ok: true,
    generationId: current.generationId,
    verification: 'metadata-only',
    payloadValidated: false,
  };
}

function inspectExactRootWorktree(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const gitPath = path.join(root, '.git');
  if (!fs.existsSync(gitPath) || !fs.statSync(gitPath).isFile()) return { status: 'not-applicable', root };
  const currentPath = path.join(
    root,
    '.codegraph',
    'nanoflow-generations',
    WORKTREE_GENERATION_CONTRACT.paths.current,
  );
  try {
    // Metadata-only readiness probe: full payload/schema validation stays with
    // doctor/gate. Validating the ~644 MB generation here blocks the request in
    // synchronous preflight before the explicit caller deadline can take effect.
    const metadata = inspectWorktreeReceiptMetadata(root);
    if (metadata.ok) {
      return {
        status: 'READY',
        root,
        generationId: metadata.generationId,
        error: null,
        verification: metadata.verification,
        payloadValidated: metadata.payloadValidated,
      };
    }
    return {
      status: 'pending',
      root,
      error: metadata.error || 'worktree-setup-receipt-mismatch',
      verification: 'metadata-only',
      payloadValidated: false,
    };
  } catch {
    return {
      status: 'pending',
      root,
      error: fs.existsSync(currentPath) ? 'worktree-setup-receipt-invalid' : 'worktree-setup-required',
      verification: 'metadata-only',
      payloadValidated: false,
    };
  }
}

async function main() {
  const entryMonotonicMs = monotonicNowMs();
  const options = parseArgs(process.argv.slice(2));
  const preflightBudgetMs = options.timeoutMsExplicit
    ? options.timeoutMs
    : Math.max(options.timeoutMs, WARM_OVERLAY_ADAPTER_TIMEOUT_MS);
  const preflightDeadlineAtMonotonicMs = entryMonotonicMs + preflightBudgetMs;
  const invocation = resolveWrapperInvocation(options);
  // Never block a context request on dependency installation or graph building.
  // Provision a new root explicitly with codex:worktree:setup.
  const worktreeSetup = invocation.codegraphTarget === DEFAULT_CODEGRAPH_TARGET
    ? inspectExactRootWorktree({ root: options.root })
    : { status: 'not-applicable', error: null };
  const adapterRuntime = resolveAdapterFallbackRuntime(options.root, {
    deadlineAtMonotonicMs: preflightDeadlineAtMonotonicMs,
  });
  const workerEnv = invocation.configEnv?.NANOFLOW_CODEGRAPH_OVERLAY_WORKER_ENABLED;
  const workerEnabled = workerEnv === '0'
    ? false
    : workerEnv === '1' || adapterRuntime.mode === 'shared-daemon-proxy';
  const totalBudgetMs = options.timeoutMsExplicit
    ? options.timeoutMs
    : workerEnabled
      ? Math.max(options.timeoutMs, WARM_OVERLAY_ADAPTER_TIMEOUT_MS)
      : options.timeoutMs;
  const totalDeadlineAtMonotonicMs = entryMonotonicMs + totalBudgetMs;
  const remainingAfterPreflightMs = remainingBudgetMs(totalDeadlineAtMonotonicMs);
  if (remainingAfterPreflightMs === null || remainingAfterPreflightMs <= 0) {
    throw new Error(
      `CodeGraph adapter total timeout budget ${totalBudgetMs}ms exhausted during preflight before wrapper start.`,
    );
  }
  const wrapperRequestTimeoutMs = deriveWrapperRequestTimeoutMs(totalBudgetMs, {
    ...options,
    workerEnabled,
  });
  const wrapperResponseReserveMs = options.timeoutMsExplicit
    ? Math.min(750, Math.max(250, Math.floor(totalBudgetMs * 0.2)))
    : 0;
  const wrapperDeadlineAtMonotonicMs = options.timeoutMsExplicit
    ? totalDeadlineAtMonotonicMs - wrapperResponseReserveMs
    : Math.min(totalDeadlineAtMonotonicMs, entryMonotonicMs + wrapperRequestTimeoutMs);
  if (remainingBudgetMs(wrapperDeadlineAtMonotonicMs) <= 0) {
    throw new Error(
      `CodeGraph adapter total timeout budget ${totalBudgetMs}ms left no wrapper budget after preflight.`,
    );
  }
  const shutdownOptionsForBudget = () => {
    if (!options.timeoutMsExplicit) return {};
    const remainingMs = remainingBudgetMs(totalDeadlineAtMonotonicMs) ?? 0;
    return {
      gracefulTimeoutMs: Math.min(1_500, Math.max(0, Math.floor(remainingMs * 0.6))),
      forcedTimeoutMs: Math.min(500, Math.max(25, Math.floor(remainingMs * 0.2))),
    };
  };
  const explicitLogPath = process.env.NANOFLOW_CODEGRAPH_MCP_LOG
    ? path.resolve(process.env.NANOFLOW_CODEGRAPH_MCP_LOG)
    : null;
  const logRoot = explicitLogPath
    ? path.dirname(explicitLogPath)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-adapter-context-'));
  fs.mkdirSync(logRoot, { recursive: true });
  const logPath = explicitLogPath ?? path.join(logRoot, 'wrapper.log');
  if (explicitLogPath) {
    fs.rmSync(explicitLogPath, { force: true });
  }

  const child = spawn(
    process.execPath,
    [
      invocation.wrapperScriptPath,
      invocation.codegraphTarget,
      ...invocation.codegraphArgs,
    ],
    {
      cwd: options.root,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...invocation.configEnv,
        ...adapterRuntime.env,
        NANOFLOW_CODEGRAPH_MCP_LOG: logPath,
        NANOFLOW_CODEGRAPH_REFRESH_ON_STARTUP: '0',
        NANOFLOW_CODEGRAPH_CONFIG_ALIGNMENT_MODE: 'adapter-fallback',
        NANOFLOW_CODEGRAPH_CONTEXT_PACK_TIMEOUT_MS: String(wrapperRequestTimeoutMs),
        NANOFLOW_CODEGRAPH_OVERLAY_QUERY_TIMEOUT_MS: String(wrapperRequestTimeoutMs),
        ...(options.timeoutMsExplicit ? {
          [ADAPTER_TIMEOUT_EXPLICIT_ENV]: '1',
          [ADAPTER_DEADLINE_MONOTONIC_ENV]: String(wrapperDeadlineAtMonotonicMs),
        } : {}),
      },
      windowsHide: true,
    },
  );
  const childCloseTracker = createChildCloseTracker(child);
  const client = createMcpClient(child, totalBudgetMs, {
    logPath,
    deadlineAtMonotonicMs: totalDeadlineAtMonotonicMs,
  });
  let nextRequestId = 1;
  const nextId = () => nextRequestId++;

  try {
    await initializeMcpClient(client, nextId);
    const tools = await client.request(
      { jsonrpc: '2.0', id: nextId(), method: 'tools/list' },
      'tools/list',
    );
    assertToolsList(tools, 'tools/list');
    const wrapperEvidence = verifyExactRootWrapperEvidence(
      logPath,
      options.root,
      invocation.wrapperScriptPath,
    );

    const contextResult = await requestContextPackWithRetries(client, nextId, options);
    const contextText = contextResult.text;
    const effectiveOverlayQuery = options.overlayQuery ?? focusedAdapterOverlayQuery(options.query);

    const overlayResult = await requestOverlayProvenance(client, {
      jsonrpc: '2.0',
      id: nextId(),
      method: 'tools/call',
      params: {
        name: 'nanoflow_overlay_query',
        arguments: { query: effectiveOverlayQuery, limit: options.overlayQueryLimit, json: true },
      },
    });
    const exactRootEvidence = verifyExactRootOverlayEvidence(logPath, options.root, wrapperEvidence);

    await shutdownProcessTree(child, childCloseTracker, shutdownOptionsForBudget());
    const logAnalysis = analyzeLog(options.root, logPath, {
      allowCriticalTransportFailure: shouldPreserveContextAcrossCriticalLogFailure(overlayResult),
      deadlineAtMonotonicMs: totalDeadlineAtMonotonicMs,
    });
    if (options.requireOverlayMatch && (!overlayResult.ok || overlayResult.resultCount < 1)) {
      const failureClass = overlayResult.failureClass ?? 'overlay-empty-result';
      throw new Error([
        `Overlay query "${effectiveOverlayQuery}" returned no usable results for adapter context gate.`,
        `failureClass=${failureClass}`,
        `matchCount=${overlayResult.matchCount ?? 0}`,
        `resultCount=${overlayResult.resultCount ?? 0}`,
        `nodeCount=${overlayResult.nodeCount ?? 0}`,
        `edgeCount=${overlayResult.edgeCount ?? 0}`,
        `logPath=${logPath}`,
        'Rerun without --require-overlay-match to inspect the context-only response.',
      ].join('\n'));
    }
    const overlayOutput = overlayResult.ok
      ? (options.includeOverlayJson ? overlayResult.overlayJson : compactOverlayJson(overlayResult.overlayJson))
      : overlayResult.output;
    const malformedOverlayResponse = [
      'overlay-empty-response',
      'overlay-json-parse-error',
      'overlay-invalid-json-shape',
    ].includes(overlayResult.failureClass);
    const staleSkipRefreshFailure = (
      overlayResult.failureClass === OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS
      || contextResult.attempts.some(
        attempt => attempt.failureClass === OVERLAY_STALE_SKIP_REFRESH_FAILURE_CLASS,
      )
    );
    const baseContextAvailable = contextResult.outcome?.base?.status === 'available';
    const overlayStatus = contextResult.outcome?.overlay?.status;
    const overlayOutcomeFailure = contextResult.partial
      && overlayStatus !== 'available';
    const usablePartialContext = contextResult.partial
      && contextResult.contextUsable === true
      && baseContextAvailable
      && !overlayOutcomeFailure;
    const overlayBlockingFailure = malformedOverlayResponse
      || staleSkipRefreshFailure
      || (!overlayResult.ok && overlayResult.failureClass !== 'overlay-empty-result')
      || overlayOutcomeFailure;
    const strictPartialContextFailure = contextResult.partial
      && contextResult.outcome?.base?.status === 'available'
      && contextResult.outcome?.overlay?.status !== 'available';
    const blockingFailure = !contextResult.complete
      ? (!usablePartialContext || overlayBlockingFailure)
      : (malformedOverlayResponse || staleSkipRefreshFailure || strictPartialContextFailure);
    const summary = {
      ok: !blockingFailure,
      blocking: blockingFailure,
      qualityComplete: contextResult.complete && !malformedOverlayResponse && !staleSkipRefreshFailure,
      degraded: usablePartialContext,
      complete: contextResult.complete,
      partial: contextResult.partial,
      contextUsable: contextResult.contextUsable,
      outcome: contextResult.outcome,
      projectRoot: options.root,
      wrapperScriptPath: invocation.wrapperScriptPath,
      configuredWrapperScriptPath: invocation.configuredWrapperScriptPath ?? null,
      exactRootEvidence,
      query: options.query,
      overlayQuery: effectiveOverlayQuery,
      logPath,
      codegraphTarget: invocation.codegraphTarget,
      configScope: invocation.configScope,
      configPath: invocation.configPath,
      configContractOverride: invocation.configContractOverride,
      configContractMismatches: invocation.configContractMismatches,
      timeoutMs: options.timeoutMs,
      timeoutMsExplicit: options.timeoutMsExplicit,
      totalBudgetMs,
      wrapperRequestTimeoutMs,
      toolingTriageFastTimeout: shouldUseFastToolingTriageTimeout(options),
      maxFiles: options.maxFiles,
      maxFilesExplicit: options.maxFilesExplicit,
      contextText,
      overlay: overlayOutput,
      diagnostics: {
        contextTextBytes: Buffer.byteLength(contextText, 'utf8'),
        overlayTextBytes: overlayResult.textBytes,
        overlayCompacted: !options.includeOverlayJson,
        contextAttempts: contextResult.attempts,
        overlayMatchCount: overlayResult.matchCount,
        overlayResultCount: overlayResult.resultCount ?? 0,
        overlayNodeCount: overlayResult.nodeCount ?? 0,
        overlayEdgeCount: overlayResult.edgeCount ?? 0,
        overlayUnavailable: !overlayResult.ok,
        overlayMalformed: malformedOverlayResponse,
        overlayFailureClass: overlayResult.failureClass,
        overlayFailureMessage: overlayResult.message,
        overlayRequestError: overlayResult.error ?? null,
        transportHealthy: logAnalysis.transportHealthy,
        criticalTransportFailures: logAnalysis.criticalTransportFailures,
        overlayTimeouts: logAnalysis.overlayTimeouts,
        currentWrapper: logAnalysis.currentWrapper,
        currentContextWrapper: logAnalysis.currentContextWrapper,
        currentContextSourceOrdering: logAnalysis.currentContextSourceOrdering,
        currentDiskContextWrapper: logAnalysis.currentDiskContextWrapper,
        currentDiskContextSourceOrdering: logAnalysis.currentDiskContextSourceOrdering,
        activeWrappers: logAnalysis.activeWrappers,
        adapterFallbackTopology: adapterRuntime.mode,
        adapterWriterLock: adapterRuntime.writerLock,
        worktreeSetup,
      },
    };

    if (options.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      return;
    }

    process.stdout.write(contextText.endsWith('\n') ? contextText : `${contextText}\n`);
    if (options.printOverlay) {
      process.stdout.write('\n--- NanoFlow overlay JSON ---\n');
      process.stdout.write(`${JSON.stringify(overlayOutput, null, 2)}\n`);
    }
  } finally {
    await shutdownProcessTree(child, childCloseTracker, shutdownOptionsForBudget());
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}

module.exports = {
  createChildCloseTracker,
  requestOverlayProvenance,
  deriveWrapperRequestTimeoutMs,
  monotonicNowMs,
  resolveExactRootWrapperScript,
  resolveCodegraphArgs,
  verifyExactRootWrapperEvidence,
  verifyExactRootOverlayEvidence,
  resolveWrapperInvocation,
  shutdownProcessTree,
  shouldPreserveContextAcrossCriticalLogFailure,
  readActiveCodegraphWriterLock,
  readProcessStartIdentity,
  resolveAdapterFallbackRuntime,
  inspectExactRootWorktree,

  codegraphDataDirNameFor,
};
