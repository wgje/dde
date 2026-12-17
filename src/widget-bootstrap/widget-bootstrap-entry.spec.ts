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
import { WORKSPACE_LOGIN_HANDOFF_STORAGE_KEY } from '../utils/widget-bootstrap-entry-location';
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

function fakeSupabase(
  ownerId: string | null,
  options: { clientAvailable?: boolean } = {},
) {
  const unsubscribe = vi.fn();
  const clientAvailable = options.clientAvailable ?? ownerId !== null;
  return {
    isConfigured: true,
    clientAsync: vi.fn(async () => clientAvailable ? {
      auth: {
        getSession: vi.fn(async () => ({
          data: { session: ownerId === null ? null : { user: { id: ownerId } } },
          error: null,
        })),
        onAuthStateChange: vi.fn(() => ({
          data: { subscription: { unsubscribe } },
        })),
      },
    } : null),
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
      actionLabel: ['actionLabel', 1, null],
      actionHandler: ['actionHandler', 1, null],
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
      expect(fake.assign).not.toHaveBeenCalled();
      expect(fake.replace).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('nanoflow:boot-stage', onBootStage);
      handle.destroy();
    }
  });

  it('offers an explicit same-origin login handoff without callback, replay, or URL secrets', async () => {
    document.body.innerHTML = '<app-root></app-root>';
    const fake = createFakeWindow(bootstrapHref());
    const completeAndroidBootstrap = vi.fn(async (_request: AndroidWidgetBootstrapRequest) => ({
      ok: true as const,
      value: callbackResult(),
    }));
    const handle = await startWidgetBootstrapEntry({
      windowRef: fake.windowRef,
      documentRef: document,
      providers: [{
        provide: SupabaseClientService,
        useValue: fakeSupabase(null, { clientAvailable: true }),
      }],
      completeAndroidBootstrap,
    });

    try {
      await vi.waitFor(() => {
        const button = handle.root.querySelector('[data-testid="widget-bootstrap-open-login"]');
        expect(button?.textContent).toContain('打开 NanoFlow 登录');
      });
      const retainedStorage = new Map(fake.values);
      expect(retainedStorage.has(ANDROID_WIDGET_BOOTSTRAP_STORAGE_KEY)).toBe(true);
      expect(retainedStorage.has(ANDROID_WIDGET_STARTUP_INTENT_STORAGE_KEY)).toBe(true);
      expect(completeAndroidBootstrap).not.toHaveBeenCalled();
      expect(fake.replace).not.toHaveBeenCalled();
      expect(fake.assign).not.toHaveBeenCalled();

      const loginButton = handle.root.querySelector(
        '[data-testid="widget-bootstrap-open-login"]',
      ) as HTMLButtonElement;
      loginButton.click();

      expect(fake.replace).toHaveBeenCalledTimes(1);
      expect(fake.replace).toHaveBeenCalledWith('https://nanoflow.test/');
      expect(fake.assign).not.toHaveBeenCalled();
      expect(completeAndroidBootstrap).not.toHaveBeenCalled();
      expect(handle.runtime?.pendingCallback()).toBeNull();
      expect(fake.values.get(ANDROID_WIDGET_BOOTSTRAP_STORAGE_KEY))
        .toBe(retainedStorage.get(ANDROID_WIDGET_BOOTSTRAP_STORAGE_KEY));
      expect(fake.values.get(ANDROID_WIDGET_STARTUP_INTENT_STORAGE_KEY))
        .toBe(retainedStorage.get(ANDROID_WIDGET_STARTUP_INTENT_STORAGE_KEY));
      expect(fake.values.get(WORKSPACE_LOGIN_HANDOFF_STORAGE_KEY)).toBe('1');
    } finally {
      handle.destroy();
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
        .find(button => button.textContent?.includes('返回小组件')) as HTMLButtonElement;
      primary.click();
      expect(fake.assign).toHaveBeenCalledWith(expectedCallback.callbackUrl);
      expect(fake.replace).not.toHaveBeenCalled();

      const fallback = Array.from(document.querySelectorAll('button'))
        .find(button => button.textContent?.includes('兼容模式回跳')) as HTMLButtonElement;
      fallback.click();
      expect(fake.replace).toHaveBeenCalledWith(expectedCallback.callbackIntentUrl);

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
