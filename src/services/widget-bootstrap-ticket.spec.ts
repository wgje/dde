// @vitest-environment node
import '@angular/compiler';
import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { SupabaseClientService } from './supabase-client.service';
import { WidgetBindingOutboxStore } from './widget-binding-outbox.store';
import { WidgetBindingService } from './widget-binding.service';
import type { AndroidWidgetBootstrapRequest } from '../utils/startup-entry-intent';

const OWNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INSTALLATION_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = '33333333-3333-4333-8333-333333333333';
const INSTANCE_B = '55555555-5555-4555-8555-555555555555';
const BOOTSTRAP_NONCE = '44444444-4444-4444-8444-444444444444';
const TICKET_ID = '66666666-6666-4666-8666-666666666666';
const TICKET = `v1.${'a'.repeat(16)}.${'b'.repeat(48)}`;

const contextRequest: AndroidWidgetBootstrapRequest = {
  callbackUri: 'nanoflow-widget://bootstrap',
  installationId: INSTALLATION_ID,
  deviceId: DEVICE_ID,
  deviceSecret: null,
  clientVersion: 'android-widget/0.1.3',
  instanceId: INSTANCE_A,
  hostInstanceId: '42',
  sizeBucket: '4x2',
  bootstrapNonce: BOOTSTRAP_NONCE,
  pendingPushToken: null,
  bootstrapPhase: 'owner-context',
  bootstrapTicket: TICKET,
  bootstrapTicketId: TICKET_ID,
};

const registerRequest: AndroidWidgetBootstrapRequest = {
  ...contextRequest,
  bootstrapPhase: 'register',
  originOwnerUserId: OWNER_A,
};

interface InvokeCall {
  name: string;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

function contextResponse(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    protocolVersion: 3,
    phase: 'owner-context',
    ticketId: TICKET_ID,
    ownerUserId: OWNER_A,
    deviceId: DEVICE_ID,
    installationId: INSTALLATION_ID,
    hostInstanceId: '42',
    bootstrapNonce: BOOTSTRAP_NONCE,
    instanceId: INSTANCE_B,
    ...overrides,
  };
}

function registerResponse(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    protocolVersion: 3,
    phase: 'register',
    ticketId: TICKET_ID,
    ownerUserId: OWNER_A,
    deviceId: DEVICE_ID,
    installationId: INSTALLATION_ID,
    hostInstanceId: '42',
    bootstrapNonce: BOOTSTRAP_NONCE,
    instance: { id: INSTANCE_A },
    bindingGeneration: 4,
    expiresAt: '2030-01-01T00:00:00.000Z',
    widgetToken: 'synthetic-ticket-widget-token',
    ...overrides,
  };
}

