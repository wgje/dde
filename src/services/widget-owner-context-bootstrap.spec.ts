// @vitest-environment node
import '@angular/compiler';
import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { SupabaseClientService } from './supabase-client.service';
import { WidgetBindingOutboxStore } from './widget-binding-outbox.store';
import { WidgetBindingService } from './widget-binding.service';
import {
  normalizeAndroidWidgetBootstrapRequest,
  resolveAndroidWidgetBootstrapRequest,
  type AndroidWidgetBootstrapRequest,
} from '../utils/startup-entry-intent';

const OWNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INSTALLATION_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = '33333333-3333-4333-8333-333333333333';
const INSTANCE_B = '55555555-5555-4555-8555-555555555555';
const BOOTSTRAP_NONCE = '44444444-4444-4444-8444-444444444444';
const DEVICE_SECRET = 'synthetic-device-secret';

const baseRequest: AndroidWidgetBootstrapRequest = {
  callbackUri: 'nanoflow-widget://bootstrap',
  installationId: INSTALLATION_ID,
  deviceId: DEVICE_ID,
  deviceSecret: DEVICE_SECRET,
  clientVersion: 'android-widget/0.1.0',
  instanceId: INSTANCE_A,
  hostInstanceId: '42',
  sizeBucket: '4x2',
  bootstrapNonce: BOOTSTRAP_NONCE,
  pendingPushToken: null,
};

function buildService(options: {
  owner?: string;
  contextOwner?: string;
  contextInstanceId?: string | null;
  ownerState?: { current: string | null };
  onInvoke?: () => void;
} = {}) {
  const owner = options.owner ?? OWNER_A;
  const ownerState = options.ownerState ?? { current: owner };
  const invoke = vi.fn(async (_name: string, request: { body: Record<string, unknown> }) => {
    options.onInvoke?.();
    if (request.body.action === 'resolve-instance') {
      return {
        data: {
          protocolVersion: 2,
          ownerUserId: options.contextOwner ?? owner,
          deviceId: DEVICE_ID,
          installationId: INSTALLATION_ID,
          hostInstanceId: '42',
          instanceId: options.contextInstanceId === undefined ? INSTANCE_B : options.contextInstanceId,
        },
        error: null,
      };
    }
    return {
      data: {
        deviceId: DEVICE_ID,
        bindingGeneration: 4,
        expiresAt: '2030-01-01T00:00:00.000Z',
        widgetToken: 'synthetic-widget-token',
        instance: { id: INSTANCE_A },
      },
      error: null,
    };
  });
  const client = {
    functions: { invoke },
    auth: {
      getSession: async () => ({
        data: { session: { access_token: 'synthetic-access-token', user: { id: owner } } },
        error: null,
      }),
    },
  };
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const injector = Injector.create({
    providers: [
      { provide: WidgetBindingService, useClass: WidgetBindingService },
      { provide: LoggerService, useValue: { category: () => logger } },
      { provide: SupabaseClientService, useValue: { isConfigured: true, clientAsync: async () => client } },
      { provide: WidgetBindingOutboxStore, useValue: {} },
      { provide: AuthService, useValue: { currentUserId: () => ownerState.current } },
    ],
  });
  return {
    service: runInInjectionContext(injector, () => injector.get(WidgetBindingService)),
    invoke,
  };
}

function registerRoute(overrides: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    entry: 'twa',
    intent: 'open-workspace',
    widgetBootstrap: '1',
    widgetBootstrapReturnUri: 'nanoflow-widget://bootstrap',
    widgetInstallationId: INSTALLATION_ID,
    widgetDeviceId: DEVICE_ID,
    widgetDeviceSecret: DEVICE_SECRET,
    widgetClientVersion: 'android-widget/0.1.0',
    widgetInstanceId: INSTANCE_A,
    widgetHostInstanceId: '42',
    widgetSizeBucket: '4x2',
    widgetBootstrapNonce: BOOTSTRAP_NONCE,
    widgetPendingPushToken: 'push-token',
    widgetBootstrapPhase: 'register',
    widgetOriginOwnerUserId: OWNER_A,
    ...overrides,
  });
  return `/projects?${params.toString()}`;
}

function duplicateRoute(name: string, value: string): string {
  return `${registerRoute()}&${name}=${encodeURIComponent(value)}`;
}

