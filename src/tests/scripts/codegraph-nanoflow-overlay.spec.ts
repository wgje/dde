import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CodegraphOverlaySpecContext } from './codegraph-nanoflow-overlay.spec-context';
import { registerCodegraphOverlayBaseSpecs } from './codegraph-nanoflow-overlay-base.spec-helpers';
import {
  officialCodeGraphLanguages,
  officialCodeGraphNodeKinds,
} from './codegraph-nanoflow-overlay-codegraph-constants.spec-helpers';
import { registerCodegraphOverlayContext7Specs } from './codegraph-nanoflow-overlay-context7.spec-helpers';
import {
  createOverlayQueryTestRunner,
  publishOverlayAtRoot,
  upgradeLegacyOverlayFixture,
} from './codegraph-overlay-generation-test-helpers';
import { writeCodegraphOverlayCoreFixtureFiles } from './codegraph-nanoflow-overlay-fixture-core.spec-helpers';
import { writeCodegraphOverlayGraphFixtureFiles } from './codegraph-nanoflow-overlay-fixture-graph.spec-helpers';
import { registerCodegraphOverlayJsonProjectionSpecs } from './codegraph-nanoflow-overlay-json-projection.spec-helpers';
import { registerCodegraphOverlayMarkdownBudgetSpecs } from './codegraph-nanoflow-overlay-markdown-budget.spec-helpers';
import { registerCodegraphOverlayMcpLifecycleSpecs } from './codegraph-nanoflow-overlay-mcp-lifecycle.spec-helpers';
import { registerCodegraphOverlayMcpContextQualitySpecs } from './codegraph-nanoflow-overlay-mcp-context-quality.spec-helpers';
import { extractContextSourceHeaders, writeOverlayResponseScript } from './codegraph-nanoflow-overlay-mcp-context-quality.helpers';
import { registerCodegraphOverlayMcpResilienceSpecs } from './codegraph-nanoflow-overlay-mcp-resilience.spec-helpers';
import { registerCodegraphOverlayMcpToolSpecs } from './codegraph-nanoflow-overlay-mcp-tools.spec-helpers';
import { registerCodegraphOverlayAndroidImportQuerySpecs } from './codegraph-nanoflow-overlay-query-android-imports.spec-helpers';
import { registerCodegraphOverlayModuleRelationSpecs } from './codegraph-nanoflow-overlay-modules-relations.spec-helpers';
import { registerCodegraphOverlayObjectModuleSpecs } from './codegraph-nanoflow-overlay-object-module.spec-helpers';
import { registerCodegraphOverlayPriorityAndEnumSpecs } from './codegraph-nanoflow-overlay-priority-enums.spec-helpers';
import { registerCodegraphOverlayQuerySpecs } from './codegraph-nanoflow-overlay-query.spec-helpers';
import { registerCodegraphOverlayTypeParameterSpecs } from './codegraph-nanoflow-overlay-type-parameters.spec-helpers';
import { registerCodegraphOverlayTypeScriptCoreSpecs } from './codegraph-nanoflow-overlay-typescript-core.spec-helpers';
import { registerCodegraphOverlayTypeScriptFilteringSpecs } from './codegraph-nanoflow-overlay-typescript-filtering.spec-helpers';

const repoRoot = path.resolve(__dirname, '../../..');
const scriptPath = path.join(repoRoot, 'scripts', 'generate-codegraph-nanoflow-overlay.mjs');
const queryScriptPath = path.join(repoRoot, 'scripts', 'query-codegraph-nanoflow-overlay.mjs');
const queryTestRunnerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-query-test-runner-'));
const queryTestRunnerPath = createOverlayQueryTestRunner({
  directory: queryTestRunnerRoot,
  generatorScriptPath: scriptPath,
  queryScriptPath,
});
const androidImportSourceDefaultEnv = 'NANOFLOW_CODEGRAPH_ANDROID_IMPORT_SOURCE_DEFAULT';
const androidFunctionSourceDefaultEnv = 'NANOFLOW_CODEGRAPH_ANDROID_FUNCTION_SOURCE_DEFAULT';
const androidSourceDefaultEnvNames = new Set([androidImportSourceDefaultEnv, androidFunctionSourceDefaultEnv].map(key => key.toLowerCase()));
const wrapperScriptPath = path.join(repoRoot, 'scripts', 'codegraph-nanoflow-mcp-stdio.cjs');
const codexConfigHelperPath = path.join(repoRoot, 'scripts', 'codegraph-codex-config.cjs');
const adapterContextScriptPath = path.join(repoRoot, 'scripts', 'codegraph-adapter-context.cjs');
const adapterDoctorScriptPath = path.join(repoRoot, 'scripts', 'codegraph-adapter-doctor.cjs');
const mcpSmokeScriptPath = path.join(repoRoot, 'scripts', 'smoke-codegraph-mcp-wrapper.cjs');
const adaptationDocPath = path.join(repoRoot, 'docs', 'codegraph-nanoflow-adaptation.md');
const WRAPPER_STDOUT_TIMEOUT_MS = 10_000;
const WRAPPER_REPO_OVERLAY_RESPONSE_TIMEOUT_MS = 60_000;
const WRAPPER_REPO_OVERLAY_TEST_TIMEOUT_MS = 90_000;
const WRAPPER_REPO_OVERLAY_ENV = {
  NANOFLOW_CODEGRAPH_OVERLAY_QUERY_TIMEOUT_MS: String(WRAPPER_REPO_OVERLAY_RESPONSE_TIMEOUT_MS),
  NANOFLOW_CODEGRAPH_CONTEXT_PACK_TIMEOUT_MS: String(WRAPPER_REPO_OVERLAY_RESPONSE_TIMEOUT_MS),
  NANOFLOW_CODEGRAPH_REFRESH_ON_STARTUP: '0',
  // These fixtures implement one-shot JSON, not the resident worker protocol.
  NANOFLOW_CODEGRAPH_OVERLAY_WORKER_ENABLED: '0',
  NANOFLOW_CODEGRAPH_OVERLAY_PREWARM: '0',
};
const DIRECT_FIXTURE_ENV = {
  NANOFLOW_CODEGRAPH_OVERLAY_WORKER_ENABLED: '0',
  NANOFLOW_CODEGRAPH_OVERLAY_PREWARM: '0',
};
const directFixtureEnvNames = new Set(Object.keys(DIRECT_FIXTURE_ENV).map(key => key.toLowerCase()));
const originalDirectFixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => directFixtureEnvNames.has(key.toLowerCase())));
function applyDirectFixtureEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) if (directFixtureEnvNames.has(key.toLowerCase())) delete env[key];
  Object.assign(env, DIRECT_FIXTURE_ENV);
}
const tempRoots: string[] = [];
const dirtyFixtureRoots = new Set<string>();
const originalWrapperLogPath = process.env.NANOFLOW_CODEGRAPH_MCP_LOG;
const originalAndroidSourceDefaultEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => androidSourceDefaultEnvNames.has(key.toLowerCase())));

