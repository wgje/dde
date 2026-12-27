import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Router } from '@angular/router';
import { AuthService } from '../services/auth.service';
import { ActionQueueService } from '../services/action-queue.service';
import { BeforeUnloadManagerService } from '../services/before-unload-manager.service';
import { SimpleSyncService } from '../app/core/services/simple-sync.service';
import { SupabaseClientService } from '../services/supabase-client.service';
import { SyncCoordinatorService } from '../services/sync-coordinator.service';
import { UserSessionService } from '../services/user-session.service';
import { ConnectionStore, ProjectStore, TaskStore } from '../app/core/state/stores';
import { WidgetBindingService } from '../services/widget-binding.service';
import { WorkspaceStartupHintOverlaysComponent } from '../app/core/shell/workspace-startup-hint-overlays.component';
import type { AndroidWidgetBootstrapRequest } from '../utils/startup-entry-intent';
import { createWidgetBootstrapRuntime } from './widget-bootstrap-runtime';

type TestSession = { user?: { id?: string }; access_token?: string };
type AuthChangeCallback = (event: unknown, next: TestSession | null) => void;

function createAuthChangeChannel() {
  const callbacks: AuthChangeCallback[] = [];
  return {
    register(callback: AuthChangeCallback): void {
      callbacks.push(callback);
    },
    emit(event: unknown, next: TestSession | null): void {
      const callback = callbacks[0];
      if (!callback) throw new Error('auth callback not registered');
      callback(event, next);
    },
  };
}

beforeAll(() => {
  // Vitest JIT does not emit the signal-input metadata that AOT emits for the
  // reused real startup-hint overlay component.
  const definition = (WorkspaceStartupHintOverlaysComponent as unknown as {
    ɵcmp?: { inputs?: Record<string, unknown> };
  }).ɵcmp;
  if (definition?.inputs) {
    definition.inputs = { ...definition.inputs, template: ['template', 1, null] };
  }
});

