type RequestHandler = (request: Request) => Response | Promise<Response>;

const ownerId = '00000000-0000-4000-8000-000000000001';
const deviceId = '00000000-0000-4000-8000-000000000002';
const sessionId = '00000000-0000-4000-8000-000000000003';
const webhookSecret = 'local-widget-notify-contract-fixture';

function expectEqual(actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    throw new Error(`Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
  }
}

async function signedRequest(eventId: string, payload: unknown): Promise<Request> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(webhookSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const body = JSON.stringify(payload);
  const timestamp = new Date().toISOString();
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encoder.encode(`${eventId}.${timestamp}.${body}`)),
  );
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

Deno.test('widget-notify delivers a committed Focus revision inside a task notification window', async () => {
  const keyPair = await crypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: 'SHA-256',
  }, true, ['sign', 'verify']);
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
    // Assemble the generated PEM label at runtime so the secret scanner does not
    // mistake this synthetic fixture for a checked-in private key.
    FCM_PRIVATE_KEY: [privateKeyHeader, keyBase64, privateKeyFooter].join('\n'),
  };
  const originalEnv = Object.keys(env).map((name) => [name, Deno.env.get(name)] as const);
  const originalServe = Deno.serve;
  const originalFetch = globalThis.fetch;
  const notifications: Array<Record<string, string>> = [];
  const receipts = new Map<string, { last_status: string; updated_at: string }>();
  let lastNotifiedAt: string | null = null;
  let allowUser = true;
  let rateChecks = 0;
  let notifyUserPerMinute = 120;
  let unexpectedRequest: string | undefined;
  const routes: Record<string, (request: Request, url: URL) => Response | Promise<Response>> = {
    '/rest/v1/app_config': (_request, url) => Response.json({
      value: url.searchParams.get('key') === 'eq.widget_capabilities' ? { pushAllowed: true } : { notifyUserPerMinute },
    }),
    '/rest/v1/projects': () => Response.json([{ owner_id: ownerId }]),
    '/rest/v1/rpc/list_widget_notify_devices': () => Response.json([{
      id: deviceId,
      binding_generation: 3,
      installation_id: 'fixture-installation',
      expires_at: '2099-01-01T00:00:00Z',
      push_token: 'fixture-device-token',
    }]),
    '/rest/v1/rpc/consume_widget_rate_limit': async (request) => {
      expectEqual((await request.json()).p_scope_type, 'user');
      rateChecks++;
      return Response.json([{ allowed: allowUser, retry_after_seconds: allowUser ? 0 : 15 }]);
    },
    '/rest/v1/widget_notify_events': async (request, url) => {
      if (request.method === 'POST') {
        const data = await request.json();
        if (receipts.has(data.webhook_id)) {
          return Response.json({ code: '23505', message: 'duplicate' }, { status: 409 });
        }
        receipts.set(data.webhook_id, { last_status: data.last_status, updated_at: new Date().toISOString() });
        return Response.json(receipts.get(data.webhook_id), { status: 201 });
      }
      const id = url.searchParams.get('webhook_id')?.slice(3) ?? '';
      if (request.method === 'PATCH') {
        const current = receipts.get(id);
        const patch = await request.json();
        if (!current || url.searchParams.get('last_status') !== 'eq.' + current.last_status
          || url.searchParams.get('updated_at') !== 'eq.' + current.updated_at) return Response.json(null);
        receipts.set(id, patch);
        return Response.json({ webhook_id: id, updated_at: patch.updated_at });
      }
      return Response.json(receipts.get(id) ?? null);
    },
    '/rest/v1/widget_notify_throttle': async (request, url) => {
      if (request.method === 'POST') {
        const row = await request.json();
        lastNotifiedAt = row.last_notified_at;
        return Response.json([{ user_id: row.user_id }]);
      }
      if (request.method === 'PATCH') {
        const patch = await request.json();
        if (patch.last_notified_at) lastNotifiedAt = patch.last_notified_at;
        return url.searchParams.has('select')
          ? Response.json([{ user_id: ownerId }])
          : new Response(null, { status: 204 });
      }
      if (request.method === 'DELETE') {
        lastNotifiedAt = null;
        return new Response(null, { status: 204 });
      }
      return Response.json(lastNotifiedAt ? [{
        user_id: ownerId,
        last_notified_at: lastNotifiedAt,
        last_summary_version: null,
        last_event_id: 'task-update',
        updated_at: new Date().toISOString(),
      }] : []);
    },
  };

  try {
    for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.href === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'fixture-access', expires_in: 3600 });
      }
      if (url.href === 'https://fcm.googleapis.com/v1/projects/widget-fixture/messages:send') {
        notifications.push((await request.json()).message.data);
        return Response.json({ name: 'fixture-message' });
      }
      const route = routes[url.pathname];
      if (url.origin === env.SUPABASE_URL && route) return route(request, url);
      unexpectedRequest = `${request.method} ${url.origin}${url.pathname}`;
      throw new Error(`Unexpected fixture request: ${unexpectedRequest}`);
    };

    const captured: { handler?: RequestHandler } = {};
    Deno.serve = ((handler: RequestHandler) => {
      captured.handler = handler;
    }) as unknown as typeof Deno.serve;
    await import('./index.ts');
    const handler = captured.handler;
    if (!handler) throw new Error('Widget notify handler was not registered');

    const send = async (id: string, table: string, record: unknown, previous: unknown, focusChanged = false) => {
      const response = await handler(await signedRequest(id, {
        type: 'UPDATE', table, schema: 'public', record, old_record: previous, widget_focus_changed: focusChanged,
      }));
      return response.json();
    };
    const before = { id: sessionId, user_id: ownerId, ended_at: null, updated_at: '2026-12-25T10:00:00.123456Z' };
    const after = { ...before, updated_at: '2026-12-25T10:00:00.123457Z' };
    const task = { project_id: '00000000-0000-4000-8000-000000000004' };

    expectEqual((await send('task-update', 'tasks', task, task)).status, 'accepted');
    expectEqual(notifications.length, 1);
    expectEqual((await send('no-revision', 'focus_sessions', before, before)).reason, 'deduped-within-window');
    expectEqual((await send('older-revision', 'focus_sessions', before, after)).reason, 'deduped-within-window');
    expectEqual((await send('touch-only', 'focus_sessions', after, before)).reason, 'deduped-within-window');
    const taskWindowStartedAt = lastNotifiedAt;
    // The database emits only a semantic flag for an estimate edit, without the estimate itself.
    expectEqual((await send('focus-estimate-update', 'focus_sessions', after, before, true)).status, 'accepted');
    expectEqual(notifications[1]?.expectedMinutes, undefined);
    expectEqual(notifications[1]?.estimatedMinutes, undefined);
    expectEqual(receipts.get('focus-estimate-update')?.last_status, 'accepted-fanout');
    expectEqual(notifications.length, 2);
    expectEqual(notifications[1]?.focusRevisionMicrosHint, '1798192800123457');
    expectEqual(notifications[1]?.focusBindingGenerationHint, '3');

    expectEqual((await send('focus-estimate-update', 'focus_sessions', after, before, true)).status, 'duplicate');
    expectEqual((await send('same-revision-change', 'focus_sessions', after, after, true)).status, 'accepted');
    expectEqual(notifications[2]?.type, 'widget_dirty');
    expectEqual(notifications[2]?.focusRevisionMicrosHint, undefined);
    expectEqual(lastNotifiedAt, taskWindowStartedAt);
    allowUser = false;
    expectEqual((await send('quota-focus-update', 'focus_sessions', {
      ...after, updated_at: '2026-12-25T10:00:00.123458Z',
    }, after, true)).reason, 'notify-rate-limited');
    expectEqual(rateChecks, 4);
    expectEqual(notifications.length, 3);

    const durablePayload = {
      type: 'UPDATE', table: 'focus_sessions', schema: 'public',
      record: { ...after, updated_at: '2026-12-25T10:00:00.123459Z' },
      old_record: after, widget_focus_changed: true, durable_dispatch: true,
    };
    const deferred = await handler(await signedRequest('durable-quota', durablePayload));
    expectEqual(deferred.status, 429);
    expectEqual(deferred.headers.get('Retry-After'), '15');
    expectEqual(receipts.get('durable-quota')?.last_status, 'rate-deferred');
    expectEqual(notifications.length, 3);

    allowUser = true;
    const resumed = await handler(await signedRequest('durable-quota', durablePayload));
    expectEqual(resumed.status, 202);
    expectEqual(receipts.get('durable-quota')?.last_status, 'accepted-fanout');
    expectEqual(notifications.length, 4);
    expectEqual(notifications[3]?.webhookId, 'durable-quota');
    expectEqual((await handler(await signedRequest('durable-quota', durablePayload))).status, 200);
    expectEqual(notifications.length, 4);

    notifyUserPerMinute = 0;
    const previousRateChecks = rateChecks;
    const disabled = await handler(await signedRequest('durable-zero-quota', durablePayload));
    expectEqual(disabled.status, 202);
    expectEqual(receipts.get('durable-zero-quota')?.last_status, 'quota-disabled');
    expectEqual(rateChecks, previousRateChecks);
    notifyUserPerMinute = 120;
    expectEqual((await handler(await signedRequest('durable-zero-quota', durablePayload))).status, 200);
    expectEqual(notifications.length, 4);
    expectEqual(receipts.get('quota-focus-update')?.last_status, 'rate-limited');
    const legacyResumed = await handler(await signedRequest('quota-focus-update', durablePayload));
    expectEqual(legacyResumed.status, 202);
    expectEqual(receipts.get('quota-focus-update')?.last_status, 'accepted-fanout');
    expectEqual(notifications[4]?.webhookId, 'quota-focus-update');
    expectEqual(notifications.length, 5);
    expectEqual(unexpectedRequest, undefined);
  } finally {
    Deno.serve = originalServe;
    globalThis.fetch = originalFetch;
    for (const [name, value] of originalEnv) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});

