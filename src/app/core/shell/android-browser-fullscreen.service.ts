import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { ToastService } from '../../../services/toast.service';
import { readRuntimePlatformSnapshot } from '../../../utils/runtime-platform';

export const FULLSCREEN_DENIED_NOTICE = {
  title: '浏览器未允许全屏',
  message: '请从应用列表打开 NanoFlow。尚未安装时，可在浏览器菜单中选“安装”。',
} as const;

/** A temporary, user-initiated option for Android shortcuts that opened a browser tab. */
@Injectable({ providedIn: 'root' })
export class AndroidBrowserFullscreenService {
  private readonly doc = inject(DOCUMENT);
  private readonly toast = inject(ToastService);
  readonly mode = signal<'windowed' | 'fullscreen' | null>(null);
  readonly busy = signal(false);

  constructor() {
    const doc = this.doc;
    const view = doc.defaultView;
    if (!view || view.top !== view || !doc.fullscreenEnabled ||
        typeof doc.documentElement.requestFullscreen !== 'function' || typeof doc.exitFullscreen !== 'function') return;

    const platform = readRuntimePlatformSnapshot();
    // Keep app-hosted launches separate: entering DOM fullscreen also changes display-mode.
    if (!platform.isAndroid || platform.androidHostPackage || platform.surface !== 'browser-tab' ||
        !platform.displayModes.includes('browser')) return;

    const browser = view.matchMedia('(display-mode: browser)');
    const refresh = () => {
      const active = doc.fullscreenElement;
      this.mode.set(active === doc.documentElement ? 'fullscreen' : !active && browser.matches ? 'windowed' : null);
    };
    refresh();
    doc.addEventListener('fullscreenchange', refresh);
    browser.addEventListener('change', refresh);
    inject(DestroyRef).onDestroy(() => {
      doc.removeEventListener('fullscreenchange', refresh);
      browser.removeEventListener('change', refresh);
    });
  }

  async toggle(): Promise<void> {
    const mode = this.mode();
    if (!mode || this.busy()) return;
    this.busy.set(true);
    try {
      // Request synchronously in the click handler. Only browser events confirm the resulting mode.
      if (mode === 'windowed' && !this.doc.fullscreenElement) {
        await this.doc.documentElement.requestFullscreen({ navigationUI: 'hide' });
      } else if (mode === 'fullscreen' && this.doc.fullscreenElement === this.doc.documentElement) {
        await this.doc.exitFullscreen();
      }
    } catch {
      if (mode === 'windowed') {
        this.toast.warning(FULLSCREEN_DENIED_NOTICE.title, FULLSCREEN_DENIED_NOTICE.message, 6000);
      } else {
        this.toast.warning('请用系统返回键退出全屏');
      }
    } finally {
      this.busy.set(false);
    }
  }
}