describe('two-phase Android widget owner bootstrap', () => {
  it('parses and normalizes an explicit owner-context phase', () => {
    const route = '/projects?entry=twa&intent=open-workspace&widgetBootstrap=1'
      + '&widgetBootstrapReturnUri=nanoflow-widget%3A%2F%2Fbootstrap'
      + '&widgetInstallationId=11111111-1111-4111-8111-111111111111'
      + '&widgetDeviceId=22222222-2222-4222-8222-222222222222'
      + '&widgetDeviceSecret=synthetic-device-secret'
      + '&widgetInstanceId=33333333-3333-4333-8333-333333333333'
      + '&widgetHostInstanceId=42&widgetSizeBucket=4x2'
      + '&widgetBootstrapNonce=44444444-4444-4444-8444-444444444444'
      + '&widgetBootstrapPhase=owner-context';
    const request = resolveAndroidWidgetBootstrapRequest(route);
    expect(request?.bootstrapPhase).toBe('owner-context');
    expect(normalizeAndroidWidgetBootstrapRequest({ ...request })).toEqual(request);
  });

  it('rejects unknown and duplicate bootstrap phases', () => {
    const base = '/projects?entry=twa&intent=open-workspace&widgetBootstrap=1'
      + '&widgetBootstrapReturnUri=nanoflow-widget%3A%2F%2Fbootstrap'
      + '&widgetInstallationId=11111111-1111-4111-8111-111111111111'
      + '&widgetDeviceId=22222222-2222-4222-8222-222222222222'
      + '&widgetDeviceSecret=synthetic-device-secret'
      + '&widgetInstanceId=33333333-3333-4333-8333-333333333333'
      + '&widgetHostInstanceId=42&widgetSizeBucket=4x2'
      + '&widgetBootstrapNonce=44444444-4444-4444-8444-444444444444';
    expect(resolveAndroidWidgetBootstrapRequest(`${base}&widgetBootstrapPhase=other`)).toBeNull();
    expect(resolveAndroidWidgetBootstrapRequest(`${base}&widgetBootstrapPhase=owner-context&widgetBootstrapPhase=register`)).toBeNull();
    expect(normalizeAndroidWidgetBootstrapRequest({ ...baseRequest, bootstrapPhase: 'other' })).toBeNull();
  });

  it('resolves the authenticated owner context without registering a device', async () => {
    const { service, invoke } = buildService();
    const result = await service.completeAndroidBootstrap({
      ...baseRequest,
      bootstrapPhase: 'owner-context',
      originOwnerUserId: OWNER_A,
    });

    expect(result.ok).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]?.[0]).toBe('widget-register');
    expect(invoke.mock.calls[0]?.[1]).toEqual({
      body: {
        action: 'resolve-instance',
        deviceId: DEVICE_ID,
        installationId: INSTALLATION_ID,
        deviceSecret: DEVICE_SECRET,
        platform: 'android-widget',
        instance: { id: INSTANCE_A, hostInstanceId: '42', sizeBucket: '4x2' },
      },
      headers: { Authorization: 'Bearer synthetic-access-token' },
    });
    if (!result.ok) throw new Error('expected owner context success');
    expect(result.value.bootstrapPhase).toBe('owner-context');
    expect(result.value.ownerUserId).toBe(OWNER_A);
    expect('widgetToken' in result.value).toBe(false);
    const params = new URL(result.value.callbackUrl).searchParams;
    expect(params.get('widgetBootstrapPhase')).toBe('owner-context');
    expect(params.get('widgetOwnerUserId')).toBe(OWNER_A);
    expect(params.get('widgetInstallationId')).toBe(INSTALLATION_ID);
    expect(params.get('widgetDeviceId')).toBe(DEVICE_ID);
    expect(params.get('widgetHostInstanceId')).toBe('42');
    expect(params.get('widgetInstanceId')).toBe(INSTANCE_B);
    expect(params.get('widgetBootstrapNonce')).toBe(BOOTSTRAP_NONCE);
    expect(params.get('widgetToken')).toBeNull();
  });

  it('accepts the authenticated owner context returning the same prior instance id', async () => {
    const { service, invoke } = buildService({ contextInstanceId: INSTANCE_A });
    const result = await service.completeAndroidBootstrap({
      ...baseRequest,
      bootstrapPhase: 'owner-context',
      originOwnerUserId: OWNER_A,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    if (!result.ok) throw new Error('expected same-instance owner context success');
    if (result.value.bootstrapPhase !== 'owner-context') throw new Error('expected owner context callback');
    expect(result.value.instanceId).toBe(INSTANCE_A);
    expect(new URL(result.value.callbackUrl).searchParams.get('widgetInstanceId')).toBe(INSTANCE_A);
  });

  it('omits the historical instance id when the owner has no saved mapping', async () => {
    const { service } = buildService({ contextInstanceId: null });
    const result = await service.completeAndroidBootstrap({
      ...baseRequest,
      bootstrapPhase: 'owner-context',
      originOwnerUserId: OWNER_A,
    });
    if (!result.ok) throw new Error('expected owner context success');
    expect(result.value.instanceId).toBeNull();
    expect(new URL(result.value.callbackUrl).searchParams.get('widgetInstanceId')).toBeNull();
  });

  it('rejects a context response that claims a different owner', async () => {
    const { service, invoke } = buildService({ contextOwner: OWNER_B });
    const result = await service.completeAndroidBootstrap({
      ...baseRequest,
      bootstrapPhase: 'owner-context',
      originOwnerUserId: OWNER_A,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
  });

  it('rejects a context result when the app owner logs out during the call', async () => {
    const ownerState: { current: string | null } = { current: OWNER_A };
    const { service } = buildService({ ownerState, onInvoke: () => { ownerState.current = null; } });
    const result = await service.completeAndroidBootstrap({
      ...baseRequest,
      bootstrapPhase: 'owner-context',
      originOwnerUserId: OWNER_A,
    });
    expect(result.ok).toBe(false);
  });

  it('requires an owner pin for the final register phase', async () => {
    const { service, invoke } = buildService();
    const result = await service.completeAndroidBootstrap({
      ...baseRequest,
      bootstrapPhase: 'register',
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
  });

  it('returns the owner and phase on the final register callback', async () => {
    const { service, invoke } = buildService();
    const result = await service.completeAndroidBootstrap({
      ...baseRequest,
      bootstrapPhase: 'register',
      originOwnerUserId: OWNER_A,
    });
    expect(result.ok).toBe(true);
    expect(invoke.mock.calls[0]?.[1].body).toEqual(expect.objectContaining({
      action: 'register',
    }));
    if (!result.ok) throw new Error('expected register success');
    expect(result.value.bootstrapPhase).toBe('register');
    expect(result.value.ownerUserId).toBe(OWNER_A);
    const params = new URL(result.value.callbackUrl).searchParams;
    expect(params.get('widgetBootstrapPhase')).toBe('register');
    expect(params.get('widgetOwnerUserId')).toBe(OWNER_A);
    expect(params.get('widgetToken')).toBe('synthetic-widget-token');
  });
  it('pins the final register owner from the Android launch URL and never substitutes the current account', async () => {
    const request = resolveAndroidWidgetBootstrapRequest(registerRoute());
    expect(request?.bootstrapPhase).toBe('register');
    expect(request?.originOwnerUserId).toBe(OWNER_A);

    const mismatched = buildService({ owner: OWNER_B });
    const denied = await mismatched.service.completeAndroidBootstrap(request!);
    expect(denied.ok).toBe(false);
    expect(mismatched.invoke).not.toHaveBeenCalled();

    const matched = buildService({ owner: OWNER_A });
    const accepted = await matched.service.completeAndroidBootstrap(request!);
    expect(accepted.ok).toBe(true);
    expect(matched.invoke).toHaveBeenCalledTimes(1);
    if (!accepted.ok) throw new Error('expected pinned owner registration success');
    expect(new URL(accepted.value.callbackUrl).searchParams.get('widgetOwnerUserId')).toBe(OWNER_A);
  });

  it('rejects duplicate security-relevant bootstrap parameters', () => {
    const duplicates: Array<[string, string]> = [
      ['widgetBootstrap', '1'],
      ['widgetBootstrapReturnUri', 'nanoflow-widget://bootstrap'],
      ['widgetInstallationId', INSTALLATION_ID],
      ['widgetDeviceId', DEVICE_ID],
      ['widgetDeviceSecret', 'other-secret'],
      ['widgetClientVersion', 'other-client'],
      ['widgetInstanceId', INSTANCE_B],
      ['widgetHostInstanceId', '43'],
      ['widgetSizeBucket', '2x2'],
      ['widgetBootstrapNonce', INSTANCE_B],
      ['widgetPendingPushToken', 'other-push'],
      ['widgetBootstrapPhase', 'owner-context'],
      ['widgetOriginOwnerUserId', OWNER_B],
    ];
    for (const [name, value] of duplicates) {
      expect(resolveAndroidWidgetBootstrapRequest(duplicateRoute(name, value)), name).toBeNull();
    }
  });

  it('requires a canonical owner pin for final registration and rejects malformed normalized owners', () => {
    expect(normalizeAndroidWidgetBootstrapRequest({
      ...baseRequest,
      bootstrapPhase: 'register',
      originOwnerUserId: OWNER_A,
    })?.originOwnerUserId).toBe(OWNER_A);
    expect(normalizeAndroidWidgetBootstrapRequest({
      ...baseRequest,
      bootstrapPhase: 'register',
      originOwnerUserId: 'not-an-owner',
    })).toBeNull();
    expect(normalizeAndroidWidgetBootstrapRequest({
      ...baseRequest,
      bootstrapPhase: 'register',
      originOwnerUserId: 123,
    })).toBeNull();
    expect(normalizeAndroidWidgetBootstrapRequest({
      ...baseRequest,
      bootstrapPhase: 'register',
    })).toBeNull();
    expect(normalizeAndroidWidgetBootstrapRequest({
      ...baseRequest,
      bootstrapPhase: 'owner-context',
    })).not.toBeNull();
  });

  it('preserves legacy owner-stamped durable requests without weakening v2 owner UUID validation', () => {
    const legacy = normalizeAndroidWidgetBootstrapRequest({ ...baseRequest, originOwnerUserId: 'legacy-owner-A' });
    expect(legacy?.originOwnerUserId).toBe('legacy-owner-A');
    expect(legacy?.bootstrapPhase).toBeUndefined();
    expect(normalizeAndroidWidgetBootstrapRequest({ ...baseRequest, originOwnerUserId: 'legacy-owner-A', bootstrapPhase: 'register' })).toBeNull();
    expect(normalizeAndroidWidgetBootstrapRequest({ ...baseRequest, originOwnerUserId: 'legacy-owner-A', bootstrapPhase: 'owner-context' })).toBeNull();
  });

});