function buildService(options: {
  owner?: string;
  ownerState?: { current: string | null };
  ticketResponse?: (body: Record<string, unknown>) => { data: unknown; error: { message?: string } | null };
  onInvoke?: (call: InvokeCall) => void;
} = {}) {
  const owner = options.owner ?? OWNER_A;
  const ownerState = options.ownerState ?? { current: owner };
  const invoke = vi.fn(async (name: string, request: { body: Record<string, unknown>; headers?: Record<string, string> }) => {
    options.onInvoke?.({ name, body: request.body, headers: request.headers });
    if (name === 'widget-bootstrap-ticket') {
      return options.ticketResponse?.(request.body)
        ?? { data: contextResponse(), error: null };
    }
    if (request.body.action === 'resolve-instance') {
      return { data: contextResponse(), error: null };
    }
    return {
      data: {
        deviceId: DEVICE_ID,
        bindingGeneration: 4,
        expiresAt: '2030-01-01T00:00:00.000Z',
        widgetToken: 'synthetic-legacy-widget-token',
        instance: { id: INSTANCE_A },
      },
      error: null,
    };
  });
  const client = {
    functions: { invoke },
    auth: {
      getSession: async () => ({
        data: { session: { access_token: 'synthetic-access-token', user: { id: ownerState.current } } },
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
    logger,
    ownerState,
  };
}

describe('one-time Android widget bootstrap ticket client', () => {
  it('redeems owner context through the ticket endpoint only and returns no widget token', async () => {
    const { service, invoke } = buildService();
    const result = await service.completeAndroidBootstrap(contextRequest);

    expect(result.ok).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]?.[0]).toBe('widget-bootstrap-ticket');
    expect(invoke.mock.calls[0]?.[1]).toEqual({
      body: { action: 'redeem', ticketId: TICKET_ID, ticket: TICKET },
      headers: { Authorization: 'Bearer synthetic-access-token' },
      signal: expect.any(AbortSignal),
    });
    if (!result.ok) throw new Error('expected ticket context success');
    if (result.value.bootstrapPhase !== 'owner-context') throw new Error('expected context callback');
    expect(result.value.bootstrapPhase).toBe('owner-context');
    expect(result.value.ownerUserId).toBe(OWNER_A);
    expect(result.value.protocolVersion).toBe(3);
    expect(result.value.ticketId).toBe(TICKET_ID);
    expect('widgetToken' in result.value).toBe(false);
    const params = new URL(result.value.callbackUrl).searchParams;
    expect(params.get('widgetBootstrapPhase')).toBe('owner-context');
    expect(params.get('widgetOwnerUserId')).toBe(OWNER_A);
    expect(params.get('widgetInstanceId')).toBe(INSTANCE_B);
    expect(params.get('widgetToken')).toBeNull();
  });

  it('redeems final register through the ticket endpoint and preserves the pinned owner', async () => {
    const { service, invoke } = buildService({
      ticketResponse: () => ({ data: registerResponse(), error: null }),
    });
    const result = await service.completeAndroidBootstrap(registerRequest);

    expect(result.ok).toBe(true);
    expect(invoke.mock.calls[0]?.[0]).toBe('widget-bootstrap-ticket');
    expect(invoke.mock.calls[0]?.[1].body).toEqual({
      action: 'redeem',
      ticketId: TICKET_ID,
      ticket: TICKET,
    });
    expect(invoke.mock.calls[0]?.[1].body).not.toHaveProperty('deviceSecret');
    expect(invoke.mock.calls[0]?.[1].body).not.toHaveProperty('pushToken');
    if (!result.ok) throw new Error('expected ticket register success');
    if (result.value.bootstrapPhase !== 'register') throw new Error('expected register callback');
    expect(result.value.bootstrapPhase).toBe('register');
    expect(result.value.ownerUserId).toBe(OWNER_A);
    expect(result.value.widgetToken).toBe('synthetic-ticket-widget-token');
    const params = new URL(result.value.callbackUrl).searchParams;
    expect(params.get('widgetBootstrapPhase')).toBe('register');
    expect(params.get('widgetOwnerUserId')).toBe(OWNER_A);
    expect(params.get('widgetToken')).toBe('synthetic-ticket-widget-token');
  });

  it('rejects every mismatched response tuple without accepting a partial result', async () => {
    const mutations: Array<[string, Record<string, unknown>]> = [
      ['protocol', { protocolVersion: 2 }],
      ['owner', { ownerUserId: OWNER_B }],
      ['ticket', { ticketId: '77777777-7777-4777-8777-777777777777' }],
      ['nonce', { bootstrapNonce: '88888888-8888-4888-8888-888888888888' }],
      ['device', { deviceId: '99999999-9999-4999-8999-999999999999' }],
      ['installation', { installationId: '99999999-9999-4999-8999-999999999999' }],
      ['host', { hostInstanceId: '43' }],
      ['phase', { phase: 'register' }],
      ['instance-case', { instanceId: 'ABCDEF12-3456-4789-8ABC-DEF123456789' }],
    ];
    for (const [name, mutation] of mutations) {
      const { service, invoke } = buildService({
        ticketResponse: () => ({ data: contextResponse(mutation), error: null }),
      });
      const result = await service.completeAndroidBootstrap(contextRequest);
      expect(result.ok, name).toBe(false);
      expect(invoke, name).toHaveBeenCalledTimes(1);
    }
  });

  it('accepts the authenticated owner context returning the same prior instance id', async () => {
    const { service } = buildService({
      ticketResponse: () => ({ data: contextResponse({ instanceId: INSTANCE_A }), error: null }),
    });
    const result = await service.completeAndroidBootstrap(contextRequest);
    if (!result.ok) throw new Error('expected same-instance owner context success');
    if (result.value.bootstrapPhase !== 'owner-context') throw new Error('expected owner context callback');
    expect(result.value.instanceId).toBe(INSTANCE_A);
    expect(new URL(result.value.callbackUrl).searchParams.get('widgetInstanceId')).toBe(INSTANCE_A);
  });

  it('rejects a register response whose instance is outside the captured scope', async () => {
    const { service } = buildService({
      ticketResponse: () => ({ data: registerResponse({ instance: { id: INSTANCE_B } }), error: null }),
    });
    const result = await service.completeAndroidBootstrap(registerRequest);
    expect(result.ok).toBe(false);
  });

  it('rejects a context response that leaks a widget token', async () => {
    const { service } = buildService({
      ticketResponse: () => ({ data: contextResponse({ widgetToken: 'unexpected' }), error: null }),
    });
    const result = await service.completeAndroidBootstrap(contextRequest);
    expect(result.ok).toBe(false);
  });

  it('rejects mixed, incomplete, or malformed ticket requests before any invoke', async () => {
    const invalid: AndroidWidgetBootstrapRequest[] = [
      { ...registerRequest, deviceSecret: 'legacy-secret' },
      { ...registerRequest, pendingPushToken: 'push-token' },
      { ...registerRequest, bootstrapTicketId: undefined },
      { ...registerRequest, bootstrapTicket: undefined },
      { ...registerRequest, bootstrapPhase: undefined },
      { ...registerRequest, bootstrapTicketId: 'ABCDEF12-3456-4789-8ABC-DEF123456789' },
      { ...registerRequest, originOwnerUserId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
    ];
    for (const request of invalid) {
      const { service, invoke } = buildService();
      const result = await service.completeAndroidBootstrap(request);
      expect(result.ok).toBe(false);
      expect(invoke).not.toHaveBeenCalled();
    }
  });

  it('requires the final register owner pin before invoking the ticket endpoint', async () => {
    const { service, invoke } = buildService();
    const result = await service.completeAndroidBootstrap({
      ...registerRequest,
      originOwnerUserId: undefined,
    });
    expect(result.ok).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('rejects a ticket result when the app owner changes during redemption', async () => {
    const ownerState: { current: string | null } = { current: OWNER_A };
    const { service } = buildService({
      ownerState,
      onInvoke: () => { ownerState.current = OWNER_B; },
      ticketResponse: () => ({ data: registerResponse(), error: null }),
    });
    const result = await service.completeAndroidBootstrap(registerRequest);
    expect(result.ok).toBe(false);
  });

  it('does not fall back to the legacy register endpoint when ticket redemption fails', async () => {
    const { service, invoke } = buildService({
      ticketResponse: () => ({ data: null, error: { message: 'ticket rejected' } }),
    });
    const result = await service.completeAndroidBootstrap(registerRequest);
    expect(result.ok).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]?.[0]).toBe('widget-bootstrap-ticket');
  });

  it('keeps legacy device-secret requests on widget-register', async () => {
    const { service, invoke } = buildService();
    const result = await service.completeAndroidBootstrap({
      ...registerRequest,
      deviceSecret: 'legacy-device-secret',
      bootstrapTicket: undefined,
      bootstrapTicketId: undefined,
    });
    expect(result.ok).toBe(true);
    expect(invoke.mock.calls[0]?.[0]).toBe('widget-register');
    expect(invoke.mock.calls[0]?.[1].body).toEqual(expect.objectContaining({ action: 'register' }));
  });
});
