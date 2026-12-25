import { describe, expect, it } from 'vitest';
import {
  buildStartupModuleFailureRecoveryUrl,
  buildStartupWorkerBypassUrl,
  resolveStartupRecoveryDecision,
  deferStartupModuleFailure,
  takeDeferredStartupModuleFailure,
} from './startup-recovery';

describe('startup worker recovery', () => {
  it('adds Angular worker bypass and preserves origin, path, existing query and hash route', () => {
    const current = 'https://nanoflow.pages.dev/app?campaign=restore#/projects/alpha/text?taskId=task-a';
    const result = new URL(buildStartupWorkerBypassUrl(current)!);

    expect(result.origin).toBe('https://nanoflow.pages.dev');
    expect(result.pathname).toBe('/app');
    expect(result.searchParams.get('campaign')).toBe('restore');
    expect(result.searchParams.has('ngsw-bypass')).toBe(true);
    expect(result.searchParams.get('nanoflow-startup-recovery')).toBe('bypass-worker-v1');
    expect(result.hash).toBe('#/projects/alpha/text?taskId=task-a');
  });

  it('does not loop when the bypassed startup also times out', () => {
    const recoveryUrl = 'https://nanoflow.pages.dev/?ngsw-bypass&nanoflow-startup-recovery=bypass-worker-v1#/projects';

    expect(resolveStartupRecoveryDecision(recoveryUrl)).toBe('report-only');
    expect(buildStartupWorkerBypassUrl(recoveryUrl)).toBeNull();
  });

  it('fails closed for malformed URLs', () => {
    expect(resolveStartupRecoveryDecision('not a URL')).toBe('report-only');
    expect(buildStartupWorkerBypassUrl('not a URL')).toBeNull();
  });
});

describe('startup module failure recovery', () => {
  const href = 'https://nanoflow.pages.dev/?theme=dark#/projects/alpha/flow';
  const failure = new TypeError('Failed to fetch dynamically imported module: https://nanoflow.pages.dev/chunk-A.js');

  it('recovers a rejected startup import once without losing the project route', () => {
    const recovered = buildStartupModuleFailureRecoveryUrl(href, failure, true)!;
    expect(new URL(recovered).hash).toBe(new URL(href).hash);
    expect(new URL(recovered).searchParams.get('theme')).toBe('dark');
    expect(buildStartupModuleFailureRecoveryUrl(recovered, failure, true)).toBeNull();
  });

  it('retains a single safe terminal failure for the next successful boot', () => {
    const values = new Map<string, string>();
    const storage = {
      setItem(key: string, value: string) { values.set(key, value); },
      getItem(key: string) { return values.get(key) ?? null; },
      removeItem(key: string) { values.delete(key); },
    };
    deferStartupModuleFailure(storage, '21.2.0:/main-ABC.js');
    deferStartupModuleFailure(storage, '21.2.0:/main-DEF.js');
    deferStartupModuleFailure(storage, '21.2.0:/main-DEF.js?token=private');
    expect([...values.values()]).toEqual(['21.2.0:/main-DEF.js']);
    expect(takeDeferredStartupModuleFailure(storage)).toBe('21.2.0:/main-DEF.js');
    expect(takeDeferredStartupModuleFailure(storage)).toBeNull();
  });

  it('keeps offline clients and module evaluation errors on their current document', () => {
    expect(buildStartupModuleFailureRecoveryUrl(href, failure, false)).toBeNull();
    expect(buildStartupModuleFailureRecoveryUrl(href, new TypeError('Cannot read properties of undefined'), true)).toBeNull();
  });
});
