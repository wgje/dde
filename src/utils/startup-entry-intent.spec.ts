import { describe, expect, it } from 'vitest';
import {
  hasAndroidWidgetBootstrapFlag,
  normalizeAndroidWidgetBootstrapRequest,
  normalizeStartupEntryIntent,
  resolveAndroidWidgetBootstrapRequest,
  resolveStartupEntryIntent,
  resolveStartupEntryRouteIntent,
} from './startup-entry-intent';

describe('resolveStartupEntryIntent', () => {
  const gateEntryId = '55555555-5555-4555-8555-555555555555';

  it('should return null when no explicit startup entry is present', () => {
    expect(resolveStartupEntryIntent('/projects')).toBeNull();
  });

  it('should parse approved shortcut intents', () => {
    expect(resolveStartupEntryIntent('/projects?entry=shortcut&intent=open-workspace')).toEqual({
      entry: 'shortcut',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      widgetGateEntryId: null,
    });
  });

  it('passes only one canonical Focus target from a widget workspace link', () => {
    const sessionId = 'abcdef09-5555-4555-8555-555555555555';
    const target = 'widgetFocusSessionId=' + sessionId;
    const intent = resolveStartupEntryIntent('/projects?entry=widget&intent=open-workspace&' + target);
    expect(intent?.widgetFocusSessionId).toBe(sessionId);
    expect(normalizeStartupEntryIntent(intent)).toEqual(intent);
    for (const url of [
      '/projects?entry=twa&intent=open-workspace&' + target,
      '/projects?entry=widget&intent=open-focus-tools&' + target,
      '/projects?entry=widget&intent=open-workspace&' + target + '&' + target,
      '/projects?entry=widget&intent=open-workspace&widgetFocusSessionId=' + sessionId.toUpperCase(),
    ]) expect(resolveStartupEntryIntent(url)?.widgetFocusSessionId).toBeUndefined();
  });

  it('should parse explicit twa startup envelopes', () => {
    expect(resolveStartupEntryIntent('/projects?entry=twa&intent=open-workspace')).toEqual({
      entry: 'twa',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      widgetGateEntryId: null,
    });
  });

  it('should preserve Android widget bootstrap source on twa envelopes', () => {
    expect(resolveStartupEntryIntent('/projects?entry=twa&intent=open-workspace&widgetBootstrap=1')).toEqual({
      entry: 'twa',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      androidWidgetBootstrap: true,
      widgetGateEntryId: null,
    });
  });

  it('should preserve an invalid intent so callers can degrade safely', () => {
    expect(resolveStartupEntryIntent('/projects?entry=shortcut&intent=not-real')).toEqual({
      entry: 'shortcut',
      intent: null,
      rawIntent: 'not-real',
      widgetGateEntryId: null,
    });
  });

  it('degrades widget gate mutation intents to read-only navigation for every entry source', () => {
    for (const entry of ['shortcut', 'widget', 'twa'] as const) {
      expect(resolveStartupEntryIntent(
        `/projects?entry=${entry}&intent=mark-gate-read&widgetGateEntryId=${gateEntryId}`,
      )).toEqual({
        entry,
        intent: 'open-focus-tools',
        rawIntent: 'mark-gate-read',
        widgetGateEntryId: null,
      });

      expect(resolveStartupEntryIntent(
        `/projects?entry=${entry}&intent=mark-gate-complete&widgetGateEntryId=${gateEntryId}`,
      )).toEqual({
        entry,
        intent: 'open-focus-tools',
        rawIntent: 'mark-gate-complete',
        widgetGateEntryId: null,
      });
    }
  });

  it('should never attach a widget gate entry id to a non-mutation intent', () => {
    expect(resolveStartupEntryIntent(`/projects?entry=widget&intent=open-workspace&widgetGateEntryId=${gateEntryId}`)).toEqual({
      entry: 'widget',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      widgetGateEntryId: null,
    });
  });

  it('should ignore unknown entry sources', () => {
    expect(resolveStartupEntryIntent('/projects?entry=share&intent=open-workspace')).toBeNull();
  });
});

