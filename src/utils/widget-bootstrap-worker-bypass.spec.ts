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

  it('requires the exact entry=twa bootstrap route before consuming bypass', () => {
    const missingEntry = harness('https://nanoflow.pages.dev/?ngsw-bypass#/projects?widgetBootstrap=1');
    const wrongEntry = harness('https://nanoflow.pages.dev/?ngsw-bypass#/projects?entry=widget&widgetBootstrap=1');
    const missingEntryHref = missingEntry.location.href;
    const wrongEntryHref = wrongEntry.location.href;

    expect(consumeWidgetBootstrapWorkerBypass(missingEntry.location, missingEntry.history)).toBe(false);
    expect(consumeWidgetBootstrapWorkerBypass(wrongEntry.location, wrongEntry.history)).toBe(false);
    expect(missingEntry.location.href).toBe(missingEntryHref);
    expect(wrongEntry.location.href).toBe(wrongEntryHref);
    expect(missingEntry.history.calls).toHaveLength(0);
    expect(wrongEntry.history.calls).toHaveLength(0);
  });

  it('uses fragment query before top-level query and falls back when fragment has no query', () => {
    const fragmentWins = harness('https://nanoflow.pages.dev/?entry=twa&widgetBootstrap=1&ngsw-bypass#/projects?entry=twa&widgetBootstrap=0');
    expect(consumeWidgetBootstrapWorkerBypass(fragmentWins.location, fragmentWins.history)).toBe(false);
    expect(fragmentWins.history.calls).toHaveLength(0);

    const topLevelFallback = harness('https://nanoflow.pages.dev/?entry=twa&widgetBootstrap=1&ngsw-bypass#/projects');
    expect(consumeWidgetBootstrapWorkerBypass(topLevelFallback.location, topLevelFallback.history)).toBe(true);
    expect(new URL(topLevelFallback.location.href).searchParams.has('ngsw-bypass')).toBe(false);
  });

  it('preserves legacy duplicate-flag first-value parity without treating bypass as trust', () => {
    const flagFirst = harness('https://nanoflow.pages.dev/?ngsw-bypass#/projects?entry=twa&widgetBootstrap=1&widgetBootstrap=0');
    expect(consumeWidgetBootstrapWorkerBypass(flagFirst.location, flagFirst.history)).toBe(true);
    expect(flagFirst.history.calls).toHaveLength(1);

    const zeroFirst = harness('https://nanoflow.pages.dev/?ngsw-bypass#/projects?entry=twa&widgetBootstrap=0&widgetBootstrap=1');
    const originalHref = zeroFirst.location.href;
    expect(consumeWidgetBootstrapWorkerBypass(zeroFirst.location, zeroFirst.history)).toBe(false);
    expect(zeroFirst.location.href).toBe(originalHref);
    expect(zeroFirst.history.calls).toHaveLength(0);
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
