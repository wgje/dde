import { describe, expect, it } from 'vitest';
import { buildFreshDemoWorkspaceUrl, isDemoWorkspaceHost } from './demo-workspace-origin';
describe('dedicated development Demo origins', () => {
  const first = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const second = '11111111-2222-4333-8444-555555555555';
  it('resets into an empty isolated origin without exposing project routes or deleting old data', () => {
    const old = 'http://127.0.0.1:4304/?workspace=real#/projects/private-project';
    const next = buildFreshDemoWorkspaceUrl(old, first);
    expect(next.origin).toBe('http://demo-' + first + '.localhost:4304');
    expect(next.hash).toBe('#/projects');
    expect(next.search).toBe('');
    expect(new URL(old).hash).toBe('#/projects/private-project');
    expect(isDemoWorkspaceHost(next.hostname)).toBe(true);
  });
  it('separates consecutive resets and keeps legacy Demo and real origins distinct', () => {
    const next = buildFreshDemoWorkspaceUrl('http://localhost:4304', first);
    expect(buildFreshDemoWorkspaceUrl(next.href, second).origin).not.toBe(next.origin);
    expect(isDemoWorkspaceHost('127.0.0.1')).toBe(true);
    expect(isDemoWorkspaceHost('localhost')).toBe(false);
    expect(isDemoWorkspaceHost('demo-'+first+'.localhost.attacker.test')).toBe(false);
    expect(isDemoWorkspaceHost('arbitrary.localhost')).toBe(false);
  });
  it.each(['bad-label', first+'.attacker.test', '', '__proto__'])('rejects unsafe identity %s', id => {
    expect(() => buildFreshDemoWorkspaceUrl('http://localhost:4304', id)).toThrow();
  });
});
