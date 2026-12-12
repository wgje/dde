import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createBrowserNetworkSuspendedError,
  ensureBrowserNetworkSuspensionTracking,
  getRemainingBrowserNetworkResumeDelayMs,
  isBrowserNetworkSuspendedError,
  isBrowserNetworkSuspendedWindow,
  resetBrowserNetworkSuspensionTrackingForTests,
} from './browser-network-suspension';

interface ListenerTarget {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
  listenerCount(type: string): number;
}

function createListenerTarget(): ListenerTarget {
  const listeners = new Map<string, Set<EventListener>>();

  return {
    addEventListener(type: string, listener: EventListener): void {
      const current = listeners.get(type) ?? new Set<EventListener>();
      current.add(listener);
      listeners.set(type, current);
    },
    removeEventListener(type: string, listener: EventListener): void {
      listeners.get(type)?.delete(listener);
    },
    listenerCount(type: string): number {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

describe('browser-network-suspension tracking', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetBrowserNetworkSuspensionTrackingForTests();
  });

  it('rolls back already registered listeners when initialization fails midway', () => {
    const registrationError = new Error('pageshow listener failed');
    const documentAddSpy = vi
      .spyOn(document, 'addEventListener')
      .mockImplementation(() => undefined);
    const documentRemoveSpy = vi
      .spyOn(document, 'removeEventListener')
      .mockImplementation(() => undefined);
    vi.spyOn(window, 'addEventListener').mockImplementation(((type: string) => {
      if (type === 'pageshow') {
        throw registrationError;
      }
    }) as typeof window.addEventListener);

    expect(() => ensureBrowserNetworkSuspensionTracking()).toThrow(registrationError);

    expect(documentAddSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(documentRemoveSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });

  it('continues cleanup and releases tracking state when listener removal fails', () => {
    vi.spyOn(document, 'addEventListener').mockImplementation(() => undefined);
    const windowAddSpy = vi.spyOn(window, 'addEventListener').mockImplementation(() => undefined);
    const documentRemoveSpy = vi
      .spyOn(document, 'removeEventListener')
      .mockImplementation(() => {
        throw new Error('visibility removal failed');
      });
    const windowRemoveSpy = vi
      .spyOn(window, 'removeEventListener')
      .mockImplementation(() => undefined);

    ensureBrowserNetworkSuspensionTracking();

    expect(() => resetBrowserNetworkSuspensionTrackingForTests()).not.toThrow();
    expect(documentRemoveSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(windowRemoveSpy).toHaveBeenCalledWith('pageshow', expect.any(Function));
    expect(windowRemoveSpy).toHaveBeenCalledWith('online', expect.any(Function));

    ensureBrowserNetworkSuspensionTracking();

    const onlineRegistrations = windowAddSpy.mock.calls.filter(([type]) => type === 'online');
    expect(onlineRegistrations).toHaveLength(2);
  });

  it('removes listeners from the original targets after globals are replaced', () => {
    const originalDocument = createListenerTarget();
    const originalWindow = createListenerTarget();
    vi.stubGlobal('document', originalDocument);
    vi.stubGlobal('window', originalWindow);

    ensureBrowserNetworkSuspensionTracking();

    const replacementDocument = createListenerTarget();
    const replacementWindow = createListenerTarget();
    vi.stubGlobal('document', replacementDocument);
    vi.stubGlobal('window', replacementWindow);

    resetBrowserNetworkSuspensionTrackingForTests();

    expect(originalDocument.listenerCount('visibilitychange')).toBe(0);
    expect(originalWindow.listenerCount('pageshow')).toBe(0);
    expect(originalWindow.listenerCount('online')).toBe(0);
    expect(replacementDocument.listenerCount('visibilitychange')).toBe(0);
    expect(replacementWindow.listenerCount('pageshow')).toBe(0);
    expect(replacementWindow.listenerCount('online')).toBe(0);
  });

  it('reinitializes replacement targets without duplicating or inheriting old listeners', () => {
    const originalDocument = createListenerTarget();
    const originalWindow = createListenerTarget();
    vi.stubGlobal('document', originalDocument);
    vi.stubGlobal('window', originalWindow);
    ensureBrowserNetworkSuspensionTracking();

    const replacementDocument = createListenerTarget();
    const replacementWindow = createListenerTarget();
    vi.stubGlobal('document', replacementDocument);
    vi.stubGlobal('window', replacementWindow);

    resetBrowserNetworkSuspensionTrackingForTests();
    ensureBrowserNetworkSuspensionTracking();

    expect(originalDocument.listenerCount('visibilitychange')).toBe(0);
    expect(originalWindow.listenerCount('pageshow')).toBe(0);
    expect(originalWindow.listenerCount('online')).toBe(0);
    expect(replacementDocument.listenerCount('visibilitychange')).toBe(1);
    expect(replacementWindow.listenerCount('pageshow')).toBe(1);
    expect(replacementWindow.listenerCount('online')).toBe(1);

    resetBrowserNetworkSuspensionTrackingForTests();
    ensureBrowserNetworkSuspensionTracking();

    expect(replacementDocument.listenerCount('visibilitychange')).toBe(1);
    expect(replacementWindow.listenerCount('pageshow')).toBe(1);
    expect(replacementWindow.listenerCount('online')).toBe(1);
  });

  it('does not extend the resume window when a locally created suspension error is classified repeatedly', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));

    const synthetic = createBrowserNetworkSuspendedError();
    expect(isBrowserNetworkSuspendedError(synthetic)).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(0);

    vi.advanceTimersByTime(10_000);

    expect(isBrowserNetworkSuspendedError(synthetic)).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(0);
    expect(isBrowserNetworkSuspendedWindow()).toBe(false);
  });

  it('arms one bounded recovery window for a genuine browser suspension error', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));

    const genuine = new TypeError('Failed to fetch: net::ERR_NETWORK_IO_SUSPENDED');
    expect(isBrowserNetworkSuspendedError(genuine)).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(5_000);
    expect(isBrowserNetworkSuspendedWindow()).toBe(true);

    vi.advanceTimersByTime(5_001);

    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(0);
    expect(isBrowserNetworkSuspendedWindow()).toBe(false);
  });

  it('does not slide the recovery window when the same genuine suspension error is classified again', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));

    const genuine = new TypeError('Failed to fetch: net::ERR_NETWORK_IO_SUSPENDED');
    expect(isBrowserNetworkSuspendedError(genuine)).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(5_000);

    vi.advanceTimersByTime(4_000);
    expect(isBrowserNetworkSuspendedError(genuine)).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(1_000);

    vi.advanceTimersByTime(2_000);
    expect(isBrowserNetworkSuspendedError(genuine)).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(0);
    expect(isBrowserNetworkSuspendedWindow()).toBe(false);
  });

  it('arms a fresh window for a distinct genuine suspension error', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));

    expect(isBrowserNetworkSuspendedError(new TypeError('net::ERR_NETWORK_IO_SUSPENDED'))).toBe(true);
    vi.advanceTimersByTime(5_001);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(0);

    expect(isBrowserNetworkSuspendedError(new TypeError('net::ERR_NETWORK_IO_SUSPENDED'))).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(5_000);
  });

  it('classifies message-only suspension values without treating them as new browser evidence', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));

    expect(isBrowserNetworkSuspendedError('Browser network IO suspended')).toBe(true);
    expect(isBrowserNetworkSuspendedError(new Error('Browser network IO suspended'))).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(0);
  });

  it('re-arms a genuine error after reset because classification state is cleared', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));

    const genuine = new TypeError('net::ERR_NETWORK_IO_SUSPENDED');
    expect(isBrowserNetworkSuspendedError(genuine)).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(5_000);

    resetBrowserNetworkSuspensionTrackingForTests();
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(0);

    expect(isBrowserNetworkSuspendedError(genuine)).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(5_000);
  });

  it('keeps hidden documents suspended even after the error grace expires', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

    expect(isBrowserNetworkSuspendedWindow()).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(0);
  });
});
