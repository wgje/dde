import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../..');
const adapterContextScriptPath = path.join(repoRoot, 'scripts', 'codegraph-adapter-context.cjs');
const tempRoots: string[] = [];
const ownedPidFiles: string[] = [];
const requireCjs = createRequire(import.meta.url);
const liveProcesses = requireCjs(path.join(repoRoot, 'scripts', 'codegraph-adapter-doctor-live-processes.cjs')) as {
  terminateWindowsWrapperProcess(pid: number): { ok: boolean; reason?: string };
};
const adapterModule = requireCjs(adapterContextScriptPath) as {
  deriveWrapperRequestTimeoutMs?: (timeoutMs: number, options?: Record<string, unknown>) => number;
  readProcessStartIdentity?: (
    pid: number,
    dependencies?: Record<string, unknown>,
  ) => { ok: boolean; reason?: string; timedOut?: boolean };
};

interface FakeFixtureOptions {
  initializeDelayMs?: number;
  toolsListDelayMs?: number;
  exploreDelayMs?: number;
  exploreHangs?: boolean;
  overlayHangs?: boolean;
}

interface BoundedRunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  elapsedMs: number;
}

function killOwnedProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    liveProcesses.terminateWindowsWrapperProcess(pid);
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
  }
}

function copyFixtureFile(relativePath: string, projectRoot: string): void {
  const source = path.join(repoRoot, relativePath);
  const target = path.join(projectRoot, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function createBudgetFixture(options: FakeFixtureOptions): {
  projectRoot: string;
  fakeCodegraphPath: string;
  logPath: string;
  fakePidFile: string;
} {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-timeout-budget-'));
  tempRoots.push(tempRoot);
  const projectRoot = path.join(tempRoot, 'project');
  fs.mkdirSync(path.join(projectRoot, '.codegraph'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.codegraph', 'codegraph.db'), 'indexed budget fixture');

  const fixtureScripts = [
    'scripts/codegraph-nanoflow-mcp-stdio.cjs',
    'scripts/codegraph-nanoflow-dedup-query.cjs',
    'scripts/codegraph-nanoflow-specialized-query.cjs',
    'scripts/codegraph-codex-config.cjs',
    'scripts/analyze-codegraph-mcp-log.cjs',
    'scripts/lib/codegraph-context-outcome.cjs',
    'scripts/lib/codegraph-overlay-worker-pool.cjs',
  ];
  for (const relativePath of fixtureScripts) copyFixtureFile(relativePath, projectRoot);

  const fakePidFile = path.join(tempRoot, 'fake-codegraph.pid');
  ownedPidFiles.push(fakePidFile);
  const fakeCodegraphPath = path.join(tempRoot, 'fake-codegraph.cjs');
  const fakeConfig = {
    pidFile: fakePidFile,
    initializeDelayMs: options.initializeDelayMs ?? 0,
    toolsListDelayMs: options.toolsListDelayMs ?? 0,
    exploreDelayMs: options.exploreDelayMs ?? 0,
    exploreHangs: options.exploreHangs === true,
    baseText: [
      '## Exploration: adapter timeout budget base evidence',
      '',
      '### Source Code',
      '',
      '#### scripts/budget-fixture.ts — base evidence',
      '',
      '```typescript',
      '1\tconst timeoutBudgetBaseEvidence = true;',
      '```',
    ].join('\n'),
  };
  fs.writeFileSync(
    fakeCodegraphPath,
    [
      "'use strict';",
      "const fs = require('node:fs');",
      "const readline = require('node:readline');",
      `const config = ${JSON.stringify(fakeConfig)};`,
      'fs.writeFileSync(config.pidFile, String(process.pid));',
      'const rl = readline.createInterface({ input: process.stdin });',
      "function respond(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'); }",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const message = JSON.parse(line);',
      "  if (message.method === 'notifications/initialized') return;",
      "  if (message.method === 'initialize') {",
      "    setTimeout(() => respond(message.id, { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-budget', version: '1.0.0' } }), config.initializeDelayMs);",
      '    return;',
      '  }',
      "  if (message.method === 'tools/list') {",
      "    setTimeout(() => respond(message.id, { tools: [{ name: 'codegraph_explore', description: 'fake', inputSchema: { type: 'object' } }] }), config.toolsListDelayMs);",
      '    return;',
      '  }',
      "  if (message.method === 'tools/call' && message.params?.name === 'codegraph_explore') {",
      '    if (config.exploreHangs) return;',
      "    setTimeout(() => respond(message.id, { content: [{ type: 'text', text: config.baseText }] }), config.exploreDelayMs);",
      '    return;',
      '  }',
      "  if (message.id !== undefined) respond(message.id, { content: [] });",
      '});',
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
  );

  const overlayHangs = options.overlayHangs === true;
  fs.writeFileSync(
    path.join(projectRoot, 'scripts', 'query-codegraph-nanoflow-overlay.mjs'),
    [
      "import readline from 'node:readline';",
      "'use strict';",
      'const rl = readline.createInterface({ input: process.stdin });',
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const message = JSON.parse(line);',
      '  const args = Array.isArray(message.args) ? message.args : [];',
      "  const prewarm = args.includes('--prewarm');",
      '  if (!prewarm && ' + String(overlayHangs) + ') return;',
      "  const outputText = prewarm ? '' : JSON.stringify({ query: 'budget-overlay', count: 0, matches: [], nodes: [], relationships: [], relationshipGroups: {}, coverage: { graphNodes: 0, graphEdges: 0 } });",
      "  process.stdout.write(JSON.stringify({ id: message.id, ok: true, outputText, cacheHit: false, generationId: null, profileEvents: [] }) + '\\n');",
      '});',
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
  );

  return {
    projectRoot,
    fakeCodegraphPath,
    logPath: path.join(tempRoot, 'wrapper.log'),
    fakePidFile,
  };
}

function runAdapterBounded(
  fixture: ReturnType<typeof createBudgetFixture>,
  options: { timeoutMs: number; outerTimeoutMs: number; query?: string },
): Promise<BoundedRunResult> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NANOFLOW_CODEGRAPH_MCP_LOG: fixture.logPath,
  };
  delete env.NANOFLOW_CODEGRAPH_CODEX_CONFIG;
  const args = [
    adapterContextScriptPath,
    '--root', fixture.projectRoot,
    '--codegraph-target', fixture.fakeCodegraphPath,
    '--query', options.query ?? 'adapter timeout budget base evidence',
    '--overlay-limit', '1',
    '--overlay-query-limit', '1',
    '--max-files', '1',
    '--timeout-ms', String(options.timeoutMs),
    '--json',
  ];
  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    env,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  const startedAt = Date.now();
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      timedOut = true;
      killOwnedProcessTree(child.pid);
    }, options.outerTimeoutMs);
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      resolve({
        status,
        signal,
        stdout,
        stderr,
        timedOut,
        elapsedMs: Date.now() - startedAt,
      });
    });
  });
}

