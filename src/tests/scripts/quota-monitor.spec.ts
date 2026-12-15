import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';

const tokenKeys = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_OAUTH_CLIENT_SECRET', 'SUPABASE_METRICS_SECRET', 'SUPABASE_SECRET_KEY', 'SUPABASE_ACCESS_TOKEN', 'SUPABASE_SERVICE_ROLE_KEY'];
const STARTUP_TIMEOUT_MS = 5_000;
const HTTP_REQUEST_TIMEOUT_MS = 2_000;
const KILL_TIMEOUT_MS = 2_000;
const FORCE_KILL_TIMEOUT_MS = 1_000;
const STDIO_CLOSE_TIMEOUT_MS = 500;
const HEALTH_POLL_INTERVAL_MS = 50;
const TEST_TIMEOUT_MS = 15_000;
const MAX_DIAGNOSTIC_CHARS = 4_000;
const MAX_RESPONSE_CHARS = 256_000;

type ServerState = 'starting' | 'ready' | 'stopping' | 'exited' | 'failed';

interface ServerHandle {
  child: ChildProcess;
  tempRoot: string;
  port: number;
  state: ServerState;
  stdout: string;
  stderr: string;
  error: Error | null;
  exit: { code: number | null; signal: NodeJS.Signals | null } | null;
  exitPromise: Promise<void>;
  closePromise: Promise<void>;
  stopPromise: Promise<void> | null;
}

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const servers: ServerHandle[] = [];

function appendBounded(current: string, chunk: string | Buffer): string {
  const next = current + chunk.toString();
  return next.length <= MAX_DIAGNOSTIC_CHARS ? next : next.slice(-MAX_DIAGNOSTIC_CHARS);
}

function untrack(server: ServerHandle): void {
  const index = servers.indexOf(server);
  if (index >= 0) servers.splice(index, 1);
}

function formatDiagnostics(server: ServerHandle, heading: string): string {
  const exit = server.exit
    ? `code=${server.exit.code ?? 'null'} signal=${server.exit.signal ?? 'null'}`
    : `code=${server.child.exitCode ?? 'null'} signal=${server.child.signalCode ?? 'null'}`;
  return [
    heading,
    `state=${server.state} pid=${server.child.pid ?? 'unknown'} port=${server.port} exit=${exit}`,
    `error=${server.error ? `${server.error.name}: ${server.error.message}` : 'none'}`,
    `stdout=${JSON.stringify(server.stdout)}`,
    `stderr=${JSON.stringify(server.stderr)}`,
  ].join('\n');
}

function isUnavailable(server: ServerHandle): boolean {
  return server.state === 'failed' || server.state === 'exited' || server.exit !== null;
}

async function reservePort(): Promise<number> {
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string' || address.port <= 0) {
      throw new Error('quota monitor test could not obtain an OS-assigned loopback port');
    }
    return address.port;
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
  }
}

function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function createServerHandle(child: ChildProcess, tempRoot: string, port: number): ServerHandle {
  let resolveExit!: () => void;
  let resolveClose!: () => void;
  const exitPromise = new Promise<void>(resolve => { resolveExit = resolve; });
  const closePromise = new Promise<void>(resolve => { resolveClose = resolve; });
  let server!: ServerHandle;

  server = {
    child,
    tempRoot,
    port,
    state: 'starting',
    stdout: '',
    stderr: '',
    error: null,
    exit: null,
    exitPromise,
    closePromise,
    stopPromise: null,
  };

  child.stdout?.on('data', chunk => { server.stdout = appendBounded(server.stdout, chunk); });
  child.stderr?.on('data', chunk => { server.stderr = appendBounded(server.stderr, chunk); });
  child.once('error', error => {
    server.error = error;
    if (server.state !== 'stopping' && server.state !== 'exited') server.state = 'failed';
    if (child.pid === undefined) {
      resolveExit();
      resolveClose();
    }
  });
  child.once('exit', (code, signal) => {
    server.exit = { code, signal };
    server.state = 'exited';
    resolveExit();
  });
  child.once('close', resolveClose);
  return server;
}

function get(
  server: ServerHandle,
  pathname: string,
  options: { timeoutMs?: number; includeDiagnostics?: boolean } = {},
): Promise<HttpResponse> {
  const timeoutMs = options.timeoutMs ?? HTTP_REQUEST_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const decorate = (error: unknown): Error => {
      const base = error instanceof Error ? error : new Error(String(error));
      if (!options.includeDiagnostics) return base;
      return new Error(`${base.message}\n${formatDiagnostics(server, `quota monitor HTTP failure for GET ${pathname}`)}`);
    };
    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      action();
    };
    let request: http.ClientRequest;
    try {
      request = http.get({
        hostname: '127.0.0.1',
        port: server.port,
        path: pathname,
        headers: { host: `127.0.0.1:${server.port}` },
      }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          if (settled) return;
          body += chunk;
          if (body.length > MAX_RESPONSE_CHARS) {
            request.destroy(new Error(`GET ${pathname} response exceeded ${MAX_RESPONSE_CHARS} characters`));
          }
        });
        response.on('aborted', () => settle(() => reject(decorate(new Error(`GET ${pathname} response was aborted`)))));
        response.on('error', error => settle(() => reject(decorate(error))));
        response.on('end', () => settle(() => resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body,
        })));
      });
    } catch (error) {
      reject(decorate(error));
      return;
    }
    timer = setTimeout(() => {
      request.destroy(new Error(`GET ${pathname} exceeded ${timeoutMs}ms`));
    }, timeoutMs);
    request.on('error', error => settle(() => reject(decorate(error))));
  });
}

