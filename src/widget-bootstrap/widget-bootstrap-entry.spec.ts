import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceStartupHintOverlaysComponent } from '../app/core/shell/workspace-startup-hint-overlays.component';
import {
  ANDROID_WIDGET_BOOTSTRAP_STORAGE_KEY,
  ANDROID_WIDGET_STARTUP_INTENT_STORAGE_KEY,
} from '../app/core/shell/workspace-shell-android-widget-bootstrap.helpers';
import type {
  AndroidWidgetBootstrapCallbackResult,
} from '../services/widget-binding.service';
import type { AndroidWidgetBootstrapRequest } from '../utils/startup-entry-intent';
import { SupabaseClientService } from '../services/supabase-client.service';
import { WidgetBootstrapStatusComponent } from './widget-bootstrap-status.component';
import { startWidgetBootstrapEntry } from './widget-bootstrap-entry';

const OWNER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INSTALLATION_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const NONCE = '44444444-4444-4444-8444-444444444444';
const TICKET_ID = '55555555-5555-4555-8555-555555555555';
const TICKET = 'v1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB';

function bootstrapHref(overrides: Record<string, string | null> = {}): string {
  const params = new URLSearchParams({
    entry: 'twa',
    intent: 'open-workspace',
    widgetBootstrap: '1',
    widgetBootstrapReturnUri: 'nanoflow-widget://bootstrap',
    widgetInstallationId: INSTALLATION_ID,
    widgetDeviceId: DEVICE_ID,
    widgetInstanceId: INSTANCE_ID,
    widgetHostInstanceId: '342',
    widgetSizeBucket: '2x2',
    widgetBootstrapNonce: NONCE,
    widgetBootstrapPhase: 'owner-context',
    widgetOriginOwnerUserId: OWNER_ID,
    widgetClientVersion: 'android-widget/test',
    widgetBootstrapTicket: TICKET,
    widgetBootstrapTicketId: TICKET_ID,
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) params.delete(key);
    else params.set(key, value);
  }
  return `https://nanoflow.test/?ngsw-bypass=1#/projects?${params.toString()}`;
}

function createMemoryStorage() {
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => Array.from(values.keys())[index] ?? null,
    removeItem: key => { values.delete(key); },
    setItem: (key, value) => { values.set(key, String(value)); },
  };
  return { storage, values };
}

function createFakeWindow(initialHref: string) {
  let href = initialHref;
  const assign = vi.fn();
  const replace = vi.fn();
  const replaceState = vi.fn((_state: unknown, _title: string, nextUrl?: string | URL | null) => {
    if (nextUrl != null) href = new URL(String(nextUrl), href).href;
  });
  const { storage, values } = createMemoryStorage();
  const windowRef = {
    location: {
      get href() { return href; },
      set href(value: string) { href = value; },
      assign,
      replace,
    },
    history: {
      state: null,
      replaceState,
    },
    sessionStorage: storage,
  } as unknown as Window;
  return { windowRef, storage, values, assign, replace, replaceState, readHref: () => href };
}

function callbackResult(): AndroidWidgetBootstrapCallbackResult {
  return {
    protocolVersion: 2,
    ownerUserId: OWNER_ID,
    deviceId: DEVICE_ID,
    installationId: INSTALLATION_ID,
    hostInstanceId: '342',
    instanceId: INSTANCE_ID,
    ticketId: TICKET_ID,
    bootstrapPhase: 'owner-context',
    callbackUrl: 'nanoflow-widget://bootstrap?widgetToken=synthetic-widget-token',
    callbackIntentUrl: 'intent://bootstrap?widgetToken=synthetic-widget-token#Intent;scheme=nanoflow-widget;package=app.nanoflow.twa;end',
  };
}

function fakeSupabase(ownerId: string | null, clientAvailable = ownerId !== null) {
  const unsubscribe = vi.fn();
  return {
    isConfigured: true,
    clientAsync: vi.fn(async () => !clientAvailable ? null : {
      auth: {
        getSession: vi.fn(async () => ({
          data: { session: ownerId ? { user: { id: ownerId } } : null },
          error: null,
        })),
        onAuthStateChange: vi.fn(() => ({
          data: { subscription: { unsubscribe } },
        })),
      },
    }),
  } as unknown as SupabaseClientService;
}

