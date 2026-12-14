import { describe, expect, it } from 'vitest';
import { consumeWidgetBootstrapWorkerBypass } from './widget-bootstrap-worker-bypass';

interface Harness {
  location: { href: string };
  history: {
    state: unknown;
    calls: Array<{ state: unknown; url: string }>;
    replaceState(state: unknown, unused: string, url?: string | URL | null): void;
  };
}

function harness(href: string, state: unknown = { route: 'projects' }): Harness {
  const location = { href };
  const calls: Array<{ state: unknown; url: string }> = [];
  return {
    location,
    history: {
      state,
      calls,
      replaceState(nextState, _unused, nextUrl) {
        const url = String(nextUrl);
        calls.push({ state: nextState, url });
        location.href = url;
      },
    },
  };
}

const bootstrapHash = '#/projects?entry=twa&widgetBootstrap=1&widgetBootstrapTicket=v1.abcdefghijklmnop.abcdefghijklmnopqrstuv';

describe('consumeWidgetBootstrapWorkerBypass', () => {
  it('removes only the top-level bypass and preserves query, hash and history state', () => {
    const value = harness(`https://nanoflow.pages.dev/?ts=123&ngsw-bypass&campaign=keep${bootstrapHash}`);
    const originalState = value.history.state;

    expect(consumeWidgetBootstrapWorkerBypass(value.location, value.history)).toBe(true);
    expect(value.history.calls).toHaveLength(1);
    expect(value.history.calls[0]?.state).toBe(originalState);

    const next = new URL(value.history.calls[0]!.url);
    expect(next.searchParams.has('ngsw-bypass')).toBe(false);
    expect(next.searchParams.get('ts')).toBe('123');
    expect(next.searchParams.get('campaign')).toBe('keep');
    expect(next.hash).toBe(bootstrapHash);
  });

  it('supports the legacy bang hash without changing its ticket fragment', () => {
    const value = harness(`https://nanoflow.pages.dev/?ts=456&ngsw-bypass#!/projects?entry=twa&widgetBootstrap=1&ticket=keep`);

    expect(consumeWidgetBootstrapWorkerBypass(value.location, value.history)).toBe(true);
    expect(new URL(value.location.href).hash).toBe('#!/projects?entry=twa&widgetBootstrap=1&ticket=keep');
  });

  it('does not touch ordinary URLs or non-widget startup recovery', () => {
    const ordinary = harness('https://nanoflow.pages.dev/?ngsw-bypass#/projects');
    const recovery = harness('https://nanoflow.pages.dev/?ngsw-bypass&nanoflow-startup-recovery=bypass-worker-v1#/projects');

    const ordinaryHref = ordinary.location.href;
    const recoveryHref = recovery.location.href;

    expect(consumeWidgetBootstrapWorkerBypass(ordinary.location, ordinary.history)).toBe(false);
    expect(consumeWidgetBootstrapWorkerBypass(recovery.location, recovery.history)).toBe(false);
    expect(ordinary.location.href).toBe(ordinaryHref);
    expect(recovery.location.href).toBe(recoveryHref);
    expect(ordinary.history.calls).toHaveLength(0);
    expect(recovery.history.calls).toHaveLength(0);
  });

  it('does nothing when a widget URL has no bypass', () => {
    const value = harness(`https://nanoflow.pages.dev/?ts=789${bootstrapHash}`);

    expect(consumeWidgetBootstrapWorkerBypass(value.location, value.history)).toBe(false);
    expect(value.history.calls).toHaveLength(0);
  });

  it('is idempotent after the first url replacement', () => {
    const value = harness(`https://nanoflow.pages.dev/?ts=123&ngsw-bypass${bootstrapHash}`);

    expect(consumeWidgetBootstrapWorkerBypass(value.location, value.history)).toBe(true);
    expect(consumeWidgetBootstrapWorkerBypass(value.location, value.history)).toBe(false);
    expect(value.history.calls).toHaveLength(1);
  });

  it('does not block startup when replaceState throws', () => {
    const value = harness(`https://nanoflow.pages.dev/?ts=123&ngsw-bypass${bootstrapHash}`);
    value.history.replaceState = () => {
      throw new Error('history unavailable');
    };

    expect(() => consumeWidgetBootstrapWorkerBypass(value.location, value.history)).not.toThrow();
    expect(consumeWidgetBootstrapWorkerBypass(value.location, value.history)).toBe(false);
    expect(value.location.href).toContain('ngsw-bypass');
  });
});
