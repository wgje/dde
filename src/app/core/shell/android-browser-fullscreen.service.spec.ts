import { DOCUMENT } from '@angular/common';
import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastService } from '../../../services/toast.service';
import { AndroidBrowserFullscreenService } from './android-browser-fullscreen.service';

function setup(options: { mode?: string; android?: boolean; enabled?: boolean; referrer?: string; embedded?: boolean } = {}) {
  let displayMode = options.mode ?? 'browser';
  const media = Object.assign(new EventTarget(), { matches: displayMode === 'browser' });
  vi.spyOn(window, 'matchMedia').mockImplementation(query => query === '(display-mode: browser)'
    ? media as MediaQueryList
    : { matches: query === '(display-mode: ' + displayMode + ')' } as MediaQueryList);
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(options.android === false ? 'Desktop' : 'Linux Android 15');
  vi.spyOn(document, 'referrer', 'get').mockReturnValue(options.referrer ?? '');
  const requestFullscreen = vi.fn(async () => {});
  const exitFullscreen = vi.fn(async () => {});
  const root = { requestFullscreen };
  const doc = Object.assign(new EventTarget(), {
    defaultView: options.embedded ? { top: window } : window,
    documentElement: root, fullscreenElement: null as object | null,
    fullscreenEnabled: options.enabled ?? true, exitFullscreen,
  });
  const toast = { warning: vi.fn() };
  const injector = createEnvironmentInjector([
    { provide: DOCUMENT, useValue: doc }, { provide: ToastService, useValue: toast },
    { provide: AndroidBrowserFullscreenService, useClass: AndroidBrowserFullscreenService },
  ], TestBed.inject(EnvironmentInjector));
  const service = injector.get(AndroidBrowserFullscreenService);
  function change(element: object | null, mode = element ? 'fullscreen' : 'browser') {
    doc.fullscreenElement = element;
    displayMode = mode;
    media.matches = mode === 'browser';
    media.dispatchEvent(new Event('change'));
    doc.dispatchEvent(new Event('fullscreenchange'));
  }
  return { service, injector, root, change, requestFullscreen, exitFullscreen, toast };
}

describe('AndroidBrowserFullscreenService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('only requests fullscreen within the tap, then follows the real document and system Back', async () => {
    const { service, root, change, requestFullscreen, exitFullscreen, injector } = setup();
    expect(service.mode()).toBe('windowed');
    expect(requestFullscreen).not.toHaveBeenCalled();
    const first = service.toggle();
    expect(requestFullscreen).toHaveBeenCalledWith({ navigationUI: 'hide' });
    expect(service.busy()).toBe(true);
    await service.toggle();
    await first;
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(service.mode()).toBe('windowed');
    change(root);
    expect(service.mode()).toBe('fullscreen');
    await service.toggle();
    expect(exitFullscreen).toHaveBeenCalledOnce();
    change(null);
    expect(service.mode()).toBe('windowed');
    change(root);
    change(null);
    expect(service.mode()).toBe('windowed');
    expect(exitFullscreen).toHaveBeenCalledOnce();
    change(null, 'standalone');
    expect(service.mode()).toBeNull();
    injector.destroy();
    change(null);
    expect(service.mode()).toBeNull();
  });

  it.each([
    { mode: 'standalone' }, { mode: 'minimal-ui' }, { mode: 'fullscreen' },
    { mode: 'standalone', referrer: 'android-app://app.nanoflow.twa/' },
    { referrer: 'android-app://app.nanoflow.twa/' }, { android: false },
    { enabled: false }, { embedded: true },
  ])('does not offer a browser override in %o', async options => {
    const { service, requestFullscreen, exitFullscreen, injector } = setup(options);
    expect(service.mode()).toBeNull();
    await service.toggle();
    expect(requestFullscreen).not.toHaveBeenCalled();
    expect(exitFullscreen).not.toHaveBeenCalled();
    injector.destroy();
  });

  it('respects another element in fullscreen and recovers from denied requests', async () => {
    const { service, change, requestFullscreen, exitFullscreen, toast, injector } = setup();
    change({});
    expect(service.mode()).toBeNull();
    await service.toggle();
    expect(exitFullscreen).not.toHaveBeenCalled();
    change(null);
    requestFullscreen.mockRejectedValueOnce(new Error('denied'));
    await service.toggle();
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(toast.warning).toHaveBeenCalledWith('浏览器未允许全屏', expect.stringContaining('应用列表'), expect.any(Number));
    expect(service.mode()).toBe('windowed');
    expect(service.busy()).toBe(false);
    await service.toggle();
    expect(requestFullscreen).toHaveBeenCalledTimes(2);
    injector.destroy();
  });
});
