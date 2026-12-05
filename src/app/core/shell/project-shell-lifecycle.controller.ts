import type { DestroyRef, Injector } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd } from '@angular/router';
import type { Observable } from 'rxjs';
import { filter, startWith } from 'rxjs/operators';

import { LocalBackupService } from '../../../services/local-backup.service';

type ProjectsProvider = Parameters<LocalBackupService['setProjectsProvider']>[0];

export interface ProjectShellLifecycleControllerOptions {
  contentResize: {
    cleanup(): void;
  };
  destroyRef: DestroyRef;
  getProjects: ProjectsProvider;
  injector: Injector;
  routeController: {
    destroy(): void;
    handleRouteChange(): void;
  };
  routerEvents: Observable<unknown>;
  initializeDevelopmentWorkspace?: (isCurrent: () => boolean) => Promise<void>;
  onDevelopmentWorkspaceError?: (error: unknown) => void;
  textViewSwipe: {
    destroy(): void;
  };
}

export class ProjectShellLifecycleController {
  private initialized = false;
  private destroyed = false;
  constructor(private readonly options: ProjectShellLifecycleControllerOptions) {}

  initialize(): void {
    if (this.initialized || this.destroyed) return;
    this.initialized = true;
    this.options.injector
      .get(LocalBackupService)
      .setProjectsProvider(this.options.getProjects);
    this.options.routerEvents.pipe(
      filter(event => event instanceof NavigationEnd),
      startWith(null),
      takeUntilDestroyed(this.options.destroyRef),
    ).subscribe(() => {
      this.options.routeController.handleRouteChange();
    });
    // Keep development-only seeding off the synchronous editor/route path.
    if (this.options.initializeDevelopmentWorkspace) {
      void Promise.resolve().then(() => {
        if (!this.destroyed) {
          return this.options.initializeDevelopmentWorkspace?.(() => !this.destroyed);
        }
        return undefined;
      }).catch(error => {
        if (!this.destroyed) this.options.onDevelopmentWorkspaceError?.(error);
      });
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.options.textViewSwipe.destroy();
    this.options.routeController.destroy();
    this.options.contentResize.cleanup();
  }
}
