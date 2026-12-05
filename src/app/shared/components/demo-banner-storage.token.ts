import { InjectionToken } from '@angular/core';
export type DemoBannerStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export const DEMO_BANNER_STORAGE = new InjectionToken<DemoBannerStorage | undefined>('Demo banner storage', {
  providedIn: 'root', factory: () => {
    try { return typeof localStorage === 'undefined' ? undefined : localStorage; }
    catch { /* A blocked storage getter must not prevent mounting the editor. */ }
    return undefined;
  },
});