function removeAndroidSourceDefaultEnvAliases(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (androidSourceDefaultEnvNames.has(key.toLowerCase())) delete env[key];
  }
}

function writeFile(root: string, relativePath: string, content: string): void {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  dirtyFixtureRoots.add(root);
}

function makeFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-overlay-'));
  tempRoots.push(root);
  writeCodegraphOverlayCoreFixtureFiles(root, writeFile);
  writeCodegraphOverlayGraphFixtureFiles(root, writeFile);
  return root;
}

function runOverlay(root: string, args: string[] = []) {
  return spawnSync(process.execPath, [scriptPath, '--root', root, '--stdout', ...args], {
    cwd: repoRoot,
    encoding: 'utf-8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function makeFreshMcpFixture(): string {
  const root = makeFixture();
  for (const relativePath of [
    'scripts/query-codegraph-nanoflow-overlay.mjs',
    'scripts/contracts/codegraph-nanoflow-overlay-v1.json',
    'scripts/contracts/codegraph-overlay-generation-v1.json',
    'scripts/lib/codegraph-nanoflow-overlay-v1-schema.cjs',
    'scripts/lib/codegraph-nanoflow-overlay-v1-schema-angular-support.cjs',
    'scripts/lib/codegraph-nanoflow-overlay-v1-schema-graph.cjs',
    'scripts/lib/codegraph-nanoflow-overlay-v1-schema-supabase-android.cjs',
    'scripts/lib/codegraph-nanoflow-overlay-v1-schema-typescript.cjs',
    'scripts/lib/codegraph-overlay-baseline.cjs',
    'scripts/lib/codegraph-overlay-candidate-index.mjs',
    'scripts/lib/codegraph-overlay-context-assembly.mjs',
    'scripts/lib/codegraph-overlay-current-receipt.cjs',
    'scripts/lib/codegraph-overlay-generation-format.cjs',
    'scripts/lib/codegraph-overlay-native-codeblock-evidence.mjs',
    'scripts/lib/codegraph-overlay-native-codeblock-selection.mjs',
    'scripts/lib/codegraph-overlay-output-projection.mjs',
    'scripts/lib/codegraph-overlay-query-terms.mjs',
    'scripts/lib/codegraph-overlay-semantic-selection.mjs',
    'scripts/lib/codegraph-source-policy.cjs',
  ]) {
    writeFile(root, relativePath, fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'));
  }
  writeFile(
    root,
    'src/app/core/shell/project-shell.component.ts',
    [
      "import { Component } from '@angular/core';",
      '',
      '@Component({',
      "  selector: 'app-project-shell',",
      '  standalone: true,',
      "  template: '<main>Project shell</main>',",
      '})',
      'export class ProjectShellComponent {}',
      '',
    ].join('\n'),
  );
  const result = runOverlay(root);
  expectSpawnSuccess(result);
  publishOverlayAtRoot(root, JSON.parse(result.stdout));
  dirtyFixtureRoots.delete(root);
  return root;
}

function queryOverlay(
  root: string,
  query: string,
  args: string[] | number = [],
  envOverrides: NodeJS.ProcessEnv = {},
  publishCurrent = true,
) {
  const requestedArgs = typeof args === 'number' ? ['--limit', String(args)] : args;
  const overlayArgIndex = requestedArgs.indexOf('--overlay');
  const explicitFixtureOverlayPath = overlayArgIndex >= 0 ? requestedArgs[overlayArgIndex + 1] : undefined;
  const defaultFixtureOverlayPath = path.join(root, '.codegraph', 'nanoflow-overlay.json');
  const fixtureOverlayPath = explicitFixtureOverlayPath
    ? path.join(root, explicitFixtureOverlayPath)
    : dirtyFixtureRoots.has(root) && fs.existsSync(defaultFixtureOverlayPath)
      ? defaultFixtureOverlayPath
      : undefined;
  const extraArgs = overlayArgIndex < 0
    ? requestedArgs
    : requestedArgs.filter((_arg, index) => index !== overlayArgIndex && index !== overlayArgIndex + 1);
  if (publishCurrent && (fixtureOverlayPath || dirtyFixtureRoots.has(root))) {
    const generated = runOverlay(root);
    expectSpawnSuccess(generated);
    let generatedOverlay = JSON.parse(generated.stdout);
    if (fixtureOverlayPath) generatedOverlay = upgradeLegacyOverlayFixture(
      generatedOverlay,
      JSON.parse(fs.readFileSync(fixtureOverlayPath, 'utf8')),
    );
    publishOverlayAtRoot(root, generatedOverlay);
    dirtyFixtureRoots.delete(root);
  }
  const env = { ...process.env };
  removeAndroidSourceDefaultEnvAliases(env);
  env[androidFunctionSourceDefaultEnv] = 'local';
  Object.assign(env, envOverrides);
  return spawnSync(process.execPath, [queryScriptPath, '--root', root, '--query', query, '--json', ...extraArgs], {
    cwd: repoRoot,
    encoding: 'utf-8',
    env,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function expectSpawnSuccess(result: ReturnType<typeof spawnSync>): void {
  expect(result.status, [
    `stderr: ${result.stderr}`,
    `stdout: ${result.stdout}`,
    `error: ${result.error?.message ?? ''}`,
  ].join('\n')).toBe(0);
}

function normalizeGeneratedTimestamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => normalizeGeneratedTimestamps(item));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    key === 'generatedAt' || key === 'updatedAt'
      ? `<normalized-${key}>`
      : normalizeGeneratedTimestamps(item),
  ]));
}

function makeFakeCodegraph(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-fake-'));
  tempRoots.push(root);
  const fakePath = path.join(root, 'fake-codegraph.cjs');
  fs.writeFileSync(
    fakePath,
    [
      "'use strict';",
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      "  if (!line.trim()) return;",
      "  const message = JSON.parse(line);",
      "  if (message.method === 'tools/list') {",
      "    console.log(JSON.stringify({",
      "      jsonrpc: '2.0',",
      "      id: message.id,",
      "      result: { tools: [{ name: 'codegraph_explore', description: 'fake', inputSchema: { type: 'object' } }] },",
      "    }));",
      "    return;",
      "  }",
      "  if (message.method === 'tools/call' && message.params?.name === 'codegraph_explore') {",
      "    console.log(JSON.stringify({",
      "      jsonrpc: '2.0',",
      "      id: message.id,",
      "      result: { content: [{ type: 'text', text: '## Exploration: ' + message.params.arguments.query + '\\nbase codegraph context' }] },",
      "    }));",
      "    return;",
      "  }",
      "  console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [] } }));",
      "});",
      '',
    ].join('\n'),
  );
  return fakePath;
}

function makeContentLengthFakeCodegraph(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-framed-fake-'));
  tempRoots.push(root);
  const fakePath = path.join(root, 'fake-codegraph-framed.cjs');
  fs.writeFileSync(
    fakePath,
    [
      "'use strict';",
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "function writeFrame(message) {",
      "  const payload = Buffer.from(JSON.stringify(message), 'utf8');",
      "  process.stdout.write('Content-Length: ' + payload.length + '\\r\\n\\r\\n');",
      "  process.stdout.write(payload);",
      "}",
      "rl.on('line', line => {",
      "  if (!line.trim()) return;",
      "  const message = JSON.parse(line);",
      "  if (message.method === 'tools/list') {",
      "    writeFrame({",
      "      jsonrpc: '2.0',",
      "      id: message.id,",
      "      result: { tools: [{ name: 'codegraph_explore', description: 'fake', inputSchema: { type: 'object' } }] },",
      "    });",
      "    return;",
      "  }",
      "  writeFrame({ jsonrpc: '2.0', id: message.id, result: { content: [] } });",
      "});",
      '',
    ].join('\n'),
  );
  return fakePath;
}

function makeSlowFakeCodegraph(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-slow-fake-'));
  tempRoots.push(root);
  const fakePath = path.join(root, 'fake-codegraph.cjs');
  fs.writeFileSync(
    fakePath,
    [
      "'use strict';",
      "process.stdin.resume();",
      "process.stdin.on('end', () => {",
      "  setTimeout(() => process.exit(0), 50);",
      "});",
      "setInterval(() => {}, 1000);",
      '',
    ].join('\n'),
  );
  return fakePath;
}

function makeExitingToolsListFakeCodegraph(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-exiting-tools-list-fake-'));
  tempRoots.push(root);
  const fakePath = path.join(root, 'fake-codegraph.cjs');
  fs.writeFileSync(
    fakePath,
    [
      "'use strict';",
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      "  if (!line.trim()) return;",
      "  const message = JSON.parse(line);",
      "  if (message.method === 'tools/list') {",
      "    console.log(JSON.stringify({",
      "      jsonrpc: '2.0',",
      "      id: message.id,",
      "      result: { tools: [{ name: 'codegraph_explore', description: 'fake', inputSchema: { type: 'object' } }] },",
      "    }));",
      "    setTimeout(() => process.exit(0), 10);",
      "    return;",
      "  }",
      "  console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [] } }));",
      "});",
      '',
    ].join('\n'),
  );
  return fakePath;
}

function makeReplayBackpressureFakeCodegraph(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-replay-backpressure-fake-'));
  tempRoots.push(root);
  const fakePath = path.join(root, 'fake-codegraph.cjs');
  fs.writeFileSync(
    fakePath,
    [
      "'use strict';",
      "const fs = require('node:fs');",
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "const statePath = process.env.FAKE_CODEGRAPH_STATE_PATH;",
      "const messagesPath = process.env.FAKE_CODEGRAPH_MESSAGES_PATH;",
      "let lineCount = 0;",
      "const runCount = statePath && fs.existsSync(statePath) ? Number(fs.readFileSync(statePath, 'utf8')) : 0;",
      "if (statePath) fs.writeFileSync(statePath, String(runCount + 1));",
      "if (runCount === 0) {",
      "  setTimeout(() => process.exit(70), 5000);",
      "}",
      "if (runCount === 1) {",
      "  process.stdin.pause();",
      "  setTimeout(() => process.exit(70), 50);",
      "  return;",
      "}",
      "rl.on('line', line => {",
      "  if (!line.trim()) return;",
      "  lineCount += 1;",
      "  const message = JSON.parse(line);",
      "  if (messagesPath) fs.appendFileSync(messagesPath, JSON.stringify({ runCount, lineCount, method: message.method, id: message.id }) + '\\n');",
      "  if (message.id === undefined) return;",
      "  if (message.method === 'initialize') {",
      "    console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake-codegraph', version: '1.0.0' } } }));",
      "    return;",
      "  }",
      "  if (message.method === 'tools/list') {",
      "    console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'codegraph_explore', description: 'fake', inputSchema: { type: 'object' } }] } }));",
      "    if (runCount === 0) setTimeout(() => process.exit(70), 10);",
      "    return;",
      "  }",
      "  console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [] } }));",
      "});",
      '',
    ].join('\n'),
  );
  return fakePath;
}

function makeHangingExploreFakeCodegraph(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-hanging-explore-fake-'));
  tempRoots.push(root);
  const fakePath = path.join(root, 'fake-codegraph.cjs');
  fs.writeFileSync(
    fakePath,
    [
      "'use strict';",
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      "  if (!line.trim()) return;",
      "  const message = JSON.parse(line);",
      "  if (message.method === 'tools/list') {",
      "    console.log(JSON.stringify({",
      "      jsonrpc: '2.0',",
      "      id: message.id,",
      "      result: { tools: [{ name: 'codegraph_explore', description: 'fake', inputSchema: { type: 'object' } }] },",
      "    }));",
      "    return;",
      "  }",
      "  if (message.method === 'tools/call' && message.params?.name === 'codegraph_explore') {",
      "    return;",
      "  }",
      "  console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [] } }));",
      "});",
      '',
    ].join('\n'),
  );
  return fakePath;
}

function makeDelayedExploreFakeCodegraph(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-delayed-explore-fake-'));
  tempRoots.push(root);
  const fakePath = path.join(root, 'fake-codegraph.cjs');
  fs.writeFileSync(
    fakePath,
    [
      "'use strict';",
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "const delayMs = Number(process.env.FAKE_CODEGRAPH_EXPLORE_DELAY_MS || '200');",
      "rl.on('line', line => {",
      "  if (!line.trim()) return;",
      "  const message = JSON.parse(line);",
      "  if (message.method === 'tools/list') {",
      "    console.log(JSON.stringify({",
      "      jsonrpc: '2.0',",
      "      id: message.id,",
      "      result: { tools: [{ name: 'codegraph_explore', description: 'fake', inputSchema: { type: 'object' } }] },",
      "    }));",
      "    return;",
      "  }",
      "  if (message.method === 'tools/call' && message.params?.name === 'codegraph_explore') {",
      "    setTimeout(() => {",
      "      console.log(JSON.stringify({",
      "        jsonrpc: '2.0',",
      "        id: message.id,",
      "        result: { content: [{ type: 'text', text: 'late base codegraph context' }] },",
      "      }));",
      "    }, delayMs);",
      "    return;",
      "  }",
      "  console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [] } }));",
      "});",
      '',
    ].join('\n'),
  );
  return fakePath;
}

function makeBlockedInputFakeCodegraph(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-blocked-input-fake-'));
  tempRoots.push(root);
  const fakePath = path.join(root, 'fake-codegraph.cjs');
  fs.writeFileSync(
    fakePath,
    [
      "'use strict';",
      "// Simulate a wedged codegraph child that stays alive but stops consuming stdin.",
      "setInterval(() => {}, 1000);",
      '',
    ].join('\n'),
  );
  return fakePath;
}

function makeMalformedContentFakeCodegraph(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-malformed-content-fake-'));
  tempRoots.push(root);
  const fakePath = path.join(root, 'fake-codegraph.cjs');
  fs.writeFileSync(
    fakePath,
    [
      "'use strict';",
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      "  if (!line.trim()) return;",
      "  const message = JSON.parse(line);",
      "  if (message.method === 'tools/list') {",
      "    console.log(JSON.stringify({",
      "      jsonrpc: '2.0',",
      "      id: message.id,",
      "      result: { tools: [{ name: 'codegraph_explore', description: 'fake', inputSchema: { type: 'object' } }] },",
      "    }));",
      "    return;",
      "  }",
      "  if (message.method === 'tools/call' && message.params?.name === 'codegraph_explore') {",
      "    console.log(JSON.stringify({",
      "      jsonrpc: '2.0',",
      "      id: message.id,",
      "      result: { content: [{ type: 'text', text: 42 }] },",
      "    }));",
      "    return;",
      "  }",
      "  console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [] } }));",
      "});",
      '',
    ].join('\n'),
  );
  return fakePath;
}

function parseJsonLines(filePath: string): Array<Record<string, unknown>> {
  return fs.readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function parseJsonLinesFromText(text: string): Array<Record<string, unknown>> {
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function waitForLogEvent(
  filePath: string,
  event: string,
  timeoutMs = 10_000,
  predicate: (entry: Record<string, unknown>) => boolean = () => true,
): Promise<Record<string, unknown>> {
  const eventPromise = (async () => {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (fs.existsSync(filePath)) {
        const text = fs.readFileSync(filePath, 'utf8');
        // The writer may still be appending the last record, even if its JSON is valid.
        const completedRecords = text.slice(0, text.lastIndexOf('\n') + 1);
        const match = parseJsonLinesFromText(completedRecords).find((entry) => entry.event === event && predicate(entry));
        if (match) {
          return match;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    // A permanently truncated final record remains invalid evidence at the deadline.
    if (fs.existsSync(filePath)) parseJsonLines(filePath);
    throw new Error(`Timed out waiting for log event ${event} in ${filePath}`);
  })();
  // Callers may await this only after a parallel writer or another log event.
  void eventPromise.catch(() => undefined);
  return eventPromise;
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      resolve({ code, signal });
    });
  });
}

function readJsonLine(child: ChildProcessWithoutNullStreams, timeoutMs = WRAPPER_STDOUT_TIMEOUT_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for wrapper stdout. Buffer: ${buffer}`));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex === -1) return;

      const line = buffer.slice(0, newlineIndex).trim();
      cleanup();
      try {
        resolve(JSON.parse(line));
      } catch (error) {
        reject(error);
      }
    };

    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`Wrapper exited before response: ${code}`));
    };

    function cleanup(): void {
      clearTimeout(timeout);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
    }

    child.stdout.on('data', onData);
    child.on('exit', onExit);
  });
}

function writeMcpFrame(child: ChildProcessWithoutNullStreams, message: unknown): void {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  child.stdin.write(`Content-Length: ${payload.length}\r\n\r\n`);
  child.stdin.write(payload);
}

function writeManyJsonLines(
  child: ChildProcessWithoutNullStreams,
  messages: unknown[],
  stopSignal: Promise<unknown>,
): Promise<void> {
  const writePromise = (async () => {
    let streamClosed = false;
    let stopRequested = false;
    let notifyStreamError: (() => void) | undefined;
    const streamErrorSignal = new Promise<void>((resolve) => {
      notifyStreamError = resolve;
    });
    const stopSignalSettled = stopSignal.then(() => {
      stopRequested = true;
    });
    void stopSignalSettled.catch(() => undefined);
    const onError = () => {
      streamClosed = true;
      notifyStreamError?.();
    };
    child.stdin.on('error', onError);
    try {
      for (const message of messages) {
        if (stopRequested || streamClosed || child.stdin.destroyed || child.stdin.writableEnded) {
          return;
        }

        const line = `${JSON.stringify(message)}\n`;
        const canContinue = child.stdin.write(line);
        if (canContinue) {
          await Promise.race([
            new Promise<void>((resolve) => setImmediate(resolve)),
            stopSignalSettled,
            streamErrorSignal,
          ]);
          continue;
        }

        let onDrain: (() => void) | undefined;
        const drainSignal = new Promise<void>((resolve) => {
          onDrain = resolve;
          child.stdin.once('drain', resolve);
        });
        try {
          await Promise.race([drainSignal, stopSignalSettled, streamErrorSignal]);
        } finally {
          if (onDrain) child.stdin.off('drain', onDrain);
        }
      }
    } finally {
      const detachInputErrorHandler = () => {
        child.stdin.off('error', onError);
      };
      if (child.stdin.closed) detachInputErrorHandler();
      else child.stdin.once('close', detachInputErrorHandler);
    }
  })();
  // Preserve a rejected stop signal for a later await without an unhandled rejection.
  void writePromise.catch(() => undefined);
  return writePromise;
}
async function removeTempRoot(root: string): Promise<void> {
  dirtyFixtureRoots.delete(root);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' || attempt === 4) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function readMcpFrame(child: ChildProcessWithoutNullStreams): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for wrapper MCP frame. Buffer: ${buffer.toString('utf8')}`));
    }, 10_000);

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = findMcpHeaderEnd(buffer);
      if (!headerEnd) return;

      const header = buffer.slice(0, headerEnd.index).toString('utf8');
      const match = /^Content-Length:\s*(\d+)\s*$/im.exec(header);
      if (!match) {
        cleanup();
        reject(new Error(`Invalid MCP frame header: ${header}`));
        return;
      }

      const bodyLength = Number(match[1]);
      const bodyStart = headerEnd.index + headerEnd.length;
      const bodyEnd = bodyStart + bodyLength;
      if (buffer.length < bodyEnd) return;

      const body = buffer.slice(bodyStart, bodyEnd).toString('utf8');
      cleanup();
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(error);
      }
    };

    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`Wrapper exited before MCP frame: ${code}`));
    };

    function cleanup(): void {
      clearTimeout(timeout);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
    }

    child.stdout.on('data', onData);
    child.on('exit', onExit);
  });
}

