import type { Routes } from '@angular/router';
export function developmentPreviewRoutes(production: boolean): Routes {
  return production ? [] : [{ path: 'dev-preview/:widget/:state', loadComponent: () =>
    import('./demo-preview-page.component').then(module => module.DemoPreviewPageComponent) }];
}
