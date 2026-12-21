import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createBrowserNetworkSuspendedError,
  ensureBrowserNetworkSuspensionTracking,
  getRemainingBrowserNetworkResumeDelayMs,
  isBrowserNetworkSuspendedError,
  isBrowserNetworkSuspendedWindow,
  recordBrowserNetworkSuspension,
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

function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

describe('browser-network-suspension tracking', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    setVisibilityState('visible');
    resetBrowserNetworkSuspensionTrackingForTests();
  });

  it('classifies suspension errors without arming the resume window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const synthetic = createBrowserNetworkSuspendedError();
    const nativeLike = new Error('Browser network IO suspended');

    expect(isBrowserNetworkSuspendedError(synthetic)).toBe(true);
    expect(isBrowserNetworkSuspendedError(nativeLike)).toBe(true);
    expect(isBrowserNetworkSuspendedWindow()).toBe(false);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(0);
  });

  it('records the same native suspension error once and ignores synthetic errors', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const nativeLike = new Error('Browser network IO suspended');
    const synthetic = createBrowserNetworkSuspendedError();

    expect(recordBrowserNetworkSuspension(nativeLike)).toBe(true);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(5_000);
    vi.setSystemTime(4_000);
    expect(recordBrowserNetworkSuspension(nativeLike)).toBe(false);
    expect(recordBrowserNetworkSuspension(synthetic)).toBe(false);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(2_000);
  });

  it('does not extend lifecycle grace when the same error is classified repeatedly', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    ensureBrowserNetworkSuspensionTracking();
    window.dispatchEvent(new Event('online'));
    vi.setSystemTime(4_000);
    const synthetic = createBrowserNetworkSuspendedError();
    const nativeLike = new Error('Browser network IO suspended');

    for (let index = 0; index < 3; index += 1) {
      expect(isBrowserNetworkSuspendedError(synthetic)).toBe(true);
      expect(isBrowserNetworkSuspendedError(nativeLike)).toBe(true);
    }

    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(2_000);
    vi.setSystemTime(6_001);
    expect(isBrowserNetworkSuspendedWindow()).toBe(false);
  });

  it('keeps hidden, visible, online, and BFCache resume protection bounded', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    setVisibilityState('hidden');
    expect(isBrowserNetworkSuspendedWindow()).toBe(true);

    setVisibilityState('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(1_500);
    vi.setSystemTime(2_501);
    expect(isBrowserNetworkSuspendedWindow()).toBe(false);

    window.dispatchEvent(new Event('online'));
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(5_000);
    vi.setSystemTime(7_502);
    expect(isBrowserNetworkSuspendedWindow()).toBe(false);

    const pageShow = new Event('pageshow');
    Object.defineProperty(pageShow, 'persisted', { value: true });
    window.dispatchEvent(pageShow);
    expect(getRemainingBrowserNetworkResumeDelayMs()).toBe(5_000);
    vi.setSystemTime(12_503);
    expect(isBrowserNetworkSuspendedWindow()).toBe(false);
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
});