describe('widget bootstrap runtime dependency isolation', () => {
  it('does not construct AuthService, Guard, user session, or business stores', async () => {
    const constructed: string[] = [];
    const throwProvider = (label: string) => ({
      useFactory: () => {
        constructed.push(label);
        throw new Error(`${label} must not be constructed by the bootstrap island`);
      },
    });
    const supabase = {
      isConfigured: false,
      clientAsync: vi.fn(async () => null),
    } as unknown as SupabaseClientService;

    const runtime = await createWidgetBootstrapRuntime({
      providers: [
        { provide: SupabaseClientService, useValue: supabase },
        { provide: AuthService, ...throwProvider('AuthService') },
        { provide: WidgetBindingService, ...throwProvider('WidgetBindingService') },
        { provide: BeforeUnloadManagerService, ...throwProvider('BeforeUnloadManagerService') },
        { provide: UserSessionService, ...throwProvider('UserSessionService') },
        { provide: SyncCoordinatorService, ...throwProvider('SyncCoordinatorService') },
        { provide: ActionQueueService, ...throwProvider('ActionQueueService') },
        { provide: SimpleSyncService, ...throwProvider('SimpleSyncService') },
        { provide: ProjectStore, ...throwProvider('ProjectStore') },
        { provide: TaskStore, ...throwProvider('TaskStore') },
        { provide: ConnectionStore, ...throwProvider('ConnectionStore') },
        { provide: Router, ...throwProvider('Router') },
      ],
    });

    try {
      await runtime.startSession();
      expect(constructed).toEqual([]);
      expect(runtime.session.sessionUnavailable()).toBe(true);
    } finally {
      runtime.dispose();
    }
  });

  it.each([false, true])('produces the native callback for a historical instance (token refresh: %s)', async refresh => {
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const installationId = '11111111-1111-4111-8111-111111111111';
    const deviceId = '22222222-2222-4222-8222-222222222222';
    const instanceId = '33333333-3333-4333-8333-333333333333';
    const historicalInstanceId = '66666666-6666-4666-8666-666666666666';
    const bootstrapNonce = '44444444-4444-4444-8444-444444444444';
    const ticketId = '55555555-5555-4555-8555-555555555555';
    const ticket = 'v1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB';
    const authChange = createAuthChangeChannel();
    let session = { user: { id: ownerId }, access_token: 'synthetic-access-token' };
    const invoke = vi.fn(async () => {
      if (refresh) {
        session = { ...session, access_token: 'synthetic-refreshed-token' };
        authChange.emit('TOKEN_REFRESHED', session);
        authChange.emit('SIGNED_IN', session);
      }
      return {
        data: {
          ok: true,
          protocolVersion: 3,
          phase: 'owner-context',
          ticketId,
          ownerUserId: ownerId,
          deviceId,
          installationId,
          hostInstanceId: '342',
          bootstrapNonce,
          instanceId: historicalInstanceId,
        },
        error: null,
      };
    });
    const client = {
      auth: {
        getSession: vi.fn(async () => ({
          data: { session },
          error: null,
        })),
        onAuthStateChange: vi.fn(callback => {
          authChange.register(callback);
          return { data: { subscription: { unsubscribe: vi.fn() } } };
        }),
      },
      functions: { invoke },
    };
    const constructed: string[] = [];
    const runtime = await createWidgetBootstrapRuntime({
      providers: [
        {
          provide: SupabaseClientService,
          useValue: {
            isConfigured: true,
            clientAsync: vi.fn(async () => client),
          } as unknown as SupabaseClientService,
        },
        {
          provide: AuthService,
          useFactory: () => {
            constructed.push('AuthService');
            throw new Error('AuthService must not be constructed');
          },
        },
        {
          provide: WidgetBindingService,
          useFactory: () => {
            constructed.push('WidgetBindingService');
            throw new Error('WidgetBindingService must not be constructed');
          },
        },
      ],
    });
    try {
      runtime.pendingBootstrap.set({
        callbackUri: 'nanoflow-widget://bootstrap',
        installationId,
        deviceId,
        deviceSecret: null,
        clientVersion: 'test/1',
        instanceId,
        hostInstanceId: '342',
        sizeBucket: '2x2',
        bootstrapNonce,
        pendingPushToken: null,
        bootstrapPhase: 'owner-context',
        bootstrapTicket: ticket,
        bootstrapTicketId: ticketId,
      });
      await runtime.startSession();
      await vi.waitFor(() => expect(runtime.pendingCallback()).not.toBeNull());

      expect(constructed).toEqual([]);
      expect(invoke).toHaveBeenCalledOnce();
      expect(runtime.warningMessage()).toBeNull();
      expect(invoke).toHaveBeenCalledWith('widget-bootstrap-ticket', {
        signal: expect.any(AbortSignal),
        body: {
          action: 'redeem',
          ticketId,
          ticket,
        },
        headers: { Authorization: 'Bearer synthetic-access-token' },
      });
      expect(runtime.pendingCallback()).toMatchObject({
        protocolVersion: 3,
        ownerUserId: ownerId,
        instanceId: historicalInstanceId,
        ticketId,
        bootstrapPhase: 'owner-context',
        callbackUrl: expect.stringContaining('nanoflow-widget://bootstrap?'),
        callbackIntentUrl: expect.stringContaining('intent://bootstrap?'),
      });
    } finally {
      runtime.dispose();
    }
  });

  it('rechecks the controller owner after an auth change and stamps only the current owner', async () => {
    const authChange = createAuthChangeChannel();
    const client = {
      auth: {
        getSession: vi.fn(async () => ({
          data: { session: { user: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } } },
          error: null,
        })),
        onAuthStateChange: vi.fn(callback => {
          authChange.register(callback);
          return { data: { subscription: { unsubscribe: vi.fn() } } };
        }),
      },
    };
    const values = new Map<string, string>();
    const windowRef = {
      location: {
        href: 'https://nanoflow.test/#/widget-bootstrap',
        assign: vi.fn(),
        replace: vi.fn(),
      },
      history: { state: null, replaceState: vi.fn() },
      sessionStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value); },
        removeItem: (key: string) => { values.delete(key); },
      },
    } as unknown as Window;
    const request: AndroidWidgetBootstrapRequest = {
      callbackUri: 'nanoflow-widget://bootstrap',
      installationId: '11111111-1111-4111-8111-111111111111',
      deviceId: '22222222-2222-4222-8222-222222222222',
      deviceSecret: null,
      clientVersion: 'test/1',
      instanceId: '33333333-3333-4333-8333-333333333333',
      hostInstanceId: '342',
      sizeBucket: '2x2',
      bootstrapNonce: '44444444-4444-4444-8444-444444444444',
      pendingPushToken: null,
      bootstrapPhase: 'owner-context',
      bootstrapTicket: 'v1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB',
      bootstrapTicketId: '55555555-5555-4555-8555-555555555555',
    };
    const completeAndroidBootstrap = vi.fn(async (completed: AndroidWidgetBootstrapRequest) => ({
      ok: true as const,
      value: {
        protocolVersion: 2 as const,
        ownerUserId: completed.originOwnerUserId!,
        deviceId: completed.deviceId,
        installationId: completed.installationId,
        hostInstanceId: completed.hostInstanceId,
        instanceId: completed.instanceId,
        ticketId: completed.bootstrapTicketId,
        bootstrapPhase: 'owner-context' as const,
        callbackUrl: 'nanoflow-widget://bootstrap?widgetToken=synthetic',
        callbackIntentUrl: 'intent://bootstrap#Intent;scheme=nanoflow-widget;end',
      },
    }));

    const runtime = await createWidgetBootstrapRuntime({
      windowRef,
      providers: [{ provide: SupabaseClientService, useValue: { clientAsync: vi.fn(async () => client) } as unknown as SupabaseClientService }],
      completeAndroidBootstrap,
    });

    try {
      await runtime.startSession();
      runtime.pendingBootstrap.set({ ...request, originOwnerUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
      authChange.emit('SIGNED_IN', { user: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } });
      await vi.waitFor(() => expect(runtime.pendingBootstrap()).toBeNull());
      expect(completeAndroidBootstrap).not.toHaveBeenCalled();

      runtime.pendingBootstrap.set(request);
      authChange.emit('TOKEN_REFRESHED', { user: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } });
      await vi.waitFor(() => expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1));
      expect(completeAndroidBootstrap.mock.calls[0][0].originOwnerUserId).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
      expect(runtime.pendingBootstrap()?.originOwnerUserId).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
      expect(runtime.session.currentUserId()).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    } finally {
      runtime.dispose();
    }
  });

  it('splits before ordinary AppComponent bootstrap and keeps the island source free of workspace imports', () => {
    const mainSource = readFileSync(join(process.cwd(), 'main.ts'), 'utf8');
    const branchIndex = mainSource.indexOf('if (isWidgetBootstrapEntryLocation(window.location.href))');
    const normalStartIndex = mainSource.lastIndexOf('startApplication();');
    const prewarmCallIndex = mainSource.lastIndexOf('scheduleSupabaseSdkPrewarmAfterShell();');
    expect(branchIndex).toBeGreaterThan(0);
    expect(normalStartIndex).toBeGreaterThan(branchIndex);
    expect(prewarmCallIndex).toBeGreaterThan(branchIndex);
    expect(mainSource.slice(branchIndex, normalStartIndex)).toContain("import('./src/widget-bootstrap/main')");
    expect(mainSource.slice(branchIndex, normalStartIndex)).toContain('consumeWidgetBootstrapWorkerBypass()');
    expect(mainSource).toContain('resolveSensitiveStartupUrlLabel');
    expect(mainSource).toContain('formatStartupErrorLog');
    expect(mainSource).not.toContain('resolveStartupEntryIntent(window.location.href)?.androidWidgetBootstrap');
    expect(mainSource).toContain("pushStartupTrace('widget-bootstrap-entry-load-failed')");
    const staticImportBlock = mainSource.slice(0, mainSource.indexOf('\nconst '));
    expect(staticImportBlock).not.toContain('consumeWidgetBootstrapWorkerBypass');
    expect(mainSource).toContain("import('./src/utils/widget-bootstrap-worker-bypass')");
    const recoverySource = readFileSync(join(process.cwd(), 'src/utils/startup-recovery.ts'), 'utf8');
    expect(recoverySource).not.toContain("export { consumeWidgetBootstrapWorkerBypass } from './widget-bootstrap-worker-bypass'");

    const runtimeSource = readFileSync(join(process.cwd(), 'src/widget-bootstrap/widget-bootstrap-runtime.ts'), 'utf8');
    expect(runtimeSource).not.toMatch(/app\.component|app\.routes|workspace-shell\.component|before-unload-manager|user-session|action-queue|project-store|task-store|widget-binding\.service|auth\.service/);
    expect(runtimeSource).toContain('WidgetBootstrapProtocolClient');
    expect(runtimeSource).toContain('createApplication');

    const protocolSource = readFileSync(join(process.cwd(), 'src/widget-bootstrap/widget-bootstrap-protocol.client.ts'), 'utf8');
    expect(protocolSource).not.toMatch(/from ['"]\.\.\/services\/auth\.service['"]/);
    expect(protocolSource).not.toMatch(/^import\s+\{[^}]*WidgetBindingService/m);
    expect(protocolSource).toContain("export type { AndroidWidgetBootstrapCallbackResult } from '../services/widget-binding.service'");
  });
});