describe('normalizeStartupEntryIntent', () => {
  const gateEntryId = '55555555-5555-4555-8555-555555555555';

  it('should restore Android widget bootstrap source from persisted startup intent', () => {
    expect(normalizeStartupEntryIntent({
      entry: 'twa',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      androidWidgetBootstrap: true,
      widgetGateEntryId: null,
    })).toEqual({
      entry: 'twa',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      androidWidgetBootstrap: true,
      widgetGateEntryId: null,
    });
  });

  it('should only restore Android widget bootstrap source for twa startup intents', () => {
    expect(normalizeStartupEntryIntent({
      entry: 'shortcut',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      androidWidgetBootstrap: true,
      widgetGateEntryId: null,
    })).toEqual({
      entry: 'shortcut',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      widgetGateEntryId: null,
    });
  });

  it('normalizes persisted legacy widget gate mutation intents to read-only navigation', () => {
    expect(normalizeStartupEntryIntent({
      entry: 'widget',
      intent: 'mark-gate-complete',
      rawIntent: 'mark-gate-complete',
      widgetGateEntryId: gateEntryId,
    })).toEqual({
      entry: 'widget',
      intent: 'open-focus-tools',
      rawIntent: 'mark-gate-complete',
      widgetGateEntryId: null,
    });

    expect(normalizeStartupEntryIntent({
      entry: 'widget',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      widgetGateEntryId: gateEntryId,
    })).toEqual({
      entry: 'widget',
      intent: 'open-workspace',
      rawIntent: 'open-workspace',
      widgetGateEntryId: null,
    });
  });
});

describe('resolveStartupEntryRouteIntent', () => {
  it('should preserve explicit startup deep links', () => {
    expect(resolveStartupEntryRouteIntent('/projects/p-1/task/t-9?entry=shortcut&intent=open-focus-tools')).toEqual({
      kind: 'task',
      projectId: 'p-1',
      taskId: 't-9',
    });
  });

  it('should still resolve workspace routes when no project context exists', () => {
    expect(resolveStartupEntryRouteIntent('/projects?entry=shortcut&intent=open-focus-tools')).toEqual({
      kind: 'projects',
      projectId: null,
      taskId: null,
    });
  });
});

describe('resolveAndroidWidgetBootstrapRequest', () => {
  it('should parse a valid Android widget bootstrap envelope', () => {
    expect(resolveAndroidWidgetBootstrapRequest(
      '/projects?entry=twa&intent=open-workspace&widgetBootstrap=1'
      + '&widgetBootstrapReturnUri=nanoflow-widget%3A%2F%2Fbootstrap'
      + '&widgetInstallationId=11111111-1111-4111-8111-111111111111'
      + '&widgetDeviceId=22222222-2222-4222-8222-222222222222'
      + '&widgetDeviceSecret=super-secret-device-key'
      + '&widgetClientVersion=android-widget%2F0.1.0'
      + '&widgetInstanceId=33333333-3333-4333-8333-333333333333'
      + '&widgetHostInstanceId=42'
      + '&widgetSizeBucket=4x2'
      + '&widgetBootstrapNonce=44444444-4444-4444-8444-444444444444'
      + '&widgetPendingPushToken=fcm-token',
    )).toEqual({
      callbackUri: 'nanoflow-widget://bootstrap',
      installationId: '11111111-1111-4111-8111-111111111111',
      deviceId: '22222222-2222-4222-8222-222222222222',
      deviceSecret: 'super-secret-device-key',
      clientVersion: 'android-widget/0.1.0',
      instanceId: '33333333-3333-4333-8333-333333333333',
      hostInstanceId: '42',
      sizeBucket: '4x2',
      bootstrapNonce: '44444444-4444-4444-8444-444444444444',
      pendingPushToken: 'fcm-token',
    });
  });

  it('should reject malformed bootstrap callback targets', () => {
    expect(resolveAndroidWidgetBootstrapRequest(
      '/projects?entry=twa&intent=open-workspace&widgetBootstrap=1'
      + '&widgetBootstrapReturnUri=https%3A%2F%2Fevil.invalid%2Fcallback'
      + '&widgetInstallationId=11111111-1111-4111-8111-111111111111'
      + '&widgetDeviceId=22222222-2222-4222-8222-222222222222'
      + '&widgetDeviceSecret=super-secret-device-key'
      + '&widgetInstanceId=33333333-3333-4333-8333-333333333333'
      + '&widgetHostInstanceId=42'
      + '&widgetSizeBucket=4x2'
      + '&widgetBootstrapNonce=44444444-4444-4444-8444-444444444444',
    )).toBeNull();
  });
});

