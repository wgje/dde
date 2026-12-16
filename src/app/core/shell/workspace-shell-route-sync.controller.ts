import {
  readWorkspaceShellRouteProjectId,
  type WorkspaceShellRouteNodeLike,
} from './workspace-shell-route-project-id';
import {
  WorkspaceShellRouteEventSubscriptionController,
  type WorkspaceShellRouteEventSubscription,
} from './workspace-shell-route-event-subscription.controller';

export type { WorkspaceShellRouteNodeLike };

export interface WorkspaceShellRouteNavigateOptions {
  replaceUrl?: boolean;
  queryParamsHandling?: 'preserve';
}

export interface WorkspaceShellRouteSyncControllerOptions {
  route: () => WorkspaceShellRouteNodeLike;
  projects: () => readonly { id: string }[];
  activeProjectId: () => string | null;
  canAuthoritativelyRejectProjectRoute: () => boolean;
  isProjectAuthoritativelyAccessible: (projectId: string) => boolean;
  switchActiveProject: (projectId: string) => void;
  resolveStartupProjectFallbackId: (projects: readonly { id: string }[]) => string | null;
  navigateRootStartupToTextProject: (projectId: string) => void;
  navigate: (commands: string[], options?: WorkspaceShellRouteNavigateOptions) => Promise<unknown> | unknown;
  isNavigationInProgress?: () => boolean;
  warn: (message: string, error: unknown) => void;
  subscribeToRouteEvents?: (
    listener: (event: unknown) => void,
  ) => WorkspaceShellRouteEventSubscription;
  isNavigationEnd?: (event: unknown) => boolean;
}

export class WorkspaceShellRouteSyncController {
  private readonly routeEvents: WorkspaceShellRouteEventSubscriptionController;
  private lastObservedRouteProjectId: string | null | undefined;
  private lastObservedActiveProjectId: string | null | undefined;
  private pendingProgrammaticProjectId: string | null = null;

  constructor(private readonly options: WorkspaceShellRouteSyncControllerOptions) {
    this.routeEvents = new WorkspaceShellRouteEventSubscriptionController({
      subscribeToRouteEvents: options.subscribeToRouteEvents,
      isNavigationEnd: options.isNavigationEnd,
      onNavigationEnd: () => this.syncStateFromRoute(),
      warn: options.warn,
    });
  }

  setupRouteSync(): void {
    this.routeEvents.setup();

    try {
      this.syncStateFromRoute();
    } catch (error) {
      this.warn('Workspace route sync initial sync failed', error);
    }
  }

  cleanup(): void {
    this.routeEvents.cleanup();
  }

  syncStateFromRoute(): void {
    const projectId = readWorkspaceShellRouteProjectId(this.options.route());
    const activeProjectId = this.options.activeProjectId();
    const projects = this.options.projects();
    const canAuthoritativelyRejectProjectRoute = this.options.canAuthoritativelyRejectProjectRoute();
    const routeProjectChanged = this.lastObservedRouteProjectId !== undefined
      && projectId !== this.lastObservedRouteProjectId;
    // A null -> project transition is startup/snapshot hydration, not a user
    // selection; the route/deep link keeps priority until an active project
    // already exists and is explicitly changed.
    const activeProjectChanged = this.lastObservedActiveProjectId !== undefined
      && this.lastObservedActiveProjectId !== null
      && activeProjectId !== this.lastObservedActiveProjectId;
    const pendingProgrammaticSelection = this.pendingProgrammaticProjectId !== null
      && this.pendingProgrammaticProjectId === activeProjectId
      && activeProjectId !== projectId;
    if (routeProjectChanged) this.pendingProgrammaticProjectId = null;
    this.lastObservedRouteProjectId = projectId;
    this.lastObservedActiveProjectId = activeProjectId;

    if (!projectId) {
      this.syncProjectlessRoute(activeProjectId, projects);
      return;
    }

    const projectExists = projects.some(project => project.id === projectId);
    const isAuthoritativelyAccessible = !canAuthoritativelyRejectProjectRoute
      || this.options.isProjectAuthoritativelyAccessible(projectId);
    if (this.shouldPreferProgrammaticActiveProject({
      routeProjectId: projectId,
      activeProjectId,
      projects,
      routeProjectChanged,
      activeProjectChanged: activeProjectChanged || pendingProgrammaticSelection,
      canAuthoritativelyRejectProjectRoute,
    }) && activeProjectId) {
      this.pendingProgrammaticProjectId = activeProjectId;
      if (!pendingProgrammaticSelection && !this.options.isNavigationInProgress?.()) {
        this.updateUrlForProject(activeProjectId);
      }
      return;
    }
    if (activeProjectId === projectId) this.pendingProgrammaticProjectId = null;
    if (projectExists && isAuthoritativelyAccessible) {
      this.options.switchActiveProject(projectId);
      return;
    }

    if (!canAuthoritativelyRejectProjectRoute || isAuthoritativelyAccessible) {
      return;
    }

    this.navigate(['/projects']);
  }

  private syncProjectlessRoute(
    activeProjectId: string | null,
    projects: readonly { id: string }[],
  ): void {
    if (activeProjectId) {
      this.options.navigateRootStartupToTextProject(activeProjectId);
      return;
    }
    if (projects.length === 0) return;
    const fallbackProjectId = this.options.resolveStartupProjectFallbackId(projects);
    if (fallbackProjectId) {
      this.options.switchActiveProject(fallbackProjectId);
      this.options.navigateRootStartupToTextProject(fallbackProjectId);
    }
  }

  private shouldPreferProgrammaticActiveProject(input: {
    routeProjectId: string;
    activeProjectId: string | null;
    projects: readonly { id: string }[];
    routeProjectChanged: boolean;
    activeProjectChanged: boolean;
    canAuthoritativelyRejectProjectRoute: boolean;
  }): boolean {
    return input.activeProjectChanged
      && !input.routeProjectChanged
      && !!input.activeProjectId
      && input.activeProjectId !== input.routeProjectId
      && input.projects.some(project => project.id === input.activeProjectId)
      && (!input.canAuthoritativelyRejectProjectRoute
        || this.options.isProjectAuthoritativelyAccessible(input.activeProjectId));
  }

  updateUrlForProject(projectId: string): void {
    this.navigate(['/projects', projectId], {
      replaceUrl: true,
      queryParamsHandling: 'preserve',
    });
  }

  private navigate(commands: string[], options?: WorkspaceShellRouteNavigateOptions): void {
    try {
      const navigation = options === undefined
        ? this.options.navigate(commands)
        : this.options.navigate(commands, options);
      void Promise.resolve(navigation)
        .then((result: unknown) => {
          if (result === false || result === null) {
            this.warn('Workspace route sync navigation was not confirmed', {
              commands,
              options,
              result,
            });
          }
        })
        .catch((error: unknown) => {
          this.warn('Workspace route sync navigation failed', error);
        });
    } catch (error) {
      this.warn('Workspace route sync navigation failed', error);
    }
  }

  private warn(message: string, error: unknown): void {
    try {
      this.options.warn(message, error);
    } catch {
      // Warning failures must not interrupt route sync state transitions.
    }
  }
}