afterEach(() => {
  for (const pidFile of ownedPidFiles.splice(0)) {
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isSafeInteger(pid) && pid > 0) killOwnedProcessTree(pid);
    } catch { /* fixture process never started or already exited */ }
  }
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('CodeGraph adapter caller-owned timeout budget', () => {
  it('does not let a worker-enabled shared-daemon floor override explicit --timeout-ms', async () => {
    const fixture = createBudgetFixture({ exploreHangs: true });
    const result = await runAdapterBounded(fixture, { timeoutMs: 1000, outerTimeoutMs: 8000 });

    expect(result.timedOut, [
      `elapsedMs=${result.elapsedMs}`,
      `status=${result.status}`,
      `signal=${result.signal}`,
      `stderr=${result.stderr}`,
    ].join('\n')).toBe(false);
    expect(result.elapsedMs).toBeLessThan(7000);
    if (result.status === 0) {
      const summary = JSON.parse(result.stdout) as {
        ok?: boolean;
        partial?: boolean;
        timeoutMs?: number;
        timeoutMsExplicit?: boolean;
        totalBudgetMs?: number;
        wrapperRequestTimeoutMs?: number;
      };
      expect(summary.ok).toBe(false);
      expect(summary.partial).toBe(true);
      expect(summary.timeoutMs).toBe(1000);
      expect(summary.timeoutMsExplicit).toBe(true);
      expect(summary.totalBudgetMs).toBe(1000);
      expect(summary.wrapperRequestTimeoutMs).toBe(750);
    } else {
      expect(result.stderr).toMatch(/timeout|total budget|deadline|budget/i);
    }
  }, 10_000);

  it('shares one total budget across serial initialize, tools/list, and context RPCs', async () => {
    const fixture = createBudgetFixture({
      initializeDelayMs: 450,
      toolsListDelayMs: 450,
      exploreDelayMs: 450,
    });
    const result = await runAdapterBounded(fixture, { timeoutMs: 1000, outerTimeoutMs: 9000 });

    expect(result.timedOut, [
      `elapsedMs=${result.elapsedMs}`,
      `status=${result.status}`,
      `stderr=${result.stderr}`,
    ].join('\n')).toBe(false);
    expect(result.elapsedMs).toBeLessThan(8000);
    let succeededWithinSerialReset = false;
    if (result.status === 0) {
      const summary = JSON.parse(result.stdout) as { ok?: boolean };
      succeededWithinSerialReset = summary.ok === true;
    }
    expect(succeededWithinSerialReset, [
      `elapsedMs=${result.elapsedMs}`,
      `status=${result.status}`,
      `stdout=${result.stdout}`,
      `stderr=${result.stderr}`,
    ].join('\n')).toBe(false);
  }, 16_000);

  it('keeps usable base context as degraded output when standalone overlay exceeds the remaining budget', async () => {
    const fixture = createBudgetFixture({ overlayHangs: true });
    const result = await runAdapterBounded(fixture, { timeoutMs: 3000, outerTimeoutMs: 12000 });

    expect(result.timedOut, [
      `elapsedMs=${result.elapsedMs}`,
      `status=${result.status}`,
      `stderr=${result.stderr}`,
    ].join('\n')).toBe(false);
    expect(result.elapsedMs).toBeLessThan(11000);
    expect(result.status, result.stderr).toBe(0);
    const summary = JSON.parse(result.stdout) as {
      ok?: boolean;
      partial?: boolean;
      contextUsable?: boolean;
      contextText?: string;
      outcome?: { base?: { status?: string }; overlay?: { status?: string } };
      diagnostics?: { overlayUnavailable?: boolean };
    };
    expect(summary.ok).toBe(false);
    expect(summary.partial).toBe(true);
    expect(summary.contextUsable).toBe(true);
    expect(summary.contextText).toContain('timeoutBudgetBaseEvidence');
    expect(summary.outcome?.base?.status).toBe('available');
    expect(summary.outcome?.overlay?.status).toBe('unavailable');
    expect(summary.diagnostics?.overlayUnavailable).toBe(true);
  }, 20_000);

  it('keeps default warm-worker compatibility but never enlarges an explicit small budget', () => {
    expect(adapterModule.deriveWrapperRequestTimeoutMs).toBeTypeOf('function');
    const derive = adapterModule.deriveWrapperRequestTimeoutMs!;
    expect(derive(180_000, {
      timeoutMs: 60_000,
      timeoutMsExplicit: false,
      workerEnabled: true,
      query: 'ProjectShellComponent',
      maxFilesExplicit: false,
    })).toBe(175_000);
    expect(derive(1000, {
      timeoutMs: 1000,
      timeoutMsExplicit: true,
      workerEnabled: true,
      query: 'ProjectShellComponent',
      maxFilesExplicit: false,
    })).toBe(750);
  });

  it('caps Windows preflight spawnSync timeout to the remaining caller budget', () => {
    expect(adapterModule.readProcessStartIdentity).toBeTypeOf('function');
    let observedTimeoutMs: number | null = null;
    const result = adapterModule.readProcessStartIdentity!(1234, {
      platform: 'win32',
      deadlineAtMonotonicMs: 1300,
      nowMs: () => 1000,
      spawnSync: (_command: string, _args: string[], spawnOptions: { timeout?: number }) => {
        observedTimeoutMs = spawnOptions.timeout ?? null;
        return { status: null, stdout: '', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) };
      },
    });
    expect(observedTimeoutMs).toBe(300);
    expect(result).toMatchObject({ ok: false, timedOut: true });
  });
});