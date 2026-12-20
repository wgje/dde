import { DemoWorkspaceService } from '../../../services/demo-workspace.service';
import { DockEngineService } from '../../../services/dock-engine.service';
import { BlackBoxService } from '../../../services/black-box.service';
import { LocalBackupService } from '../../../services/local-backup.service';
import { signal, type WritableSignal } from '@angular/core';
import { Subject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import type { DockFocusChromePhase } from '../../../utils/dock-focus-phase';
import {
  createProjectShellControllerGraphFromContext,
} from './project-shell-controller-graph.factory';
import type {
  ProjectShellGraphContext,
} from './project-shell-graph-context.factory';

function createContext(): ProjectShellGraphContext {
  const activeView = signal<'text' | 'flow'>('text');
  const uiState = {
    activeView,
    filterMode: signal('all'),
    getLastActiveView: () => null,
    isMobile: () => false,
    isResizing: signal(false),
    isTextColumnCollapsed: signal(false),
    persistActiveView: vi.fn(),
    textColumnRatio: signal(25),
  };

  return {
    destroyRef: { onDestroy: vi.fn() },
    dockEngine: {
      focusChromePhase: signal('idle'),
      focusMode: signal(false),
      focusScrimOn: signal(false),
    },
    focusLeader: {
      isReadOnlyFollower: signal(false),
    },
    flowCommand: {
      centerOnNode: vi.fn(),
      retryDiagram: vi.fn(),
    },
    flowIntentLazyLoadEnabled: true,
    flowStateAwareRestoreEnabled: true,
    handoffCoordinator: {
      reportStartupContentViewFailure: vi.fn(),
      requireStartupContentView: vi.fn(),
      result: () => ({ kind: 'full' }),
    },
    injector: { get: vi.fn() },
    logger: { debug: vi.fn() },
    projectState: {
      activeProjectId: () => 'project-1',
      getProject: () => null,
      getProjectsWithCurrentData: () => [],
      getTask: () => null,
      projects: () => [],
      tasks: () => [],
    },
    route: {
      snapshot: { params: {}, firstChild: { params: {} } },
    },
    router: {
      events: new Subject<unknown>(),
      navigate: vi.fn(),
      url: '/projects/project-1/text',
    },
    startupLaunchSnapshot: null,
    syncCoordinator: { isLoadingRemote: () => false },
    tabSync: { notifyProjectOpen: vi.fn() },
    taskOpsAdapter: { addFloatingTask: vi.fn() },
    toast: {
      info: vi.fn(),
      success: vi.fn(),
      warning: vi.fn(),
    },
    uiState,
    userSession: { switchActiveProject: vi.fn() },
  } as unknown as ProjectShellGraphContext;
}

describe('createProjectShellControllerGraphFromContext', () => {
  it('exposes template state while keeping controller wiring inside the graph', () => {
    const context = createContext();
    const graph = createProjectShellControllerGraphFromContext(context);

    expect(graph.template.uiState).toBe(context.uiState);
    expect(graph.template.projectState).toBe(context.projectState);
    expect(graph.template.dockTakeoverPhase()).toBe('idle');
    expect(graph.template.flowIntentActivated()).toBe(false);

    graph.controllers.viewActions.switchToFlow();

    expect(graph.template.flowIntentActivated()).toBe(true);
    expect(context.uiState.activeView()).toBe('flow');
  });

  it('delegates startup content readiness through the lifecycle controller', () => {
    const context = createContext();
    const graph = createProjectShellControllerGraphFromContext(context);

    graph.controllers.lifecycle.requireStartupContentViewIfActive();
    expect(context.handoffCoordinator.requireStartupContentView).toHaveBeenCalledOnce();

    graph.controllers.lifecycle.reportStartupContentViewFailure();
    expect(context.handoffCoordinator.reportStartupContentViewFailure).toHaveBeenCalledOnce();
  });

  it('keeps a read-only follower main content interactive while the local leader is taken over', () => {
    const context = createContext();
    const graph = createProjectShellControllerGraphFromContext(context);
    const phase = context.dockEngine.focusChromePhase as unknown as WritableSignal<DockFocusChromePhase>;
    const follower = context.focusLeader.isReadOnlyFollower as unknown as WritableSignal<boolean>;

    (context.dockEngine.focusMode as unknown as WritableSignal<boolean>).set(true);
    (context.dockEngine.focusScrimOn as unknown as WritableSignal<boolean>).set(true);
    phase.set('focused');

    expect(graph.template.dockTakeoverMainNonInteractive()).toBe(true);
    expect(graph.template.dockTakeoverMainOpacity()).toBe(0.5);

    follower.set(true);

    expect(graph.template.dockTakeoverPhase()).toBe('idle');
    expect(graph.template.dockTakeoverMainNonInteractive()).toBe(false);
    expect(graph.template.dockTakeoverMainHidden()).toBe(false);
    expect(graph.template.dockTakeoverMainOpacity()).toBe(1);
    expect(graph.template.dockTakeoverMainFilter()).toBe('none');
    expect(graph.template.dockTakeoverMainTransform()).toBe('translateY(0) scale(1)');
  });

  it('provides the lifecycle and template-facing controllers as one graph', () => {
    const graph = createProjectShellControllerGraphFromContext(createContext());

    expect(graph.controllers.cacheReload).toBeDefined();
    expect(graph.controllers.contentResize).toBeDefined();
    expect(graph.controllers.lifecycle).toBeDefined();
    expect(graph.controllers.newProjectModal).toBeDefined();
    expect(graph.controllers.textViewSwipe).toBeDefined();
    expect(graph.controllers.uiActions).toBeDefined();
    expect(graph.controllers.viewActions).toBeDefined();
  });

  function createDevelopmentGraph(enabled = true) {
    const context = createContext();
    const demo = { isEnabled: vi.fn(() => enabled), markInitialized: vi.fn() };
    const dock = { ensureDefaultDemoEntries: vi.fn(async (): Promise<void> => undefined) };
    const inbox = { ensureDevelopmentDemoEntries: vi.fn(async (): Promise<void> => undefined) };
    const warn = vi.fn();
    Object.assign(context.logger, { warn });
    vi.mocked(context.injector.get).mockImplementation(((token: unknown) => {
      if (token === LocalBackupService) return { setProjectsProvider: vi.fn() };
      if (token === DemoWorkspaceService) return demo;
      if (token === DockEngineService) return dock;
      if (token === BlackBoxService) return inbox;
      throw new Error('unexpected development dependency');
    }) as typeof context.injector.get);
    const graph = createProjectShellControllerGraphFromContext(context);
    vi.spyOn(graph.controllers.routeController, 'handleRouteChange').mockImplementation(() => undefined);
    // This suite exercises lifecycle/DI, not browser resize cleanup. Other no-isolate
    // tests may supply partial document stubs; keep that separate DOM seam inert.
    vi.spyOn(graph.controllers.contentResize, 'cleanup').mockImplementation(() => undefined);
    return { context, demo, dock, inbox, warn, graph };
  }

  it('seeds Dock then inbox and marks initialization only after both complete', async () => {
    const { demo, dock, inbox, graph } = createDevelopmentGraph();
    graph.controllers.lifecycle.initialize();
    expect(dock.ensureDefaultDemoEntries).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(demo.markInitialized).toHaveBeenCalledOnce());
    expect(dock.ensureDefaultDemoEntries).toHaveBeenCalledOnce();
    expect(inbox.ensureDevelopmentDemoEntries).toHaveBeenCalledOnce();
    expect(dock.ensureDefaultDemoEntries.mock.invocationCallOrder[0]).toBeLessThan(inbox.ensureDevelopmentDemoEntries.mock.invocationCallOrder[0]);
    expect(graph.template.flowIntentActivated()).toBe(true);
    graph.controllers.lifecycle.destroy();
  });

  it('does not seed or activate Flow in a real workspace', async () => {
    const { demo, dock, inbox, graph } = createDevelopmentGraph(false);
    graph.controllers.lifecycle.initialize();
    await vi.waitFor(() => expect(demo.isEnabled).toHaveBeenCalled());
    expect(dock.ensureDefaultDemoEntries).not.toHaveBeenCalled();
    expect(inbox.ensureDevelopmentDemoEntries).not.toHaveBeenCalled();
    expect(demo.markInitialized).not.toHaveBeenCalled();
    expect(graph.template.flowIntentActivated()).toBe(false);
    graph.controllers.lifecycle.destroy();
  });

  it('does not continue to inbox or completion after Shell destruction during Dock seeding', async () => {
    const { demo, dock, inbox, graph } = createDevelopmentGraph();
    let finishDock: () => void = () => undefined;
    dock.ensureDefaultDemoEntries.mockImplementation(() => new Promise<void>(resolve => { finishDock = resolve; }));
    graph.controllers.lifecycle.initialize();
    await vi.waitFor(() => expect(dock.ensureDefaultDemoEntries).toHaveBeenCalledOnce());
    graph.controllers.lifecycle.destroy();
    finishDock();
    await Promise.resolve();
    await Promise.resolve();
    expect(inbox.ensureDevelopmentDemoEntries).not.toHaveBeenCalled();
    expect(demo.markInitialized).not.toHaveBeenCalled();
  });

  it('retains a retryable initialization after Dock persistence rejects', async () => {
    const { demo, dock, inbox, warn, graph } = createDevelopmentGraph();
    const error = new Error('durable save failed');
    dock.ensureDefaultDemoEntries.mockRejectedValue(error);
    graph.controllers.lifecycle.initialize();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('Development workspace initialization failed', { error }));
    expect(inbox.ensureDevelopmentDemoEntries).not.toHaveBeenCalled();
    expect(demo.markInitialized).not.toHaveBeenCalled();
    graph.controllers.lifecycle.destroy();
  });
});