function findMcpHeaderEnd(buffer: Buffer): { index: number; length: number } | null {
  const crlfIndex = buffer.indexOf(Buffer.from('\r\n\r\n'));
  if (crlfIndex !== -1) return { index: crlfIndex, length: 4 };

  const lfIndex = buffer.indexOf(Buffer.from('\n\n'));
  if (lfIndex !== -1) return { index: lfIndex, length: 2 };

  return null;
}

describe('generate-codegraph-nanoflow-overlay', { timeout: 10_000 }, () => {
  it('preserves source filename case at every context-pack filesystem admission boundary', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-context-source-case-'));
    tempRoots.push(projectRoot);
    const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-context-source-outside-'));
    tempRoots.push(outsideRoot);
    writeFile(outsideRoot, 'ForeignSource.ts', 'export const REJECT_FOREIGN_SOURCE = true;\n');
    const sourcePath = 'src/CaseSensitiveSource.ts';
    writeFile(projectRoot, sourcePath, 'export const CASE_SENSITIVE_SOURCE_SENTINEL = true;\n');
    writeFile(projectRoot, 'AGENTS.md', '# CASE_SENSITIVE_AGENTS_SENTINEL\n');
    writeFile(projectRoot, 'src/WrongCaseSource.ts', 'export const REJECT_WRONG_CASE_SOURCE = true;\n');
    writeFile(projectRoot, 'node_modules/ForbiddenSource.ts', 'export const REJECT_DEPENDENCY_SOURCE = true;\n');
    const nodes = [
      { filePath: sourcePath, name: 'CaseSensitiveSource', language: 'typescript' },
      { filePath: 'AGENTS.md', name: 'CaseSensitiveAgents', language: 'markdown' },
      { filePath: 'src/wrongcasesource.ts', name: 'WrongCaseSource', language: 'typescript' },
      { filePath: 'node_modules/ForbiddenSource.ts', name: 'ForbiddenSource', language: 'typescript' },
      { filePath: path.relative(projectRoot, path.join(outsideRoot, 'ForeignSource.ts')), name: 'ForeignSource', language: 'typescript' },
    ].map((node, index) => ({
      ...node,
      id: `case-sensitive:${index}`,
      kind: 'file',
      qualifiedName: node.name,
      startLine: 1,
      endLine: 1,
    }));
    writeOverlayResponseScript(projectRoot, {
      query: 'CaseSensitiveSource AGENTS.md WrongCaseSource ForbiddenSource ForeignSource',
      matches: nodes.map(node => ({ kind: node.kind, name: node.name, file: node.filePath })),
      nodes,
      relationshipGroups: {},
      coverage: { typescriptFiles: 3, graphNodes: nodes.length, graphEdges: 0 },
    });
    const preloadPath = path.join(projectRoot, 'case-sensitive-source-fs.cjs');
    fs.writeFileSync(preloadPath, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `const fixtureRoot = ${JSON.stringify(projectRoot)};`,
      'function assertSourceCase(filePath) {',
      "  if (typeof filePath !== 'string') return;",
      '  const relative = path.relative(fixtureRoot, path.resolve(filePath));',
      "  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;",
      '  let parent = fixtureRoot;',
      '  for (const part of relative.split(path.sep)) {',
      '    let entries;',
      '    try { entries = fs.readdirSync(parent); } catch { return; }',
      '    if (!entries.includes(part) && entries.some(entry => entry.toLowerCase() === part.toLowerCase())) {',
      "      throw Object.assign(new Error('ENOENT: source path case mismatch'), { code: 'ENOENT' });",
      '    }',
      '    parent = path.join(parent, part);',
      '  }',
      '}',
      "for (const method of ['statSync', 'readFileSync']) {",
      '  const original = fs[method];',
      '  fs[method] = function(filePath, ...args) {',
      '    assertSourceCase(filePath);',
      '    return original.call(fs, filePath, ...args);',
      '  };',
      '}',
    ].join('\n'));
    const child = spawn(process.execPath, [
      '--require', preloadPath, wrapperScriptPath, makeFakeCodegraph(), 'serve', '--mcp', '--path', projectRoot,
    ], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...DIRECT_FIXTURE_ENV },
    });
    try {
      const responsePromise = readJsonLine(child, 8_000);
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0', id: 431, method: 'tools/call',
        params: { name: 'nanoflow_context_pack', arguments: { query: 'CaseSensitiveSource AGENTS.md WrongCaseSource ForbiddenSource ForeignSource', overlayLimit: 20 } },
      })}\n`);
      const response = await responsePromise as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(response.result.isError).toBe(false);
      const text = response.result.content[0].text;
      const sourceHeaders = extractContextSourceHeaders(text);
      expect(sourceHeaders.some(header => header.startsWith(sourcePath))).toBe(true);
      expect(sourceHeaders.some(header => header.startsWith('AGENTS.md'))).toBe(true);
      expect(text).toContain('CASE_SENSITIVE_SOURCE_SENTINEL');
      expect(text).toContain('CASE_SENSITIVE_AGENTS_SENTINEL');
      expect(text).not.toContain('REJECT_WRONG_CASE_SOURCE');
      expect(text).not.toContain('REJECT_DEPENDENCY_SOURCE');
      expect(text).not.toContain('REJECT_FOREIGN_SOURCE');
    } finally {
      child.kill();
    }
  });
  it('keeps pending fixture input errors handled until stdin closes', async () => {
    const callbacks: Array<(error?: Error | null) => void> = [];
    const stdin = new Writable({
      write(_chunk, _encoding, callback) {
        callbacks.push(callback);
      },
    });
    const child = { stdin } as ChildProcessWithoutNullStreams;
    let observedError: Error | undefined;
    stdin.once('error', error => { observedError = error; });
    const closePromise = new Promise<void>(resolve => stdin.once('close', resolve));
    try {
      await writeManyJsonLines(child, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }], Promise.resolve());
      const pendingErrorListeners = stdin.listenerCount('error');
      const pipeError = Object.assign(new Error('fixture input closed with pending write'), { code: 'EPIPE' });
      callbacks[0](pipeError);
      await closePromise;
      expect(observedError).toBe(pipeError);
      expect(pendingErrorListeners).toBe(2);
      expect(stdin.listenerCount('error')).toBe(0);
    } finally {
      stdin.destroy();
    }
  });

  afterAll(async () => {
    await removeTempRoot(queryTestRunnerRoot);
  });

  beforeEach(() => {
    applyDirectFixtureEnv(process.env);
    removeAndroidSourceDefaultEnvAliases(process.env);
    process.env[androidFunctionSourceDefaultEnv] = 'local';
    const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-codegraph-test-log-'));
    tempRoots.push(logRoot);
    process.env.NANOFLOW_CODEGRAPH_MCP_LOG = path.join(logRoot, 'wrapper.log');
  });

  afterEach(async () => {
    for (const key of Object.keys(process.env)) if (directFixtureEnvNames.has(key.toLowerCase())) delete process.env[key];
    Object.assign(process.env, originalDirectFixtureEnv);
    removeAndroidSourceDefaultEnvAliases(process.env);
    Object.assign(process.env, originalAndroidSourceDefaultEnv);
    if (originalWrapperLogPath === undefined) {
      delete process.env.NANOFLOW_CODEGRAPH_MCP_LOG;
    } else {
      process.env.NANOFLOW_CODEGRAPH_MCP_LOG = originalWrapperLogPath;
    }

    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root) await removeTempRoot(root);
    }
  });

  it('isolates one-shot fixture worker flags from inherited warm-worker environment aliases', () => {
    const inherited: NodeJS.ProcessEnv = {
      NANOFLOW_CODEGRAPH_OVERLAY_WORKER_ENABLED: '1',
      nanoflow_codegraph_overlay_worker_enabled: '1',
      NANOFLOW_CODEGRAPH_OVERLAY_PREWARM: '1',
      nanoflow_codegraph_overlay_prewarm: '1',
      CODEGRAPH_NO_DAEMON: '0',
    };
    applyDirectFixtureEnv(inherited);
    expect(inherited).toEqual({ ...DIRECT_FIXTURE_ENV, CODEGRAPH_NO_DAEMON: '0' });
    expect(process.env.NANOFLOW_CODEGRAPH_OVERLAY_WORKER_ENABLED).toBe('0');
    expect(process.env.NANOFLOW_CODEGRAPH_OVERLAY_PREWARM).toBe('0');
    expect(WRAPPER_REPO_OVERLAY_ENV).toEqual(expect.objectContaining(DIRECT_FIXTURE_ENV));
  });

  describe('JSONL log polling', () => {
    it('reads complete events before an unfinished append', async () => {
      const logPath = process.env.NANOFLOW_CODEGRAPH_MCP_LOG!;
      const readyEvent = { event: 'ready', bytes: 2048 };
      fs.writeFileSync(logPath, `${JSON.stringify(readyEvent)}\r\n{"event":"next`);

      await expect(waitForLogEvent(logPath, 'ready', 250)).resolves.toEqual(readyEvent);
      expect(() => parseJsonLines(logPath)).toThrow(SyntaxError);
    });

    it('waits for appended fragments and the final newline before parsing an event', async () => {
      const logPath = process.env.NANOFLOW_CODEGRAPH_MCP_LOG!;
      fs.writeFileSync(logPath, '{"event":"fragmented","bytes":');
      let settled = false;
      const eventPromise = waitForLogEvent(logPath, 'fragmented', 250);
      void eventPromise.then(() => { settled = true; }, () => { settled = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);

      fs.appendFileSync(logPath, '2048}');
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      expect(settled).toBe(false);

      fs.appendFileSync(logPath, '\n');
      await expect(eventPromise).resolves.toEqual({ event: 'fragmented', bytes: 2048 });
    });

    it.each([
      '{broken}\n',
      '{"event":"ready"}\n{broken}\n',
    ])('rejects complete malformed records: %j', async (contents) => {
      const logPath = process.env.NANOFLOW_CODEGRAPH_MCP_LOG!;
      fs.writeFileSync(logPath, contents);
      await expect(waitForLogEvent(logPath, 'ready', 250)).rejects.toBeInstanceOf(SyntaxError);
    });

    it('strictly validates a still-truncated final record when polling times out', async () => {
      const logPath = process.env.NANOFLOW_CODEGRAPH_MCP_LOG!;
      fs.writeFileSync(logPath, '{"event":"unfinished');
      await expect(waitForLogEvent(logPath, 'missing', 25)).rejects.toBeInstanceOf(SyntaxError);
      expect(() => parseJsonLines(logPath)).toThrow(SyntaxError);
    });

    it.each(['malformed', 'timeout', 'predicate'] as const)(
      'observes an early %s rejection without changing a later await',
      async (failureKind) => {
        const logPath = process.env.NANOFLOW_CODEGRAPH_MCP_LOG!;
        fs.writeFileSync(logPath, failureKind === 'malformed' ? '{broken}\n' : '{"event":"ready"}\n');
        const originalError = new Error('log predicate failed');
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
        process.on('unhandledRejection', onUnhandled);
        let eventPromise: Promise<Record<string, unknown>> | undefined;
        try {
          eventPromise = waitForLogEvent(
            logPath,
            failureKind === 'timeout' ? 'missing' : 'ready',
            25,
            () => { throw originalError; },
          );
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          const error = await eventPromise.catch((reason: unknown) => reason);
          expect(await eventPromise.catch((reason: unknown) => reason)).toBe(error);
          if (failureKind === 'predicate') expect(error).toBe(originalError);
          else if (failureKind === 'malformed') expect(error).toBeInstanceOf(SyntaxError);
          else expect(error).toEqual(expect.objectContaining({ message: expect.stringContaining('Timed out waiting for log event missing') }));
          expect(unhandled).toEqual([]);
        } finally {
          await eventPromise?.catch(() => undefined);
          process.off('unhandledRejection', onUnhandled);
        }
      },
    );

    it.each(['active', 'backpressured', 'empty'] as const)(
      'observes a rejected stop signal for an %s writer without changing a later await',
      async (writerState) => {
        const input = new Writable({
          highWaterMark: 1,
          write(_chunk, _encoding, callback) { if (writerState !== 'backpressured') callback(); },
        });
        const child = { stdin: input } as ChildProcessWithoutNullStreams;
        const closed = new Promise<void>((resolve) => input.once('close', resolve));
        const originalError = new Error('log polling failed');
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
        process.on('unhandledRejection', onUnhandled);
        let rejectStop: ((reason: Error) => void) | undefined;
        const stopSignal = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
        const writePromise = writeManyJsonLines(child, writerState === 'empty' ? [] : [{ id: 1 }], stopSignal);
        try {
          rejectStop!(originalError);
          await new Promise<void>((resolve) => setImmediate(resolve));
          const result = await writePromise.catch((reason: unknown) => reason);
          expect(result).toBe(writerState === 'empty' ? undefined : originalError);
          expect(input.listenerCount('drain')).toBe(0);
          expect(unhandled).toEqual([]);
        } finally {
          await writePromise.catch(() => undefined);
          input.destroy();
          await closed;
          process.off('unhandledRejection', onUnhandled);
        }
      },
    );
  });

  const context: CodegraphOverlaySpecContext = {
    repoRoot,
    scriptPath,
    queryScriptPath: queryTestRunnerPath,
    wrapperScriptPath,
    codexConfigHelperPath,
    adapterContextScriptPath,
    adapterDoctorScriptPath,
    mcpSmokeScriptPath,
    adaptationDocPath,
    WRAPPER_REPO_OVERLAY_RESPONSE_TIMEOUT_MS,
    WRAPPER_REPO_OVERLAY_TEST_TIMEOUT_MS,
    WRAPPER_REPO_OVERLAY_ENV,
    tempRoots,
    officialCodeGraphLanguages,
    officialCodeGraphNodeKinds,
    writeFile,
    makeFixture,
    makeFreshMcpFixture,
    runOverlay,
    queryOverlay,
    expectSpawnSuccess,
    makeFakeCodegraph,
    makeContentLengthFakeCodegraph,
    makeSlowFakeCodegraph,
    makeExitingToolsListFakeCodegraph,
    makeReplayBackpressureFakeCodegraph,
    makeHangingExploreFakeCodegraph,
    makeDelayedExploreFakeCodegraph,
    makeBlockedInputFakeCodegraph,
    makeMalformedContentFakeCodegraph,
    parseJsonLines,
    parseJsonLinesFromText,
    waitForLogEvent,
    waitForExit,
    readJsonLine,
    writeMcpFrame,
    writeManyJsonLines,
    readMcpFrame,
  };

  it('fails closed when source files disappear between overlay collection passes', () => {
    const root = makeFixture();
    const vanishingFile = path.join(root, 'src', 'vanishing-source.ts');
    writeFile(root, 'src/vanishing-source.ts', 'export const vanishingSource = 1;\n');
    const hookPath = path.join(root, 'delete-after-first-read.cjs');
    fs.writeFileSync(
      hookPath,
      [
        "'use strict';",
        "const fs = require('node:fs');",
        "const target = process.env.NANOFLOW_VANISHING_SOURCE_FILE;",
        "const originalReadFileSync = fs.readFileSync.bind(fs);",
        "let deleted = false;",
        "fs.readFileSync = function patchedReadFileSync(file, ...args) {",
        "  const result = originalReadFileSync(file, ...args);",
        "  if (!deleted && target && String(file) === target) {",
        "    deleted = true;",
        "    fs.unlinkSync(target);",
        "  }",
        "  return result;",
        "};",
        '',
      ].join('\n'),
    );

    const result = spawnSync(
      process.execPath,
      ['--require', hookPath, scriptPath, '--root', root, '--stdout'],
      {
        cwd: repoRoot,
        encoding: 'utf-8',
        env: {
          ...process.env,
          NANOFLOW_VANISHING_SOURCE_FILE: vanishingFile,
        },
        maxBuffer: 32 * 1024 * 1024,
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('codegraph-overlay-source-manifest-drift');
  });

  it('fails closed without CURRENT and advances each explicitly published generation', () => {
    const root = makeFixture();
    const missingCurrent = queryOverlay(root, 'app', [], {}, false);
    expect(missingCurrent.status).toBe(2);
    expect(missingCurrent.stdout).toBe('');
    expect(missingCurrent.stderr).toBe('overlay-current-current-missing\n');

    const generated = runOverlay(root);
    expectSpawnSuccess(generated);
    const overlay = JSON.parse(generated.stdout);
    const first = publishOverlayAtRoot(root, overlay);
    expect(first.current.sequence).toBe('1');
    expectSpawnSuccess(queryOverlay(root, 'app', [], {}, false));

    const second = publishOverlayAtRoot(root, overlay);
    expect(second.current.sequence).toBe('2');
    expectSpawnSuccess(queryOverlay(root, 'app', [], {}, false));
    expect(fs.existsSync(path.join(root, '.codegraph', 'nanoflow-overlay.json'))).toBe(false);
  });

  it('publishes fresh MCP fixtures through CURRENT without legacy raw overlay authority', () => {
    const root = makeFreshMcpFixture();
    expect(fs.existsSync(path.join(root, '.codegraph', 'nanoflow-generations', 'CURRENT.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.codegraph', 'nanoflow-overlay.json'))).toBe(false);
    expectSpawnSuccess(queryOverlay(root, 'ProjectShellComponent'));
  });

  registerCodegraphOverlayBaseSpecs(context);
  registerCodegraphOverlayQuerySpecs(context);
  registerCodegraphOverlayMarkdownBudgetSpecs(context);
  registerCodegraphOverlayJsonProjectionSpecs(context);
  registerCodegraphOverlayPriorityAndEnumSpecs(context);
  registerCodegraphOverlayTypeScriptCoreSpecs(context);
  registerCodegraphOverlayTypeScriptFilteringSpecs(context);
  registerCodegraphOverlayObjectModuleSpecs(context);
  registerCodegraphOverlayTypeParameterSpecs(context);
  registerCodegraphOverlayModuleRelationSpecs(context);
  registerCodegraphOverlayAndroidImportQuerySpecs(context);
  registerCodegraphOverlayContext7Specs(context);
  registerCodegraphOverlayMcpToolSpecs(context);
  registerCodegraphOverlayMcpContextQualitySpecs(context);
  registerCodegraphOverlayMcpResilienceSpecs(context);
  registerCodegraphOverlayMcpLifecycleSpecs(context);
});
