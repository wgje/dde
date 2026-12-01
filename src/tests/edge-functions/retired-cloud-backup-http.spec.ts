import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

type Handler = (request: Request) => Promise<Response>;
const endpoints = ['backup-full', 'backup-incremental', 'backup-cleanup', 'backup-restore'] as const;

function loadHandler(endpoint: typeof endpoints[number]) {
  const source = fs.readFileSync(path.join(process.cwd(), 'supabase/functions', endpoint, 'index.ts'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let handler: Handler | undefined;
  const env = vi.fn(() => { throw new Error('retired endpoints must not access service credentials'); });
  const dependency = vi.fn(() => { throw new Error('retired endpoints must not initialize cloud dependencies'); });
  const deno = { env: { get: env }, serve: (callback: Handler) => { handler = callback; } };
  new Function('Deno', 'require', 'exports', compiled)(deno, dependency, {});
  if (!handler) throw new Error('retired endpoint did not register a handler');
  return { handler, env, dependency };
}

describe('retired Supabase cloud backup HTTP endpoints', () => {
  it.each(endpoints)('%s rejects forged-owner restore/export requests without reading data or credentials', async endpoint => {
    const { handler, env, dependency } = loadHandler(endpoint);
    for (const action of ['list', 'preview', 'restore', 'export']) {
      const request = new Request(`https://synthetic.invalid/${endpoint}`, {
        method: 'POST', headers: { Authorization: 'Bearer synthetic-untrusted-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, userId: 'synthetic-foreign-owner', backupId: 'synthetic-backup' }),
      });
      const readText = vi.spyOn(request, 'text');
      const readJson = vi.spyOn(request, 'json');
      const response = await handler(request);
      expect(response.status).toBe(410);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toMatchObject({
        ok: false, success: false, code: 'CLOUD_BACKUP_RETIRED', endpoint,
        backupCreated: false, restoreApplied: false, exported: false,
        availableAlternatives: ['local-backup', 'manual-export-import'],
      });
      expect(readText).not.toHaveBeenCalled();
      expect(readJson).not.toHaveBeenCalled();
    }
    expect(env).not.toHaveBeenCalled();
    expect(dependency).not.toHaveBeenCalled();
  });

  it.each(endpoints)('%s returns retirement for requests without auth and for malformed bodies', async endpoint => {
    const { handler } = loadHandler(endpoint);
    for (const request of [
      new Request(`https://synthetic.invalid/${endpoint}`),
      new Request(`https://synthetic.invalid/${endpoint}`, { method: 'POST', body: '{invalid-json' }),
    ]) {
      const response = await handler(request);
      expect(response.status).toBe(410);
      expect(await response.json()).toMatchObject({ success: false, code: 'CLOUD_BACKUP_RETIRED' });
    }
  });

  it.each(endpoints)('%s permits only a no-content CORS preflight without claiming a backup succeeded', async endpoint => {
    const { handler } = loadHandler(endpoint);
    const response = await handler(new Request(`https://synthetic.invalid/${endpoint}`, { method: 'OPTIONS' }));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
  });
});
