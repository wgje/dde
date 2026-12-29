type RequestHandler = (request: Request) => Response | Promise<Response>;

const ownerId = '00000000-0000-4000-8000-000000000001';
const deviceId = '00000000-0000-4000-8000-000000000002';
const projectId = '00000000-0000-4000-8000-000000000004';
const webhookSecret = 'local-widget-notify-provider-retry-fixture';

async function signedRequest(eventId: string, payload: unknown): Promise<Request> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(webhookSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const body = JSON.stringify(payload);
  const timestamp = new Date().toISOString();
  const signature = new Uint8Array(await crypto.subtle.sign(
    'HMAC', key, encoder.encode(`${eventId}.${timestamp}.${body}`),
  ));
  return new Request('https://widget-fixture.invalid/widget-notify', {
    method: 'POST',
    body,
    headers: {
      'x-widget-webhook-event-id': eventId,
      'x-widget-webhook-timestamp': timestamp,
      'x-widget-webhook-signature': Array.from(signature, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    },
  });
}

Deno.test('widget-notify keeps transient OAuth failure retryable for the same webhook id', async () => {
  const keyPair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const keyBytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  const keyBase64 = btoa(Array.from(keyBytes, (byte) => String.fromCharCode(byte)).join(''));
  const privateKeyLabel = ['PRIVATE', 'KEY'].join(' ');
  const privateKeyHeader = ['-----BEGIN', `${privateKeyLabel}-----`].join(' ');
  const privateKeyFooter = ['-----END', `${privateKeyLabel}-----`].join(' ');
  const env = {
    SUPABASE_URL: 'https://supabase-fixture.invalid',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-role',
    WIDGET_NOTIFY_WEBHOOK_SECRET: webhookSecret,
    FCM_PROJECT_ID: 'widget-fixture',
    FCM_CLIENT_EMAIL: 'widget-fixture@example.invalid',
    FCM_PRIVATE_KEY: [privateKeyHeader, keyBase64, privateKeyFooter].join('\n'),
  };
  const originalEnv = Object.keys(env).map((name) => [name, Deno.env.get(name)] as const);
  const originalServe = Deno.serve;
  const originalFetch = globalThis.fetch;
  const receipts = new Map<string, { webhook_id: string; last_status: string; updated_at: string; accepted_device_bindings?: string[] }>();
  let oauthUnavailable = true;
  let projectOwner = ownerId;
  let blockFirstFanout: (() => Promise<Response>) | undefined;
  let fcmUnavailable = false;
  let fcmInvalidToken = false;
  let cleanupFails = false;
  let secondDeviceEnabled = false;
  let firstBindingGeneration = 3;
  let failSecondDeviceOnce = false;
  let returnFcm401ForInitialToken = false;
  let oauthRequests = 0;
  const fcmBearerTokens: string[] = [];
  const cleanupRequests: number[] = [];
  let throttleRow: Record<string, unknown> | null = null;
  const notifications: number[] = [];
  const fcmAttempts: number[] = [];
  const notificationCount = (): number => notifications.length;
  const fcmAttemptCount = (): number => fcmAttempts.length;

  const routes: Record<string, (request: Request, url: URL) => Response | Promise<Response>> = {
    '/rest/v1/app_config': (_request, url) => Response.json({
      value: url.searchParams.get('key') === 'eq.widget_capabilities' ? { pushAllowed: true } : {},
    }),
    '/rest/v1/projects': () => Response.json([{ owner_id: projectOwner }]),
    '/rest/v1/rpc/list_widget_notify_devices': () => Response.json([
      {
        id: deviceId,
        binding_generation: firstBindingGeneration,
        installation_id: 'fixture-installation',
        expires_at: '2099-01-01T00:00:00Z',
        push_token: 'fixture-device-token',
      },
      ...(secondDeviceEnabled ? [{
        id: '00000000-0000-4000-8000-000000000003',
        binding_generation: 3,
        installation_id: 'fixture-installation-2',
        expires_at: '2099-01-01T00:00:00Z',
        push_token: 'fixture-device-token-2',
      }] : []),
    ]),
    '/rest/v1/rpc/consume_widget_rate_limit': () => Response.json([{ allowed: true, retry_after_seconds: 0 }]),
    '/rest/v1/rpc/clear_widget_push_tokens_if_current': () => {
      cleanupRequests.push(1);
      return cleanupFails
        ? new Response('{}', { status: 503 })
        : Response.json(1);
    },
    '/rest/v1/widget_notify_events': async (request, url) => {
      if (request.method === 'POST') {
        const data = await request.json();
        if (receipts.has(data.webhook_id)) {
          return Response.json({ code: '23505', message: 'duplicate' }, { status: 409 });
        }
        const now = new Date().toISOString();
        receipts.set(data.webhook_id, { webhook_id: data.webhook_id, last_status: data.last_status, updated_at: now });
        return Response.json(receipts.get(data.webhook_id), { status: 201 });
      }
      const id = url.searchParams.get('webhook_id')?.slice(3) ?? '';
      const existing = receipts.get(id) ?? null;
      if (request.method === 'PATCH') {
        const patch = await request.json();
        if (existing && url.searchParams.get('last_status') === `eq.${existing.last_status}`
          && url.searchParams.get('updated_at') === `eq.${existing.updated_at}`) {
          const updated = { ...existing, ...patch, webhook_id: id };
          receipts.set(id, updated);
          return Response.json(updated);
        }
        if (existing && url.searchParams.get('last_status') === null) {
          receipts.set(id, { ...existing, ...patch, webhook_id: id });
          return new Response(null, { status: 204 });
        }
        return Response.json(null);
      }
      return Response.json(existing);
    },
    '/rest/v1/widget_notify_throttle': async (request, url) => {
      if (request.method === 'POST') {
        const row = await request.json();
        if (throttleRow) return Response.json({ code: '23505', message: 'duplicate' }, { status: 409 });
        throttleRow = { ...row, updated_at: row.updated_at ?? new Date().toISOString() };
        return Response.json([{ user_id: row.user_id }]);
      }
      if (request.method === 'PATCH') {
        const patch = await request.json();
        if (!throttleRow) return new Response(null, { status: 204 });
        const expectedEvent = url.searchParams.get('last_event_id')?.slice(3);
        const expectedUpdatedAt = url.searchParams.get('updated_at')?.slice(3);
        const expectedClaim = url.searchParams.get('last_notified_at')?.slice(3);
        if (expectedClaim && throttleRow.last_notified_at !== expectedClaim) {
          return new Response(null, { status: 204 });
        }
        if (expectedEvent && throttleRow.last_event_id !== expectedEvent) {
          return url.searchParams.has('select') ? Response.json([]) : new Response(null, { status: 204 });
        }
        if (expectedUpdatedAt && throttleRow.updated_at !== expectedUpdatedAt) {
          return url.searchParams.has('select') ? Response.json([]) : new Response(null, { status: 204 });
        }
        throttleRow = { ...throttleRow, ...patch };
        return url.searchParams.has('select')
          ? Response.json([{ user_id: ownerId }])
          : new Response(null, { status: 204 });
      }
      if (request.method === 'DELETE') {
        const expectedClaim = url.searchParams.get('last_notified_at')?.slice(3);
        if (expectedClaim && throttleRow?.last_notified_at !== expectedClaim) return new Response(null, { status: 204 });
        throttleRow = null;
        return new Response(null, { status: 204 });
      }
      return Response.json(throttleRow ? [throttleRow] : []);
    },
  };

  const originalTimeout = AbortSignal.timeout;
  let providerDeadline: AbortController | undefined;
  try {
    AbortSignal.timeout = (ms) => providerDeadline && ms > 15_000 && ms <= 20_000
      ? providerDeadline.signal
      : originalTimeout(ms);
    for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.href === 'https://oauth2.googleapis.com/token') {
        if (oauthUnavailable) return new Response('temporary provider failure', { status: 503 });
        oauthRequests++;
        return Response.json({
          access_token: oauthRequests === 1 ? 'fixture-access' : 'fixture-access-refreshed',
          expires_in: 3600,
        });
      }
      if (url.href === 'https://fcm.googleapis.com/v1/projects/widget-fixture/messages:send') {
        if (providerDeadline) {
          if (!init || !('signal' in init) || init.signal !== providerDeadline.signal) {
            throw new Error('Missing provider deadline');
          }
          providerDeadline.abort(new DOMException('Synthetic provider timeout', 'TimeoutError'));
          request.signal.throwIfAborted();
        }
        if (blockFirstFanout) {
          const block = blockFirstFanout;
          blockFirstFanout = undefined;
          return await block();
        }
        fcmAttempts.push(1);
        const authorization = request.headers.get('authorization') ?? '';
        fcmBearerTokens.push(authorization);
        if (returnFcm401ForInitialToken && authorization === 'Bearer fixture-access') {
          return Response.json({ error: { status: 'UNAUTHENTICATED' } }, { status: 401 });
        }
        const outgoing = await request.clone().json();
        if (failSecondDeviceOnce && outgoing?.message?.token === 'fixture-device-token-2') {
          failSecondDeviceOnce = false;
          return Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503 });
        }
        if (fcmUnavailable) return Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503 });
        if (fcmInvalidToken) {
          return Response.json({
            error: {
              status: 'INVALID_ARGUMENT',
              details: [{
                '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
                errorCode: 'INVALID_ARGUMENT',
              }],
            },
          }, { status: 400 });
        }
        notifications.push(1);
        return Response.json({ name: 'fixture-message' });
      }
      const route = routes[url.pathname];
      if (url.origin === env.SUPABASE_URL && route) return route(request, url);
      throw new Error(`Unexpected fixture request: ${request.method} ${url.href}`);
    };

    const captured: { handler?: RequestHandler } = {};
    Deno.serve = ((handler: RequestHandler) => { captured.handler = handler; }) as unknown as typeof Deno.serve;
    await import('./index.ts');
    const handler = captured.handler;
    if (!handler) throw new Error('Widget notify handler was not registered');
    const task = { project_id: projectId };
    const payload = { type: 'UPDATE', table: 'tasks', schema: 'public', record: task, old_record: task,
      widget_focus_changed: false };

    const first = await handler(await signedRequest('provider-retry', payload));
    const firstBody = await first.json();
    if (first.status !== 503 || first.headers.get('Retry-After') !== '15') {
      throw new Error(`Expected retryable 503, got ${first.status}`);
    }
    if (firstBody.retryable !== true || receipts.get('provider-retry')?.last_status !== 'provider-unavailable') {
      throw new Error('Transient OAuth failure was not recorded as retryable');
    }
    if (notificationCount() !== 0) throw new Error('FCM must not be called after OAuth failure');

    oauthUnavailable = false;
    const second = await handler(await signedRequest('provider-retry', payload));
    const secondBody = await second.json();
    if (second.status !== 202 || secondBody.status !== 'accepted') {
      throw new Error(`Expected reclaimed webhook to succeed, got ${second.status}`);
    }
    if (receipts.get('provider-retry')?.last_status !== 'accepted-fanout' || notificationCount() !== 1) {
      throw new Error('Reclaimed webhook did not complete exactly one fanout');
    }

    fcmUnavailable = true;
    const focusSessionId = '00000000-0000-4000-8000-000000000003';
    const focusPayload = {
      type: 'INSERT',
      table: 'focus_sessions',
      schema: 'public',
      record: {
        id: focusSessionId,
        user_id: ownerId,
        started_at: '2026-12-27T10:00:00.000Z',
        ended_at: null,
        updated_at: '2026-12-27T10:00:00.000Z',
      },
      old_record: null,
      widget_focus_changed: true,
    };
    const failedFanout = await handler(await signedRequest('fanout-retry', focusPayload));
    const failedFanoutBody = await failedFanout.json();
    if (failedFanout.status !== 503 || failedFanout.headers.get('Retry-After') !== '15') {
      throw new Error(`Expected retryable fanout 503, got ${failedFanout.status}`);
    }
    if (failedFanoutBody.retryable !== true
      || receipts.get('fanout-retry')?.last_status !== 'provider-unavailable') {
      throw new Error('FCM provider failure was not recorded as retryable');
    }
    if (fcmAttemptCount() !== 2 || notificationCount() !== 1) {
      throw new Error('Failed FCM delivery must not be counted as a notification');
    }

    fcmUnavailable = false;
    const retriedFanout = await handler(await signedRequest('fanout-retry', focusPayload));
    const retriedFanoutBody = await retriedFanout.json();
    if (retriedFanout.status !== 202 || retriedFanoutBody.status !== 'accepted') {
      throw new Error(`Expected reclaimed fanout to succeed, got ${retriedFanout.status}`);
    }
    if (receipts.get('fanout-retry')?.last_status !== 'accepted-fanout' || notificationCount() !== 2) {
      throw new Error('Reclaimed fanout did not complete exactly one delivery');
    }

    fcmInvalidToken = true;
    cleanupFails = true;
    const cleanupFailure = await handler(await signedRequest('token-cleanup-failure', focusPayload));
    const cleanupFailureBody = await cleanupFailure.json();
    if (cleanupFailure.status !== 202 || cleanupFailureBody.retryable !== false
      || cleanupFailureBody.cleanupFailed !== true || cleanupFailureBody.invalidatedTokenCount !== 0) {
      throw new Error('Token cleanup failure was not surfaced safely');
    }
    if (receipts.get('token-cleanup-failure')?.last_status !== 'fanout-failed'
      || cleanupRequests.length !== 1) {
      throw new Error('Invalid token cleanup failure was not recorded');
    }

    fcmInvalidToken = false;
    cleanupFails = false;
    secondDeviceEnabled = true;
    failSecondDeviceOnce = true;
    const beforePartial = notificationCount();
    const durableFocus = { ...focusPayload, durable_dispatch: true };
    const partial = await handler(await signedRequest('partial-fanout', durableFocus));
    const partialBody = await partial.json();
    if (partial.status !== 503 || partialBody.retryable !== true
      || partialBody.successCount !== 1 || partialBody.failureCount !== 1
      || receipts.get('partial-fanout')?.last_status !== 'provider-unavailable'
      || notificationCount() !== beforePartial + 1) {
      throw new Error('Partial retryable fanout was not preserved for retry');
    }
    const attemptsAfterPartial = fcmAttemptCount();
    const partialRetry = await handler(await signedRequest('partial-fanout', durableFocus));
    const partialRetryBody = await partialRetry.json();
    if (partialRetry.status !== 202 || partialRetryBody.status !== 'accepted'
      || partialRetryBody.successCount !== 2 || partialRetryBody.failureCount !== 0
      || fcmAttemptCount() !== attemptsAfterPartial + 1 || notificationCount() !== beforePartial + 2) {
      throw new Error('Partial fanout retry did not converge both devices');
    }

    failSecondDeviceOnce = true;
    const beforeRebind = await handler(await signedRequest('partial-rebind', durableFocus));
    if (beforeRebind.status !== 503 || receipts.get('partial-rebind')?.accepted_device_bindings?.[0] !== deviceId + ':3') {
      throw new Error('Expected provider acceptance for the original device binding');
    }
    firstBindingGeneration = 4;
    const attemptsBeforeRebind = fcmAttemptCount();
    const afterRebind = await handler(await signedRequest('partial-rebind', durableFocus));
    if (afterRebind.status !== 202 || fcmAttemptCount() !== attemptsBeforeRebind + 2
      || !receipts.get('partial-rebind')?.accepted_device_bindings?.includes(deviceId + ':4')) {
      throw new Error('A prior binding suppressed delivery after rebinding');
    }
    firstBindingGeneration = 3;

    throttleRow = null;
    failSecondDeviceOnce = true;
    const durableTask = { ...payload, expected_owner_id: ownerId, durable_dispatch: true };
    const taskPartial = await handler(await signedRequest('partial-task', durableTask));
    if (taskPartial.status !== 503) throw new Error('Expected the task push to partially succeed');
    throttleRow = {
      user_id: ownerId, last_event_id: 'newer-notification',
      last_notified_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    const attemptsBeforeTaskRetry = fcmAttemptCount();
    const taskRetry = await handler(await signedRequest('partial-task', durableTask));
    if (taskRetry.status !== 202 || receipts.get('partial-task')?.last_status !== 'accepted-fanout'
      || fcmAttemptCount() !== attemptsBeforeTaskRetry + 1 || throttleRow?.last_event_id !== 'newer-notification') {
      throw new Error('The notification window suppressed a partially delivered task push');
    }
    throttleRow = null;

    // Simulate a provider request that exceeds the budget after a valid OAuth token was cached.
    providerDeadline = new AbortController();
    const stalled = await handler(await signedRequest('stalled-fanout', focusPayload));
    if (!providerDeadline.signal.aborted || stalled.status !== 503
      || receipts.get('stalled-fanout')?.last_status !== 'provider-unavailable') {
      throw new Error('The provider deadline did not release the event for retry');
    }
    providerDeadline = undefined;
    const recovered = await handler(await signedRequest('stalled-fanout', focusPayload));
    if (recovered.status !== 202 || receipts.get('stalled-fanout')?.last_status !== 'accepted-fanout') {
      throw new Error('The same event did not recover after the provider deadline');
    }

    const beforeTransfer = fcmAttemptCount();
    projectOwner = '00000000-0000-4000-8000-000000000009';
    const transferred = await handler(await signedRequest('old-task-owner', { ...payload, expected_owner_id: ownerId }));
    if (transferred.status !== 202 || receipts.get('old-task-owner')?.last_status !== 'skipped-no-user'
      || fcmAttemptCount() !== beforeTransfer) {
      throw new Error('A retained task event was allowed to notify a new owner');
    }
    projectOwner = ownerId;

    secondDeviceEnabled = false;
    const olderEntered = Promise.withResolvers<void>();
    const finishOlder = Promise.withResolvers<Response>();
    blockFirstFanout = () => {
      olderEntered.resolve();
      return finishOlder.promise;
    };
    throttleRow = null;
    const older = Promise.resolve(handler(await signedRequest('overlapping-attempt', payload)));
    const ageThrottleClaim = (timestamp: string) => {
      if (throttleRow) throttleRow.last_notified_at = timestamp;
    };
    try {
      await Promise.race([olderEntered.promise, older.then(() => { throw new Error('Older attempt did not start fanout'); })]);
      const claimed = receipts.get('overlapping-attempt');
      if (!claimed) throw new Error('Expected the older attempt receipt');
      claimed.updated_at = new Date(Date.now() - 70_000).toISOString();
      ageThrottleClaim(claimed.updated_at);
      const newer = await handler(await signedRequest('overlapping-attempt', payload));
      if (newer.status !== 202 || receipts.get('overlapping-attempt')?.last_status !== 'accepted-fanout') {
        throw new Error('The active replacement attempt did not settle');
      }
    } finally {
      finishOlder.resolve(Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503 }));
      await older;
    }
    if ((await older).status !== 409 || receipts.get('overlapping-attempt')?.last_status !== 'accepted-fanout') {
      throw new Error('A delayed attempt overwrote the replacement success');
    }
    const afterOverlap = await handler(await signedRequest('throttle-after-overlap', payload));
    if ((await afterOverlap.json()).reason !== 'deduped-within-window') {
      throw new Error('A delayed attempt released the replacement throttle');
    }
    secondDeviceEnabled = true;

    returnFcm401ForInitialToken = true;
    const beforeRefreshOAuth = oauthRequests;
    const beforeRefreshAuth = fcmBearerTokens.length;
    const refreshed = await handler(await signedRequest('fcm-401-refresh', focusPayload));
    const refreshedBody = await refreshed.json();
    if (refreshed.status !== 202 || refreshedBody.status !== 'accepted'
      || oauthRequests !== beforeRefreshOAuth + 1
      || fcmBearerTokens.slice(beforeRefreshAuth).filter(value => value.includes('fixture-access-refreshed')).length !== 2) {
      throw new Error('FCM 401 did not refresh OAuth once and replay only failed devices');
    }
  } finally {
    AbortSignal.timeout = originalTimeout;
    Deno.serve = originalServe;
    globalThis.fetch = originalFetch;
    for (const [name, value] of originalEnv) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});
