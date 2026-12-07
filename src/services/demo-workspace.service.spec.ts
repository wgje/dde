import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let DemoWorkspaceService: typeof import('./demo-workspace.service').DemoWorkspaceService;
import { DEMO_FIXTURE_MANIFEST_KEY, markDemoFixtureSeeded } from '../utils/demo-fixture-manifest';

const flags = vi.hoisted(() => ({ enabled: true, available: true }));
vi.mock('../utils/demo-workspace-origin', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/demo-workspace-origin')>(),
  isDevelopmentDemoWorkspace: () => flags.enabled,
  isDevelopmentPreviewAvailable: () => flags.available,
}));

describe('DemoWorkspaceService', () => {
  beforeEach(async () => {
    TestBed.resetTestingModule();
    vi.resetModules();
    flags.enabled = true; flags.available = true;
    vi.doMock('../utils/demo-workspace-origin', async importOriginal => ({
      ...await importOriginal<typeof import('../utils/demo-workspace-origin')>(),
      isDevelopmentDemoWorkspace: () => flags.enabled,
      isDevelopmentPreviewAvailable: () => flags.available,
    }));
    ({ DemoWorkspaceService } = await import('./demo-workspace.service'));
  });
  afterEach(() => {
    vi.doUnmock('../utils/demo-workspace-origin');
    vi.resetModules();
    localStorage.removeItem(DEMO_FIXTURE_MANIFEST_KEY);
    localStorage.removeItem(DemoWorkspaceService.STORAGE_KEY);
    TestBed.resetTestingModule();
  });
  it('can resolve the demo mode without constructing Dock or BlackBox lifecycle services', () => {
    TestBed.configureTestingModule({ providers: [DemoWorkspaceService] });
    const service = TestBed.inject(DemoWorkspaceService);
    expect(service.mode).toBe('demo');
    service.markInitialized();
    expect(localStorage.getItem(DemoWorkspaceService.STORAGE_KEY)).toBe('1');
  });

  it('does not clear sample receipts when marking initialization on refresh', () => {
    const service = new DemoWorkspaceService();
    markDemoFixtureSeeded('dock.primary');
    const receipt = localStorage.getItem(DEMO_FIXTURE_MANIFEST_KEY);
    service.markInitialized();
    expect(localStorage.getItem(DEMO_FIXTURE_MANIFEST_KEY)).toBe(receipt);
  });

  it('preserves every storage record when resetting into a fresh origin', async () => {
    const service = new DemoWorkspaceService();
    const navigation = vi.spyOn(service as unknown as { navigate(url: URL): void }, 'navigate').mockImplementation(() => {});
    const clearLocal = vi.spyOn(window.localStorage, 'clear');
    const clearSession = vi.spyOn(window.sessionStorage, 'clear');
    const deleteDatabase = vi.spyOn(window.indexedDB, 'deleteDatabase');
    localStorage.setItem('unrelated-real-data', 'preserve');
    const before = localStorage.getItem(DEMO_FIXTURE_MANIFEST_KEY);
    await service.reset();
    expect(navigation).toHaveBeenCalledOnce();
    expect(navigation.mock.calls[0][0].hostname).toMatch(/^demo-.*\.localhost$/);
    expect(clearLocal).not.toHaveBeenCalled();
    expect(clearSession).not.toHaveBeenCalled();
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(localStorage.getItem('unrelated-real-data')).toBe('preserve');
    expect(localStorage.getItem(DEMO_FIXTURE_MANIFEST_KEY)).toBe(before);
    localStorage.removeItem('unrelated-real-data');
    vi.restoreAllMocks();
  });

  it('rejects reset outside the development demo without touching any storage', async () => {
    flags.enabled = false;
    const clear = vi.spyOn(window.localStorage, 'clear');
    await new DemoWorkspaceService().reset();
    expect(clear).not.toHaveBeenCalled();
    clear.mockRestore();
  });
});