describe('hasAndroidWidgetBootstrapFlag', () => {
  it('should detect Android widget bootstrap markers', () => {
    expect(hasAndroidWidgetBootstrapFlag('/projects?entry=twa&widgetBootstrap=1')).toBe(true);
    expect(hasAndroidWidgetBootstrapFlag('/projects?entry=twa')).toBe(false);
    expect(hasAndroidWidgetBootstrapFlag(
      '/projects?entry=twa&widgetBootstrap=1&widgetBootstrap=0',
    )).toBe(true);
    expect(hasAndroidWidgetBootstrapFlag(
      '/projects?entry=twa&widgetBootstrap=0&widgetBootstrap=1',
    )).toBe(true);
    expect(hasAndroidWidgetBootstrapFlag(
      '/projects?entry=twa&widgetBootstrap=0&widgetBootstrap=0',
    )).toBe(false);
    expect(hasAndroidWidgetBootstrapFlag(
      'https://nanoflow.test/?entry=twa&widgetBootstrap=1#/projects?entry=twa&widgetBootstrap=0',
    )).toBe(false);
    expect(hasAndroidWidgetBootstrapFlag(
      'https://nanoflow.test/?entry=twa&widgetBootstrap=1#/projects',
    )).toBe(true);
  });
});

describe('normalizeAndroidWidgetBootstrapRequest', () => {
  it('should restore a persisted Android bootstrap request', () => {
    expect(normalizeAndroidWidgetBootstrapRequest({
      callbackUri: 'nanoflow-widget://bootstrap',
      installationId: '11111111-1111-4111-8111-111111111111',
      deviceId: '22222222-2222-4222-8222-222222222222',
      deviceSecret: 'super-secret-device-key',
      clientVersion: null,
      instanceId: '33333333-3333-4333-8333-333333333333',
      hostInstanceId: '42',
      sizeBucket: '4x2',
      bootstrapNonce: '44444444-4444-4444-8444-444444444444',
      pendingPushToken: 'fcm-token',
    })).toEqual({
      callbackUri: 'nanoflow-widget://bootstrap',
      clientVersion: null,
      installationId: '11111111-1111-4111-8111-111111111111',
      deviceId: '22222222-2222-4222-8222-222222222222',
      deviceSecret: 'super-secret-device-key',
      instanceId: '33333333-3333-4333-8333-333333333333',
      hostInstanceId: '42',
      sizeBucket: '4x2',
      bootstrapNonce: '44444444-4444-4444-8444-444444444444',
      pendingPushToken: 'fcm-token',
    });
  });
});


