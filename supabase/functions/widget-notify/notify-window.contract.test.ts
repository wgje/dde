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

function directNotifyRequest(body: Record<string, unknown>, token = 'fixture-user-token'): Request {
  return new Request('https://widget-fixture.invalid/widget-notify', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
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
  const receipts = new Map<string, {
    webhook_id: string;
    semantic_event_id: string | null;
    last_status: string;
    updated_at: string;
  }>();
  const semanticReceipts = new Map<string, string>();
  let focusSessionRow: Record<string, unknown> | null = null;
  let focusSessionQueryError: { code: string; message: string } | null = null;
  let focusSessionQueries = 0;
  let lastNotifiedAt: string | null = null;
  let allowUser = true;
  let rateChecks = 0;
  let notifyUserPerMinute = 120;
  let oauthFailureStatus: number | null = null;
  let failNextFcmAuthorization = false;
  let unexpectedRequest: string | undefined;
  const routes: Record<string, (request: Request, url: URL) => Response | Promise<Response>> = {
    '/rest/v1/app_config': (_request, url) => Response.json({
      value: url.searchParams.get('key') === 'eq.widget_capabilities' ? { pushAllowed: true } : { notifyUserPerMinute },
    }),
    '/auth/v1/user': () => Response.json({ id: ownerId }),
    '/rest/v1/focus_sessions': (_request, url) => {
      focusSessionQueries += 1;
      if (focusSessionQueryError) return Response.json(focusSessionQueryError, { status: 503 });
      const id = url.searchParams.get('id')?.slice(3) ?? '';
      const userId = url.searchParams.get('user_id')?.slice(3) ?? '';
      return Response.json(
        focusSessionRow && focusSessionRow['id'] === id && focusSessionRow['user_id'] === userId
          ? focusSessionRow
          : null,
      );
    },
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
        const semanticId = typeof data.semantic_event_id === 'string' ? data.semantic_event_id : null;
        if (receipts.has(data.webhook_id)
          || (semanticId !== null && semanticReceipts.has(semanticId))) {
          return Response.json({ code: '23505', message: 'duplicate' }, { status: 409 });
        }
        const receipt = {
          webhook_id: data.webhook_id,
          semantic_event_id: semanticId,
          last_status: data.last_status,
          updated_at: new Date().toISOString(),
        };
        receipts.set(data.webhook_id, receipt);
        if (semanticId !== null) semanticReceipts.set(semanticId, data.webhook_id);
        return Response.json(receipt, { status: 201 });
      }
      const semanticQuery = url.searchParams.get('semantic_event_id')?.slice(3);
      const webhookQuery = url.searchParams.get('webhook_id')?.slice(3);
      const id = semanticQuery ? semanticReceipts.get(semanticQuery) ?? '' : webhookQuery ?? '';
      if (request.method === 'PATCH') {
        const current = receipts.get(id);
        const patch = await request.json();
        if (!current || url.searchParams.get('last_status') !== 'eq.' + current.last_status
          || url.searchParams.get('updated_at') !== 'eq.' + current.updated_at) return Response.json(null);
        const next = {
          ...current,
          ...patch,
          webhook_id: id,
          semantic_event_id: current.semantic_event_id,
        };
        receipts.set(id, next);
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
        if (oauthFailureStatus !== null) {
          return Response.json({ error: 'synthetic-token-failure' }, { status: oauthFailureStatus });
        }
        return Response.json({ access_token: 'fixture-access', expires_in: 3600 });
      }
      if (url.href === 'https://fcm.googleapis.com/v1/projects/widget-fixture/messages:send') {
        if (failNextFcmAuthorization) {
          failNextFcmAuthorization = false;
          return Response.json({ error: { code: 401 } }, { status: 401 });
        }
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
    const reusedSessionId = 'b1b1b1b1-b1b1-41b1-81b1-b1b1b1b1b1b1';
    const reusedStartSemanticId = `widget-focus-v1:${ownerId}:${reusedSessionId}:start`;
    const reusedEndSemanticId = `widget-focus-v1:${ownerId}:${reusedSessionId}:end`;
    receipts.set('reused-transport-id', {
      webhook_id: 'reused-transport-id',
      semantic_event_id: reusedEndSemanticId,
      last_status: 'accepted-fanout',
      updated_at: new Date().toISOString(),
    });
    semanticReceipts.set(reusedEndSemanticId, 'reused-transport-id');
    receipts.set('other-semantic-transport', {
      webhook_id: 'other-semantic-transport',
      semantic_event_id: reusedStartSemanticId,
      last_status: 'accepted-fanout',
      updated_at: new Date().toISOString(),
    });
    semanticReceipts.set(reusedStartSemanticId, 'other-semantic-transport');
    const reusedTransport = await handler(await signedRequest('reused-transport-id', {
      type: 'INSERT',
      table: 'focus_sessions',
      schema: 'public',
      record: {
        id: reusedSessionId,
        user_id: ownerId,
        started_at: '2026-12-25T12:00:00.000001Z',
        ended_at: null,
        updated_at: '2026-12-25T12:00:00.000001Z',
      },
      old_record: null,
    }));
    expectEqual((await reusedTransport.json()).deliveryEventId, reusedEndSemanticId);

    const transportConflictSemanticId = `widget-focus-v1:${ownerId}:${reusedSessionId}:start`;
    receipts.set('transport-conflict-existing', {
      webhook_id: 'transport-conflict-existing',
      semantic_event_id: null,
      last_status: 'provider-unavailable',
      updated_at: new Date().toISOString(),
    });
    receipts.set('semantic-conflict-other', {
      webhook_id: 'semantic-conflict-other',
      semantic_event_id: transportConflictSemanticId,
      last_status: 'accepted-fanout',
      updated_at: new Date().toISOString(),
    });
    semanticReceipts.set(transportConflictSemanticId, 'semantic-conflict-other');
    lastNotifiedAt = null;
    const transportConflictCount = notifications.length;
    const transportConflict = await handler(await signedRequest('transport-conflict-existing', {
      type: 'INSERT',
      table: 'focus_sessions',
      schema: 'public',
      record: {
        id: reusedSessionId,
        user_id: ownerId,
        started_at: '2026-12-25T12:20:00.000001Z',
        ended_at: null,
        updated_at: '2026-12-25T12:20:00.000001Z',
      },
      old_record: null,
    }));
    const transportConflictBody = await transportConflict.json();
    expectEqual(transportConflictBody.status, 'accepted');
    expectEqual(notifications.length, transportConflictCount + 1);
    expectEqual(notifications[transportConflictCount]?.webhookId, 'transport-conflict-existing');
    expectEqual(receipts.get('transport-conflict-existing')?.semantic_event_id, null);
    expectEqual(receipts.get('semantic-conflict-other')?.last_status, 'accepted-fanout');

    const reclaimedSemanticId = `widget-focus-v1:${ownerId}:${reusedSessionId}:end`;
    receipts.set('semantic-only-reclaim', {
      webhook_id: 'semantic-only-reclaim',
      semantic_event_id: reclaimedSemanticId,
      last_status: 'provider-unavailable',
      updated_at: new Date().toISOString(),
    });
    semanticReceipts.set(reclaimedSemanticId, 'semantic-only-reclaim');
    lastNotifiedAt = null;
    failNextFcmAuthorization = true;
    oauthFailureStatus = 503;
    const reclaimedFailureCount = notifications.length;
    const reclaimedPayload = {
      type: 'UPDATE',
      table: 'focus_sessions',
      schema: 'public',
      record: {
        id: reusedSessionId,
        user_id: ownerId,
        started_at: '2026-12-25T12:20:00.000001Z',
        ended_at: '2026-12-25T12:30:00.000001Z',
        updated_at: '2026-12-25T12:30:00.000001Z',
      },
      old_record: {
        id: reusedSessionId,
        user_id: ownerId,
        started_at: '2026-12-25T12:20:00.000001Z',
        ended_at: null,
        updated_at: '2026-12-25T12:20:00.000001Z',
      },
      widget_focus_changed: false,
      durable_dispatch: true,
    };
    const reclaimedFailure = await handler(await signedRequest('new-transport-semantic-reclaim', reclaimedPayload));
    expectEqual(reclaimedFailure.status, 503);
    expectEqual(reclaimedFailure.headers.get('X-NanoFlow-Widget-Semantic-Receipt'), reclaimedSemanticId);
    expectEqual(notifications.length, reclaimedFailureCount);
    expectEqual(receipts.get('semantic-only-reclaim')?.last_status, 'provider-unavailable');
    expectEqual(receipts.get('new-transport-semantic-reclaim'), undefined);
    oauthFailureStatus = null;
    allowUser = false;
    const reclaimedQuota = await handler(await signedRequest('new-transport-semantic-reclaim', reclaimedPayload));
    expectEqual(reclaimedQuota.status, 429);
    expectEqual(reclaimedQuota.headers.get('X-NanoFlow-Widget-Semantic-Receipt'), reclaimedSemanticId);
    expectEqual(receipts.get('semantic-only-reclaim')?.last_status, 'rate-deferred');
    expectEqual(receipts.get('new-transport-semantic-reclaim'), undefined);
    allowUser = true;
    notifyUserPerMinute = 0;
    const reclaimedDisabledQuota = await handler(await signedRequest('new-transport-semantic-reclaim', reclaimedPayload));
    expectEqual(reclaimedDisabledQuota.status, 202);
    expectEqual(receipts.get('semantic-only-reclaim')?.last_status, 'quota-disabled');
    expectEqual(receipts.get('new-transport-semantic-reclaim'), undefined);
    notifyUserPerMinute = 120;

    const lifecycleCountBefore = notifications.length;
    const lifecycleRecord = {
      id: sessionId,
      user_id: ownerId,
      started_at: '2026-12-25T11:00:00.000001Z',
      ended_at: null,
      updated_at: '2026-12-25T11:00:00.000001Z',
    };
    const lifecyclePayload = {
      type: 'INSERT', table: 'focus_sessions', schema: 'public',
      record: lifecycleRecord, old_record: null,
    };
    const firstStart = await handler(await signedRequest('direct-transport-start', lifecyclePayload));
    expectEqual((await firstStart.json()).status, 'accepted');
    const duplicateStart = await handler(await signedRequest('database-transport-start', lifecyclePayload));
    expectEqual((await duplicateStart.json()).status, 'duplicate');
    expectEqual(notifications.length, lifecycleCountBefore + 1);
    const startSemanticId = `widget-focus-v1:${ownerId}:${sessionId}:start`;
    expectEqual(notifications[lifecycleCountBefore]?.webhookId, startSemanticId);
    expectEqual(receipts.get('database-transport-start'), undefined);

    const endedRecord = {
      ...lifecycleRecord,
      ended_at: '2026-12-25T11:10:00.000001Z',
      updated_at: '2026-12-25T11:10:00.000001Z',
    };
    const ended = await handler(await signedRequest('database-transport-end', {
      type: 'UPDATE', table: 'focus_sessions', schema: 'public',
      record: endedRecord, old_record: lifecycleRecord, widget_focus_changed: false,
    }));
    expectEqual((await ended.json()).status, 'accepted');
    expectEqual(notifications.length, lifecycleCountBefore + 2);
    expectEqual(
      notifications[lifecycleCountBefore + 1]?.webhookId,
      `widget-focus-v1:${ownerId}:${sessionId}:end`,
    );
    const directMissingBefore = notifications.length;
    focusSessionRow = null;
    focusSessionQueryError = null;
    const missingCommit = await handler(directNotifyRequest({
      directNotify: true,
      webhookId: 'direct-focus-missing-commit',
      focusSessionId: 'c1c1c1c1-c1c1-41c1-81c1-c1c1c1c1c1c1',
      focusActive: true,
      updatedAt: '2026-12-25T13:00:00.000001Z',
    }));
    expectEqual(missingCommit.status, 202);
    expectEqual((await missingCommit.json()).reason, 'focus-not-committed');
    expectEqual(notifications.length, directMissingBefore);
    expectEqual(receipts.get('direct-focus-missing-commit'), undefined);
    expectEqual(semanticReceipts.get(`widget-focus-v1:${ownerId}:c1c1c1c1-c1c1-41c1-81c1-c1c1c1c1c1c1:start`), undefined);

    focusSessionRow = {
      id: 'c2c2c2c2-c2c2-42c2-82c2-c2c2c2c2c2c2',
      user_id: ownerId,
      ended_at: '2026-12-25T13:05:00.000001Z',
      updated_at: '2026-12-25T13:05:00.000001Z',
    };
    const mismatchedCommit = await handler(directNotifyRequest({
      directNotify: true,
      webhookId: 'direct-focus-state-mismatch',
      focusSessionId: 'c2c2c2c2-c2c2-42c2-82c2-c2c2c2c2c2c2',
      focusActive: true,
      updatedAt: '2026-12-25T13:06:00.000001Z',
    }, 'fixture-user-token'));
    expectEqual(mismatchedCommit.status, 202);
    expectEqual((await mismatchedCommit.json()).reason, 'focus-not-committed');
    expectEqual(notifications.length, directMissingBefore);
    expectEqual(receipts.get('direct-focus-state-mismatch'), undefined);
    expectEqual(semanticReceipts.get(`widget-focus-v1:${ownerId}:c2c2c2c2-c2c2-42c2-82c2-c2c2c2c2c2c2:start`), undefined);

    focusSessionRow = null;
    focusSessionQueryError = { code: 'PGRST503', message: 'focus state read unavailable' };
    const unavailableCommit = await handler(directNotifyRequest({
      directNotify: true,
      webhookId: 'direct-focus-state-unavailable',
      focusSessionId: 'c3c3c3c3-c3c3-43c3-83c3-c3c3c3c3c3c3',
      focusActive: false,
      updatedAt: '2026-12-25T13:07:00.000001Z',
    }));
    expectEqual(unavailableCommit.status, 202);
    expectEqual((await unavailableCommit.json()).reason, 'focus-state-check-failed');
    expectEqual(notifications.length, directMissingBefore);
    expectEqual(receipts.get('direct-focus-state-unavailable'), undefined);
    expectEqual(semanticReceipts.get(`widget-focus-v1:${ownerId}:c3c3c3c3-c3c3-43c3-83c3-c3c3c3c3c3c3:end`), undefined);

    const committedSessionId = 'd1d1d1d1-d1d1-41d1-81d1-d1d1d1d1d1d1';
    focusSessionQueryError = null;
    focusSessionRow = {
      id: committedSessionId,
      user_id: ownerId,
      ended_at: null,
      updated_at: '2026-12-25T13:10:00.000001Z',
    };
    const committedStartCount = notifications.length;
    const authoritativeStartRow = focusSessionRow;
    focusSessionRow = { ...authoritativeStartRow, updated_at: 'unusable-fixture-revision' };
    const unverifiedRevision = await handler(directNotifyRequest({
      directNotify: true,
      webhookId: 'direct-focus-invalid-revision',
      focusSessionId: committedSessionId,
      focusActive: true,
      updatedAt: '2026-12-25T13:10:00.000001Z',
    }));
    expectEqual(unverifiedRevision.status, 202);
    expectEqual((await unverifiedRevision.json()).reason, 'focus-state-check-failed');
    expectEqual(receipts.get('direct-focus-invalid-revision'), undefined);
    expectEqual(notifications.length, committedStartCount);
    focusSessionRow = authoritativeStartRow;
    const committedStart = await handler(directNotifyRequest({
      directNotify: true,
      webhookId: 'direct-focus-committed-start',
      focusSessionId: committedSessionId,
      focusActive: true,
      updatedAt: '2026-12-25T13:10:00.999999Z',
    }));
    expectEqual((await committedStart.json()).status, 'accepted');
    expectEqual(notifications.length, committedStartCount + 1);
    expectEqual(notifications[committedStartCount]?.focusActiveHint, 'true');
    expectEqual(notifications[committedStartCount]?.focusSessionHint, committedSessionId);
    expectEqual(notifications[committedStartCount]?.focusRevisionMicrosHint, '1798204200000001');
    expectEqual(notifications[committedStartCount]?.focusEventIdHint, 'widget-focus-v1:' + ownerId + ':' + committedSessionId + ':start');
    expectEqual(notifications[committedStartCount]?.focusDeviceIdHint, deviceId);
    expectEqual(notifications[committedStartCount]?.focusBindingGenerationHint, '3');
    expectEqual(receipts.get('direct-focus-committed-start')?.last_status, 'accepted-fanout');
    const lateCommittedStart = await handler(await signedRequest('database-focus-committed-start', {
      type: 'INSERT', table: 'focus_sessions', schema: 'public',
      record: {
        id: committedSessionId,
        user_id: ownerId,
        started_at: '2026-12-25T13:10:00.000001Z',
        ended_at: null,
        updated_at: '2026-12-25T13:10:00.000001Z',
      },
      old_record: null,
    }));
    expectEqual((await lateCommittedStart.json()).status, 'duplicate');
    expectEqual(notifications.length, committedStartCount + 1);

    focusSessionRow = {
      ...focusSessionRow,
      ended_at: '2026-12-25T13:20:00.000001Z',
      updated_at: '2026-12-25T13:20:00.000001Z',
    };
    const committedEndCount = notifications.length;
    const committedEnd = await handler(directNotifyRequest({
      directNotify: true,
      webhookId: 'direct-focus-committed-end',
      focusSessionId: committedSessionId,
      focusActive: false,
      updatedAt: '2026-12-25T13:20:00.888888Z',
    }));
    expectEqual((await committedEnd.json()).status, 'accepted');
    expectEqual(notifications.length, committedEndCount + 1);
    const endHint = notifications[committedEndCount];
    expectEqual(endHint?.focusActiveHint, 'false');
    expectEqual(endHint?.focusSessionHint, committedSessionId);
    expectEqual(endHint?.focusRevisionMicrosHint, '1798204800000001');
    expectEqual(endHint?.focusEventIdHint, 'widget-focus-v1:' + ownerId + ':' + committedSessionId + ':end');
    expectEqual(endHint?.focusDeviceIdHint, deviceId);
    expectEqual(endHint?.focusBindingGenerationHint, '3');
    const lateCommittedEnd = await handler(await signedRequest('database-focus-committed-end', {
      type: 'UPDATE', table: 'focus_sessions', schema: 'public',
      record: focusSessionRow,
      old_record: { ...focusSessionRow, ended_at: null, updated_at: '2026-12-25T13:10:00.000001Z' },
    }));
    expectEqual((await lateCommittedEnd.json()).status, 'duplicate');
    expectEqual(notifications.length, committedEndCount + 1);

    focusSessionQueryError = { code: 'PGRST503', message: 'focus state must not gate black box' };
    focusSessionRow = null;
    const blackBoxQueriesBefore = focusSessionQueries;
    lastNotifiedAt = null;
    const blackBoxCount = notifications.length;
    const blackBoxDirect = await handler(directNotifyRequest({
      directNotify: true,
      webhookId: 'direct-black-box-unchanged',
      table: 'black_box_entries',
      entryId: 'b9b9b9b9-b9b9-49b9-89b9-b9b9b9b9b9b9',
      blackBoxAction: 'complete',
      updatedAt: '2026-12-25T13:30:00.000001Z',
    }));
    expectEqual((await blackBoxDirect.json()).status, 'accepted');
    expectEqual(notifications.length, blackBoxCount + 1);
    expectEqual(notifications[blackBoxCount]?.focusActiveHint, undefined);
    expectEqual(focusSessionQueries, blackBoxQueriesBefore);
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