beforeAll(() => {
  const definition = (WorkspaceStartupHintOverlaysComponent as unknown as {
    ɵcmp?: { inputs?: Record<string, unknown> };
  }).ɵcmp;
  if (definition?.inputs) {
    definition.inputs = { ...definition.inputs, template: ['template', 1, null] };
  }
  const statusDefinition = (WidgetBootstrapStatusComponent as unknown as {
    ɵcmp?: { inputs?: Record<string, unknown> };
  }).ɵcmp;
  if (statusDefinition?.inputs) {
    statusDefinition.inputs = {
      ...statusDefinition.inputs,
      message: ['message', 1, null],
      role: ['role', 1, null],
      visible: ['visible', 1, null],
      canLogin: ['canLogin', 1, null],
    };
  }
});

afterEach(() => {
  document.body.innerHTML = '';
  document.getElementById('initial-loader')?.remove();
  vi.restoreAllMocks();
});

describe('minimal Android widget bootstrap entry', () => {
  it('rejects a corrupt bootstrap request before creating runtime or writing storage', async () => {
    const fake = createFakeWindow(bootstrapHref({ widgetBootstrapReturnUri: null }));
    const completeAndroidBootstrap = vi.fn();

    const handle = await startWidgetBootstrapEntry({
      windowRef: fake.windowRef,
      documentRef: document,
      providers: [{ provide: SupabaseClientService, useValue: fakeSupabase(OWNER_ID) }],
      completeAndroidBootstrap,
    });

    try {
      expect(handle.runtime).toBeNull();
      expect(handle.overlay).toBeNull();
      expect(handle.root.dataset['testid']).toBe('widget-bootstrap-invalid');
      expect(handle.root.textContent).toContain('小组件初始化参数无效或不受信任');
      expect(completeAndroidBootstrap).not.toHaveBeenCalled();
      expect(fake.values.size).toBe(0);
      expect(document.querySelector('app-workspace-startup-hint-overlays')).toBeNull();
    } finally {
      handle.destroy();
    }
  });

  it('shows no-session guidance and dismisses the loader while retaining only bootstrap handoff state', async () => {
    document.body.innerHTML = '<div id="initial-loader"></div><app-root></app-root>';
    const bootStages: string[] = [];
    const onBootStage = (event: Event) => bootStages.push(String((event as CustomEvent).detail?.stage ?? ''));
    window.addEventListener('nanoflow:boot-stage', onBootStage);
    const fake = createFakeWindow(bootstrapHref());

    const handle = await startWidgetBootstrapEntry({
      windowRef: fake.windowRef,
      documentRef: document,
      providers: [{ provide: SupabaseClientService, useValue: fakeSupabase(null) }],
    });

    try {
      await vi.waitFor(() => {
        expect(handle.root.querySelector('[data-testid="widget-bootstrap-status"]')?.textContent)
          .toContain('当前登录会话暂不可用');
      });
      expect(document.getElementById('initial-loader')).toBeNull();
      expect((window as Window & { __NANOFLOW_BOOT_STAGE__?: string }).__NANOFLOW_BOOT_STAGE__)
        .toBe('ready');
      expect(bootStages).toContain('ready');
      expect(Array.from(fake.values.keys()).sort()).toEqual([
        ANDROID_WIDGET_BOOTSTRAP_STORAGE_KEY,
        ANDROID_WIDGET_STARTUP_INTENT_STORAGE_KEY,
      ].sort());
      expect(handle.root.querySelector('[data-testid="widget-bootstrap-login"]')).toBeNull();
      expect(fake.assign).not.toHaveBeenCalled();
      expect(fake.replace).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('nanoflow:boot-stage', onBootStage);
      handle.destroy();
    }
  });

  it.each([
    ['bootstrap bypass', '?ngsw-bypass=1', '?workspace=real'],
    ['already in real workspace mode', '?workspace=real', '?workspace=real&ngsw-bypass=1'],
  ])('offers a clean workspace login for a confirmed signed-out request (%s)', async (_, search, destination) => {
    const url = new URL(bootstrapHref({ widgetOriginOwnerUserId: null }));
    url.search = search;
    const fake = createFakeWindow(url.href);
    const completeAndroidBootstrap = vi.fn();
    const handle = await startWidgetBootstrapEntry({
      windowRef: fake.windowRef,
      documentRef: document,
      providers: [{ provide: SupabaseClientService, useValue: fakeSupabase(null, true) }],
      completeAndroidBootstrap,
    });

    try {
      const button = await vi.waitFor(() => {
        const login = handle.root.querySelector<HTMLButtonElement>('[data-testid="widget-bootstrap-login"]');
        expect(login).not.toBeNull();
        expect(login!.textContent).toContain('前往登录');
        return login!;
      });
      expect(fake.replace).not.toHaveBeenCalled();
      button.click();
      expect(fake.replace).toHaveBeenCalledExactlyOnceWith(`https://nanoflow.test/${destination}#/projects`);
      expect(fake.values.has(ANDROID_WIDGET_BOOTSTRAP_STORAGE_KEY)).toBe(false);
      expect(completeAndroidBootstrap).not.toHaveBeenCalled();
    } finally {
      handle.destroy();
    }
  });

  it('reopens the same owner-bound ticket after a gateway loses the redemption response', async () => {
    document.body.innerHTML = '<app-root></app-root>';
    const fake = createFakeWindow(bootstrapHref());
    const invoke = vi.fn()
      .mockResolvedValueOnce({
        data: null,
        error: { name: 'FunctionsHttpError', context: new Response(null, { status: 502 }) },
      })
      .mockResolvedValueOnce({
        data: {
          ok: true,
          protocolVersion: 3,
          phase: 'owner-context',
          ticketId: TICKET_ID,
          ownerUserId: OWNER_ID,
          deviceId: DEVICE_ID,
          installationId: INSTALLATION_ID,
          hostInstanceId: '342',
          bootstrapNonce: NONCE,
          instanceId: INSTANCE_ID,
        },
        error: null,
      });
    const supabase = {
      isConfigured: true,
      clientAsync: async () => ({
        auth: {
          getSession: async () => ({
            data: { session: { user: { id: OWNER_ID }, access_token: 'synthetic-access-token' } },
            error: null,
          }),
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
        },
        functions: { invoke },
      }),
    };
    const options = {
      windowRef: fake.windowRef,
      documentRef: document,
      providers: [{ provide: SupabaseClientService, useValue: supabase }],
    };

    const initial = await startWidgetBootstrapEntry(options);
    try {
      await vi.waitFor(() => expect(initial.runtime?.warningMessage()).toBe('绑定结果待确认：刷新页面可继续核对原请求'));
      expect(fake.readHref()).toBe('https://nanoflow.test/#/widget-bootstrap');
      expect(fake.storage.getItem(ANDROID_WIDGET_BOOTSTRAP_STORAGE_KEY)).not.toBeNull();
      initial.runtime?.controller.syncProcessing();
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      initial.destroy();
    }

    const reloaded = await startWidgetBootstrapEntry(options);
    try {
      await vi.waitFor(() => expect(reloaded.runtime?.pendingCallback()).toMatchObject({ protocolVersion: 3, ticketId: TICKET_ID, ownerUserId: OWNER_ID, instanceId: INSTANCE_ID }));
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invoke.mock.calls.map(([name, request]) => [name, request.body])).toEqual([
        ['widget-bootstrap-ticket', { action: 'redeem', ticketId: TICKET_ID, ticket: TICKET }],
        ['widget-bootstrap-ticket', { action: 'redeem', ticketId: TICKET_ID, ticket: TICKET }],
      ]);
      expect(fake.assign).not.toHaveBeenCalled();
    } finally {
      reloaded.destroy();
    }
  });

  it('resumes an owner-bound pending request from the minimal reload URL without reopening the workspace', async () => {
    document.body.innerHTML = '<app-root></app-root>';
    const fake = createFakeWindow('https://nanoflow.test/#/widget-bootstrap');
    const persistedRequest: AndroidWidgetBootstrapRequest = {
      callbackUri: 'nanoflow-widget://bootstrap',
      installationId: INSTALLATION_ID,
      deviceId: DEVICE_ID,
      deviceSecret: null,
      clientVersion: 'android-widget/test',
      instanceId: INSTANCE_ID,
      hostInstanceId: '342',
      sizeBucket: '2x2',
      bootstrapNonce: NONCE,
      pendingPushToken: null,
      originOwnerUserId: OWNER_ID,
      bootstrapPhase: 'owner-context',
      bootstrapTicket: TICKET,
      bootstrapTicketId: TICKET_ID,
    };
    fake.storage.setItem(ANDROID_WIDGET_BOOTSTRAP_STORAGE_KEY, JSON.stringify(persistedRequest));
    fake.storage.setItem(ANDROID_WIDGET_STARTUP_INTENT_STORAGE_KEY, JSON.stringify({
      entry: 'twa',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      androidWidgetBootstrap: true,
      widgetGateEntryId: null,
    }));
    const expectedCallback = callbackResult();
    const completeAndroidBootstrap = vi.fn(async (_request: AndroidWidgetBootstrapRequest) => ({
      ok: true as const,
      value: expectedCallback,
    }));

    const handle = await startWidgetBootstrapEntry({
      windowRef: fake.windowRef,
      documentRef: document,
      providers: [{ provide: SupabaseClientService, useValue: fakeSupabase(OWNER_ID) }],
      completeAndroidBootstrap,
    });

    try {
      await vi.waitFor(() => {
        expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1);
        expect(handle.runtime?.pendingCallback()).toEqual(expectedCallback);
      });
      expect(completeAndroidBootstrap.mock.calls[0][0]).toMatchObject(persistedRequest);
      expect(fake.replaceState).not.toHaveBeenCalled();
      expect(fake.readHref()).toBe('https://nanoflow.test/#/widget-bootstrap');
      expect(fake.assign).not.toHaveBeenCalled();
      expect(fake.replace).not.toHaveBeenCalled();
    } finally {
      handle.destroy();
    }
  });

  it('restores the same register receipt after a dispatched Android callback and page reload', async () => {
    document.body.innerHTML = '<app-root></app-root>';
    const fake = createFakeWindow(bootstrapHref({ widgetBootstrapPhase: 'register', widgetUninstallFence: '1' }));
    const widgetToken = 'synthetic-register-widget-token';
    const invoke = vi.fn().mockResolvedValue({
      data: {
        ok: true, protocolVersion: 3, phase: 'register', ticketId: TICKET_ID,
        ownerUserId: OWNER_ID, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
        hostInstanceId: '342', bootstrapNonce: NONCE, activationId: NONCE,
        instance: { id: INSTANCE_ID }, bindingGeneration: 2,
        expiresAt: '2035-01-01T00:00:00.000Z', widgetToken,
      },
      error: null,
    });
    const supabase = {
      isConfigured: true,
      clientAsync: async () => ({
        auth: {
          getSession: async () => ({ data: { session: { user: { id: OWNER_ID }, access_token: 'synthetic-access-token' } }, error: null }),
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
        },
        functions: { invoke },
      }),
    };
    const options = {
      windowRef: fake.windowRef,
      documentRef: document,
      providers: [{ provide: SupabaseClientService, useValue: supabase }],
    };

    const first = await startWidgetBootstrapEntry(options);
    let originalCallback: AndroidWidgetBootstrapCallbackResult | null = null;
    try {
      await vi.waitFor(() => expect(first.runtime?.pendingCallback()).toMatchObject({
        bootstrapPhase: 'register', ownerUserId: OWNER_ID, instanceId: INSTANCE_ID, activationId: NONCE,
      }));
      originalCallback = first.runtime?.pendingCallback() ?? null;
      first.runtime?.controller.continueManualCallback();
      expect(fake.assign).toHaveBeenCalledExactlyOnceWith(originalCallback?.callbackIntentUrl);
      expect(fake.readHref()).toBe('https://nanoflow.test/#/widget-bootstrap');
      const persisted = fake.storage.getItem(ANDROID_WIDGET_BOOTSTRAP_STORAGE_KEY);
      expect(persisted).toContain(TICKET_ID);
      expect(persisted).not.toContain(widgetToken);
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      first.destroy();
    }

    const reopened = await startWidgetBootstrapEntry(options);
    try {
      await vi.waitFor(() => expect(reopened.runtime?.pendingCallback()).toEqual(originalCallback));
      expect(invoke.mock.calls.map(([name, request]) => [name, request.body])).toEqual([
        ['widget-bootstrap-ticket', { action: 'redeem', ticketId: TICKET_ID, ticket: TICKET, uninstallFence: true }],
        ['widget-bootstrap-ticket', { action: 'redeem', ticketId: TICKET_ID, ticket: TICKET, uninstallFence: true }],
      ]);
      expect(fake.assign).toHaveBeenCalledTimes(1);
    } finally {
      reopened.destroy();
    }
  });

  it('completes with an explicit callback card, never auto-navigates, and cleans up on dismiss', async () => {
    document.body.innerHTML = '<div id="initial-loader"></div><app-root></app-root>';
    const fake = createFakeWindow(bootstrapHref());
    const expectedCallback = callbackResult();
    const completeAndroidBootstrap = vi.fn(async (_request: AndroidWidgetBootstrapRequest) => ({
      ok: true as const,
      value: expectedCallback,
    }));

    const handle = await startWidgetBootstrapEntry({
      windowRef: fake.windowRef,
      documentRef: document,
      providers: [{ provide: SupabaseClientService, useValue: fakeSupabase(OWNER_ID) }],
      completeAndroidBootstrap,
    });

    try {
      await vi.waitFor(() => {
        expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1);
        expect(handle.runtime?.pendingCallback()).toEqual(expectedCallback);
        expect(document.querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
      });
      expect(completeAndroidBootstrap.mock.calls[0][0]).toMatchObject({
        callbackUri: 'nanoflow-widget://bootstrap',
        installationId: INSTALLATION_ID,
        deviceId: DEVICE_ID,
        instanceId: INSTANCE_ID,
        bootstrapNonce: NONCE,
        originOwnerUserId: OWNER_ID,
      });
      expect(fake.replaceState).toHaveBeenCalledTimes(1);
      expect(fake.readHref()).toBe('https://nanoflow.test/#/widget-bootstrap');
      expect(fake.assign).not.toHaveBeenCalled();
      expect(fake.replace).not.toHaveBeenCalled();

      const primary = Array.from(document.querySelectorAll('button'))
        .find(button => button.textContent?.includes('确认账号')) as HTMLButtonElement;
      primary.click();
      expect(fake.assign).toHaveBeenCalledWith(expectedCallback.callbackIntentUrl);
      expect(fake.replace).not.toHaveBeenCalled();

      const fallback = Array.from(document.querySelectorAll('button'))
        .find(button => button.textContent?.includes('兼容模式回跳')) as HTMLButtonElement;
      fallback.click();
      expect(fake.replace).toHaveBeenCalledWith(expectedCallback.callbackUrl);

      const dismiss = Array.from(document.querySelectorAll('button'))
        .find(button => button.textContent?.includes('暂时留在当前页面')) as HTMLButtonElement;
      dismiss.click();
      expect(handle.runtime?.pendingCallback()).toBeNull();
      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="android-widget-callback-overlay"]')).toBeNull();
      });
      expect(fake.values.size).toBe(0);
    } finally {
      handle.destroy();
    }
    expect(document.getElementById('widget-bootstrap-root')).toBeNull();
  });
});