describe('Android widget bootstrap ticket envelope', () => {
  const ticketId = '66666666-6666-4666-8666-666666666666';
  const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ticket = `v1.${'a'.repeat(16)}.${'b'.repeat(48)}`;

  function ticketRoute(overrides: Record<string, string | null> = {}): string {
    const params = new URLSearchParams({
      entry: 'twa',
      intent: 'open-workspace',
      widgetBootstrap: '1',
      widgetBootstrapReturnUri: 'nanoflow-widget://bootstrap',
      widgetInstallationId: '11111111-1111-4111-8111-111111111111',
      widgetDeviceId: '22222222-2222-4222-8222-222222222222',
      widgetClientVersion: 'android-widget/0.1.3',
      widgetInstanceId: '33333333-3333-4333-8333-333333333333',
      widgetHostInstanceId: '42',
      widgetSizeBucket: '4x2',
      widgetBootstrapNonce: '44444444-4444-4444-8444-444444444444',
      widgetBootstrapPhase: 'register',
      widgetOriginOwnerUserId: ownerId,
      widgetBootstrapTicket: ticket,
      widgetBootstrapTicketId: ticketId,
    });
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) params.delete(key);
      else params.set(key, value);
    }
    return `/projects?${params.toString()}`;
  }

  function fullUrlRoute(hashPrefix: '#/' | '#!/'): string {
    const route = ticketRoute();
    return `https://nanoflow.pages.dev/?ts=cache-bust&ngsw-bypass=${hashPrefix}${route.slice(1)}`;
  }

  it('parses a ticket request without any raw device secret or push token', () => {
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute())).toEqual({
      callbackUri: 'nanoflow-widget://bootstrap',
      installationId: '11111111-1111-4111-8111-111111111111',
      deviceId: '22222222-2222-4222-8222-222222222222',
      deviceSecret: null,
      clientVersion: 'android-widget/0.1.3',
      instanceId: '33333333-3333-4333-8333-333333333333',
      hostInstanceId: '42',
      sizeBucket: '4x2',
      bootstrapNonce: '44444444-4444-4444-8444-444444444444',
      pendingPushToken: null,
      originOwnerUserId: ownerId,
      bootstrapPhase: 'register',
      bootstrapTicket: ticket,
      bootstrapTicketId: ticketId,
    });
  });

  it('round trips a native action deadline through persisted ticket recognition', () => {
    const request = resolveAndroidWidgetBootstrapRequest(ticketRoute({ widgetBootstrapActionExpiresAtMs: '1798246000000' }));
    expect(request?.bootstrapActionExpiresAtMs).toBe(1798246000000);
    expect(normalizeAndroidWidgetBootstrapRequest(JSON.parse(JSON.stringify(request)))).toEqual(request);
    for (const invalid of ['0', '1e12', '-10', '9999999999999999']) {
      expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({ widgetBootstrapActionExpiresAtMs: invalid }))).toBeNull();
    }
    expect(resolveAndroidWidgetBootstrapRequest(
      ticketRoute({ widgetBootstrapActionExpiresAtMs: '1798246000000' }) + '&widgetBootstrapActionExpiresAtMs=1798246000001',
    )).toBeNull();
  });

  it('allows owner-context without a pinned owner', () => {
    const request = resolveAndroidWidgetBootstrapRequest(ticketRoute({
      widgetBootstrapPhase: 'owner-context',
      widgetOriginOwnerUserId: null,
    }));
    expect(request?.bootstrapPhase).toBe('owner-context');
    expect(request?.originOwnerUserId).toBeUndefined();
    expect(request?.bootstrapTicket).toBe(ticket);
  });

  it('rejects mixed ticket plus secret or push token', () => {
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({ widgetDeviceSecret: 'legacy-secret' }))).toBeNull();
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({ widgetPendingPushToken: 'push-token' }))).toBeNull();
  });

  it('rejects incomplete, malformed, and duplicate ticket fields', () => {
    expect(resolveAndroidWidgetBootstrapRequest(`${ticketRoute()}&widgetBootstrap=0`)).toBeNull();
    expect(resolveAndroidWidgetBootstrapRequest(`${ticketRoute()}&widgetBootstrap=1`)).toBeNull();
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({ widgetBootstrapTicketId: null }))).toBeNull();
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({ widgetBootstrapTicket: null }))).toBeNull();
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({ widgetBootstrapPhase: null }))).toBeNull();
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({ widgetBootstrapTicketId: 'ABCDEF12-3456-4789-8ABC-DEF123456789' }))).toBeNull();
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({ widgetDeviceId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' }))).toBeNull();
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({ widgetBootstrapTicket: 'v1.bad.bad' }))).toBeNull();
    expect(resolveAndroidWidgetBootstrapRequest(`${ticketRoute()}&widgetBootstrapTicket=${encodeURIComponent(ticket)}`)).toBeNull();
  });

  it('reads bootstrap params from a full URL hash without treating top-level cache params as the route query', () => {
    for (const hashPrefix of ['#/', '#!/'] as const) {
      const route = fullUrlRoute(hashPrefix);
      expect(resolveStartupEntryIntent(route)?.androidWidgetBootstrap).toBe(true);
      expect(resolveAndroidWidgetBootstrapRequest(route)).toMatchObject({
        installationId: '11111111-1111-4111-8111-111111111111',
        bootstrapPhase: 'register',
        originOwnerUserId: ownerId,
        bootstrapTicket: ticket,
      });
    }
  });

  it('accepts the legacy widgetOwnerUserId input for register bootstrap', () => {
    const request = resolveAndroidWidgetBootstrapRequest(ticketRoute({
      widgetOriginOwnerUserId: null,
      widgetOwnerUserId: ownerId,
    }));

    expect(request?.bootstrapPhase).toBe('register');
    expect(request?.originOwnerUserId).toBe(ownerId);
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({
      widgetOwnerUserId: ownerId,
    }))?.originOwnerUserId).toBe(ownerId);
  });

  it('rejects conflicting canonical and legacy owner parameters', () => {
    expect(resolveAndroidWidgetBootstrapRequest(ticketRoute({
      widgetOwnerUserId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    }))).toBeNull();
  });

  it('rejects duplicate legacy owner parameters', () => {
    const route = `${ticketRoute({ widgetOriginOwnerUserId: null })}&widgetOwnerUserId=${ownerId}&widgetOwnerUserId=${ownerId}`;
    expect(resolveAndroidWidgetBootstrapRequest(route)).toBeNull();
  });

  it('normalizes the persisted ticket request without changing its identity', () => {
    const request = resolveAndroidWidgetBootstrapRequest(ticketRoute());
    expect(normalizeAndroidWidgetBootstrapRequest({ ...request })).toEqual(request);
    expect(normalizeAndroidWidgetBootstrapRequest({
      ...request,
      deviceSecret: 'legacy-secret',
    })).toBeNull();
  });
});
