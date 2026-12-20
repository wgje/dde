import { describe, expect, it } from 'vitest';
import { DEMO_PREVIEW_SCENARIOS, demoPreviewHref, resolveDemoPreviewScenario } from './demo-preview-registry';

describe('direct development preview registry', () => {
  it('has unique stable links with no entity IDs', () => {
    const links = DEMO_PREVIEW_SCENARIOS.map(example => demoPreviewHref(example.widget, example.state));
    expect(new Set(links).size).toBe(links.length);
    expect(links.every(link => link.startsWith('/#/dev-preview/'))).toBe(true);
  });
  it('resolves each declared example and rejects unknown states', () => {
    for (const example of DEMO_PREVIEW_SCENARIOS) expect(resolveDemoPreviewScenario(example.widget, example.state)).toBe(example);
    expect(resolveDemoPreviewScenario('task', 'unknown')).toBeUndefined();
    expect(resolveDemoPreviewScenario('unknown', 'active')).toBeUndefined();
  });
  it('includes isolated before and result views for leader collapse', () => {
    expect(resolveDemoPreviewScenario('focus', 'leader-collapse-before')).toBeDefined();
    expect(resolveDemoPreviewScenario('focus', 'leader-collapse-result')).toBeDefined();
  });
  it('includes direct mobile Focus main, drawer and preview views', () => {
    expect(resolveDemoPreviewScenario('dock', 'mobile-focus')).toBeDefined();
    expect(resolveDemoPreviewScenario('dock', 'mobile-focus-open')).toBeDefined();
    expect(resolveDemoPreviewScenario('dock', 'mobile-focus-preview')).toBeDefined();
  });

  it('includes before and result views for dual-source RetryQueue evidence hold', () => {
    expect(resolveDemoPreviewScenario('settings', 'retry-hold-preview')).toBeDefined();
    expect(resolveDemoPreviewScenario('settings', 'retry-hold-done')).toBeDefined();
    expect(resolveDemoPreviewScenario('settings', 'retry-hold-saved-before')).toBeDefined();
    expect(resolveDemoPreviewScenario('settings', 'retry-hold-saved-result')).toBeDefined();
  });

  it('includes before and result views for the minimal widget bootstrap entry', () => {
    expect(resolveDemoPreviewScenario('widget-bootstrap', 'session-pending')).toBeDefined();
    expect(resolveDemoPreviewScenario('widget-bootstrap', 'callback-pending')).toBeDefined();
    expect(resolveDemoPreviewScenario('widget-bootstrap', 'callback-dismissed')).toBeDefined();
  });

  it('includes light before, retained result and dark conflict views', () => {
    expect(resolveDemoPreviewScenario('dashboard', 'conflicts-design')).toBeDefined();
    expect(resolveDemoPreviewScenario('dashboard', 'conflicts-design-result')).toBeDefined();
    expect(resolveDemoPreviewScenario('dashboard', 'conflicts-design-dark')).toBeDefined();
    expect(resolveDemoPreviewScenario('dashboard', 'conflicts-aligned')).toBeDefined();
    expect(resolveDemoPreviewScenario('dashboard', 'conflicts-aligned-result')).toBeDefined();
  });

  it('includes aligned queue-blocked before/result views in light and dark modes', () => {
    const light = resolveDemoPreviewScenario('dashboard', 'conflicts-queue-blocked');
    expect(light).toBeDefined();
    expect(resolveDemoPreviewScenario('dashboard', 'conflicts-queue-blocked-dark')).toBeDefined();
    expect(resolveDemoPreviewScenario('dashboard', 'conflicts-queue-blocked-result')).toBeDefined();
    expect(resolveDemoPreviewScenario('dashboard', 'conflicts-queue-blocked-result-dark')).toBeDefined();
    expect(light?.steps).not.toContain('显示具体待同步与重试项');
    expect(light?.steps).toContain('查看处理依据');
  });
  it('includes recovery decisions and desktop compact sidebar states', () => {
    for (const state of ['failures-focus', 'failures-focus-dark', 'failures-focus-result', 'failures-task-replay', 'failures-task-replay-dark', 'failures-task-replay-result']) {
      expect(resolveDemoPreviewScenario('dashboard', state)).toBeDefined();
    }
    for (const state of ['desktop-sync-review', 'desktop-sync-review-dark']) {
      expect(resolveDemoPreviewScenario('sidebar', state)).toBeDefined();
    }
  });

  it('includes before and result views for interactive changes', () => {
    expect(resolveDemoPreviewScenario('dashboard', 'decision-pending')).toBeDefined();
    expect(resolveDemoPreviewScenario('dashboard', 'decision-ready')).toBeDefined();
    expect(resolveDemoPreviewScenario('dock', 'create')).toBeDefined();
    expect(resolveDemoPreviewScenario('dock', 'created')).toBeDefined();
    expect(resolveDemoPreviewScenario('recovery', 'before')).toBeDefined();
    expect(resolveDemoPreviewScenario('recovery', 'restored')).toBeDefined();
  });
  it('includes before and result views for combined dock transitions and wait arrivals', () => {
    for (const state of ['transition-full', 'transition-result', 'wait-arrivals', 'wait-resumed', 'suspend-result']) {
      expect(resolveDemoPreviewScenario('desktop-dock', state)).toBeDefined();
    }
  });
  it('describes dense docking as independent side paging', () => {
    const dense = resolveDemoPreviewScenario('desktop-dock', 'radar-dense');
    expect(dense?.steps).toContain('小箭头');
    expect(dense?.steps).toContain('4 到 6');
    expect(dense?.steps).not.toContain('更多');
  });
});