async function waitForHealth(server: ServerHandle): Promise<void> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let lastFailure = 'no response';
  while (Date.now() < deadline) {
    if (isUnavailable(server)) {
      throw new Error(`quota monitor ${server.state} before readiness${server.error ? `: ${server.error.message}` : ''}`);
    }
    try {
      const remainingMs = Math.max(1, deadline - Date.now());
      const response = await get(server, '/api/health', {
        timeoutMs: Math.min(HTTP_REQUEST_TIMEOUT_MS, remainingMs),
      });
      if (response.status === 200) {
        server.state = 'ready';
        return;
      }
      lastFailure = `HTTP ${response.status}`;
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    if (isUnavailable(server)) break;
    await waitWithTimeout(server.exitPromise, HEALTH_POLL_INTERVAL_MS);
  }
  throw new Error(`quota monitor did not become healthy within ${STARTUP_TIMEOUT_MS}ms (last failure: ${lastFailure})`);
}

async function stop(server: ServerHandle): Promise<void> {
  if (server.stopPromise) return server.stopPromise;
  server.stopPromise = (async () => {
    try {
      if (!server.exit && server.child.pid !== undefined
        && server.child.exitCode === null && server.child.signalCode === null) {
        if (server.state === 'starting' || server.state === 'ready') server.state = 'stopping';
        try {
          server.child.kill();
        } catch (error) {
          server.error ??= error instanceof Error ? error : new Error(String(error));
        }
        if (!await waitWithTimeout(server.exitPromise, KILL_TIMEOUT_MS)) {
          try {
            server.child.kill('SIGKILL');
          } catch (error) {
            server.error ??= error instanceof Error ? error : new Error(String(error));
          }
          if (!await waitWithTimeout(server.exitPromise, FORCE_KILL_TIMEOUT_MS)) {
            throw new Error(formatDiagnostics(server, 'quota monitor did not exit after SIGTERM/SIGKILL'));
          }
        }
      } else if (server.child.pid === undefined) {
        await waitWithTimeout(server.exitPromise, STDIO_CLOSE_TIMEOUT_MS);
      }

      if (server.exit || server.child.pid === undefined) {
        await waitWithTimeout(server.closePromise, STDIO_CLOSE_TIMEOUT_MS);
      } else {
        throw new Error(formatDiagnostics(server, 'quota monitor exited without a confirmed exit event'));
      }
      rmSync(server.tempRoot, { recursive: true, force: true });
    } finally {
      untrack(server);
    }
  })();
  return server.stopPromise;
}

async function start(): Promise<ServerHandle> {
  const tempRoot = mkdtempSync(join(tmpdir(), 'nanoflow-c249-quota-spec-'));
  let server: ServerHandle | null = null;
  try {
    // quota-monitor validates same-origin requests against a concrete numeric port, so reserve one OS-assigned port up front.
    const port = await reservePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      QUOTA_MONITOR_DATA_DIR: tempRoot,
      QUOTA_MONITOR_PORT: String(port),
      QUOTA_MONITOR_AUTOCOLLECT: '0',
    };
    for (const key of tokenKeys) delete env[key];
    const child = spawn(process.execPath, ['scripts/quota-monitor.cjs'], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    server = createServerHandle(child, tempRoot, port);
    servers.push(server);
    await waitForHealth(server);
    return server;
  } catch (error) {
    const startupFailure = error instanceof Error ? error.message : String(error);
    if (!server) {
      rmSync(tempRoot, { recursive: true, force: true });
      throw new Error(`quota monitor startup failed before spawn: ${startupFailure}`);
    }
    let cleanupFailure = '';
    try {
      await stop(server);
    } catch (stopError) {
      cleanupFailure = `\ncleanup=${stopError instanceof Error ? stopError.message : String(stopError)}`;
    }
    throw new Error(`${formatDiagnostics(server, `quota monitor startup failed: ${startupFailure}`)}${cleanupFailure}`);
  }
}

afterEach(async () => {
  let firstError: unknown;
  for (const server of servers.splice(0)) {
    try {
      await stop(server);
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError) throw firstError;
});

describe('quota-monitor local safe read contract', () => {
  it('keeps safe GET endpoints loopback-only and credential-free', async () => {
    const server = await start();
    for (const pathname of ['/', '/api/health', '/api/oauth-apps', '/api/config', '/api/snapshot']) {
      const response = await get(server, pathname, { includeDiagnostics: true });
      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toContain('no-store');
      expect(response.headers['content-security-policy']).toContain("default-src 'self'");
      expect(response.body).not.toMatch(/(?:sk-|ctx7|token|secret|api[_-]?key)[A-Za-z0-9_-]{12,}/i);
    }
    expect((await get(server, '/api/oauth-apps', { includeDiagnostics: true })).body).toMatch(/"cloudflare":false/);
    expect((await get(server, '/api/oauth-apps', { includeDiagnostics: true })).body).toMatch(/"supabase":false/);
  }, TEST_TIMEOUT_MS);
});
