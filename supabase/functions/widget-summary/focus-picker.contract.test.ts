import { deepStrictEqual, strictEqual } from 'node:assert/strict';

const base = 'http://synthetic-widget-db.test';
const owner = '11111111-1111-4111-8111-111111111111';
const device = '22222222-2222-4222-8222-222222222222';
const instance = '33333333-3333-4333-8333-333333333333';
const host = '389';
const bearer = 'synthetic-widget-token';
const originalProject = '71000000-0000-4000-8000-000000000001';
const currentProject = '71000000-0000-4000-8000-000000000002';
const gateProject = '71000000-0000-4000-8000-000000000003';
const foreignProject = '71000000-0000-4000-8000-000000000004';
const mainTask = '81000000-0000-4000-8000-000000000001';
const sessions = Array.from({ length: 21 }, (_, index) => ({
  id: '40000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'),
  started_at: '2026-12-22T10:00:00Z',
  updated_at: '2026-12-22T11:00:00Z',
  session_state: {},
}));
const tokenBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bearer));
const tokenHash = Array.from(new Uint8Array(tokenBytes), byte => byte.toString(16).padStart(2, '0')).join('');

Deno.env.set('SUPABASE_URL', base);
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-test-key');
const originalServe = Deno.serve;
let handler: ((request: Request) => Promise<Response>) | undefined;
Deno.serve = ((selected: typeof handler) => { handler = selected; }) as typeof Deno.serve;
try {
  await import('./index.ts');
} finally {
  Deno.serve = originalServe;
}

function stage(projectFixture: 'none' | 'stable' | 'moved' | 'foreign' = 'none') {
  const queries: URL[] = [];
  let finalizeStatus = 'matched';
  let invalidPage = false;
  let pickerPageOverride: unknown[] | undefined;
  let batchUnavailable = false;
  let focusSessionsWatermark: string | undefined;
  let latestLifecycle = sessions[0];
  let openSessions = sessions;
  let failPushTokenUpdate = false;
  let pushAllowed = false;
  const pushTokenUpdates: Array<Record<string, unknown>> = [];
  function mockedResponse(payload: unknown) {
    return new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
  }
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    strictEqual(url.origin, base);
    queries.push(url);
    switch (url.pathname) {
      case '/rest/v1/app_config':
        if (url.searchParams.get('key') === 'in.(widget_capabilities,widget_limits)') {
          if (batchUnavailable) return new Response('{}', { status: 503 });
          return mockedResponse([
            { key: 'widget_limits', value: { summaryIpPerMinute: 17 } },
            ...(pushAllowed ? [{ key: 'widget_capabilities', value: { pushAllowed: true } }] : []),
          ]);
        }
        strictEqual(batchUnavailable, true);
        return mockedResponse(url.searchParams.get('key') === 'eq.widget_limits' ? { value: { summaryIpPerMinute: 17 } } : null);
      case '/rest/v1/rpc/consume_widget_rate_limit': {
        const args = await request.json();
        if (args.p_scope_type === 'ip') strictEqual(args.p_max_calls, 17);
        return mockedResponse({ allowed: true, remaining_calls: 10 });
      }
      case '/rest/v1/widget_devices':
        strictEqual(url.searchParams.get('token_hash'), 'eq.' + tokenHash);
        return mockedResponse([{
          id: device, installation_id: 'synthetic-widget', user_id: owner,
          secret_hash: 'synthetic-secret', token_hash: tokenHash, push_token: null,
          capabilities: {}, binding_generation: 1, revoked_at: null, expires_at: '2099-01-01T00:00:00Z',
        }]);
      case '/rest/v1/widget_instances':
        strictEqual(url.searchParams.get('device_id'), 'eq.' + device);
        strictEqual(url.searchParams.get('user_id'), 'eq.' + owner);
        strictEqual(url.searchParams.get('host_instance_id'), 'eq.' + host);
        return mockedResponse([{ id: instance, binding_generation: 1, uninstalled_at: null }]);
      case '/rest/v1/focus_sessions': {
        const query = url.searchParams;
        strictEqual(query.get('user_id'), 'eq.' + owner);
        strictEqual(query.get('ended_at'), 'is.null');
        const limit = Number(query.get('limit'));
        const filter = query.get('id');
        if (query.get('select') === 'id,started_at,updated_at,user_id') {
          strictEqual(query.get('order'), 'id.asc');
          strictEqual(limit, 21);
          if (invalidPage) return mockedResponse([{ ...sessions[0], user_id: owner, updated_at: 'bad date' }]);
          if (pickerPageOverride) return mockedResponse(pickerPageOverride);
          return mockedResponse(openSessions
            .filter(row => !filter || row.id > filter.slice(3))
            .slice(0, limit)
            .map(row => ({ ...row, user_id: owner })));
        }
        const matched = openSessions.filter(row => !filter ||
          (filter.startsWith('eq.') ? row.id === filter.slice(3) : row.id > filter.slice(3))).slice(0, limit);
        return mockedResponse(projectFixture === 'none' ? matched : matched.map(row => ({
          ...row,
          session_state: {
            isActive: true,
            commandCenterTasks: [{
              taskId: mainTask,
              sourceProjectId: originalProject,
              focusStatus: 'focusing',
              lane: 'master',
            }],
          },
        })));
      }
      case '/rest/v1/tasks':
        strictEqual(url.searchParams.get('id'), 'in.(' + mainTask + ')');
        strictEqual(url.searchParams.get('deleted_at'), 'is.null');
        return mockedResponse([{
          id: mainTask,
          project_id: projectFixture === 'foreign' ? foreignProject : projectFixture === 'moved' ? currentProject : originalProject,
          title: 'Live task',
          updated_at: sessions[0].updated_at,
        }]);
      case '/rest/v1/projects': {
        strictEqual(url.searchParams.get('owner_id'), 'eq.' + owner);
        strictEqual(url.searchParams.get('deleted_at'), 'is.null');
        const ids = url.searchParams.get('id')?.slice(4, -1).split(',') ?? [];
        strictEqual(ids.includes(foreignProject), false);
        const titles = new Map([
          [originalProject, 'Original project'],
          [currentProject, 'Current project'],
          [gateProject, 'Gate project'],
        ]);
        return mockedResponse(ids.filter(id => titles.has(id)).map(id => ({
          id, title: titles.get(id), updated_at: sessions[0].updated_at,
        })));
      }
      case '/rest/v1/rpc/widget_summary_wave1':
        if (projectFixture === 'none') {
          return mockedResponse({ focusSession: latestLifecycle, focusSessionsWatermark, accessibleProjectIds: [], dockCount: 0 });
        }
        return mockedResponse({
          accessibleProjectIds: [originalProject, currentProject, gateProject],
          dockCount: 0,
          pendingBlackBoxCount: 3,
          unreadBlackBoxCount: 3,
          blackBoxPreview: [gateProject, originalProject, foreignProject].map((projectId, index) => ({
            id: '91000000-0000-4000-8000-00000000000' + (index + 1),
            project_id: projectId,
            content: 'Gate test entry',
          })),
        });
      case '/rest/v1/rpc/finalize_widget_summary_binding':
      case '/rest/v1/rpc/finalize_widget_summary_binding_v2': {
        const args = await request.json();
        strictEqual(args.p_device_id, device);
        strictEqual(args.p_instance_id, instance);
        strictEqual(args.p_host_instance_id, host);
        strictEqual(args.p_binding_generation, 1);
        if (url.pathname.endsWith('_v2') && finalizeStatus === 'matched') {
          strictEqual(args.p_expected_push_token, null);
          if (failPushTokenUpdate) {
            return mockedResponse({ status: 'matched', push_token_status: 'retryable_failure' });
          }
          const acceptedAt = '2026-12-27T10:00:00.000Z';
          pushTokenUpdates.push({ push_token: args.p_push_token, push_token_updated_at: acceptedAt });
          return mockedResponse({
            status: 'matched',
            push_token_status: 'registered',
            push_token_accepted_at: acceptedAt,
          });
        }
        return mockedResponse({ status: finalizeStatus });
      }
      default:
        throw new Error('Unexpected query ' + url.pathname);
    }
  };
  return {
    queries,
    selectOpenSessions(rows: typeof sessions, watermark: string, lifecycle = sessions[0]) {
      openSessions = rows;
      focusSessionsWatermark = watermark;
      latestLifecycle = lifecycle;
    },
    failBinding() { finalizeStatus = 'instance_mismatch'; },
    failPushToken() { failPushTokenUpdate = true; },
    enablePush() { pushAllowed = true; },
    pushTokenUpdates,
    invalidPage() { invalidPage = true; },
    replacePickerPage(rows: unknown[]) { pickerPageOverride = rows; },
    failConfigBatch() { batchUnavailable = true; },
    restore() { globalThis.fetch = savedFetch; },
  };
}

async function invoke(body: Record<string, unknown>) {
  if (!handler) throw new Error('widget-summary handler was not registered');
  const response = await handler(new Request('http://synthetic-edge.test/functions/v1/widget-summary', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bearer },
    body: JSON.stringify({ platform: 'android-widget', instanceId: instance, hostInstanceId: host, ...body }),
  }));
  return { status: response.status, payload: await response.json(), cache: response.headers.get('cache-control') };
}

Deno.test('Focus picker paginates owner-scoped open rows without loading a workspace summary', async () => {
  const fixture = stage();
  try {
    const first = await invoke({ focusSessionListAfter: null });
    strictEqual(first.status, 200);
    strictEqual(first.cache?.includes('no-store'), true);
    strictEqual(first.payload.focusSessionList.sessions.length, 20);
    const cursor = first.payload.focusSessionList.nextAfter;
    strictEqual(cursor, sessions[19].id);
    const last = await invoke({ focusSessionListAfter: cursor });
    deepStrictEqual(last.payload.focusSessionList, {
      sessions: [{
        id: sessions[20].id,
        startedAt: sessions[20].started_at,
        updatedAt: sessions[20].updated_at,
      }],
      nextAfter: null,
    });
    strictEqual(fixture.queries.filter(url => url.pathname.endsWith('/app_config')).length, 2);
    strictEqual(fixture.queries.some(url => url.pathname.endsWith('/widget_summary_wave1')), false);
    strictEqual(fixture.queries.filter(url => url.pathname.endsWith('/finalize_widget_summary_binding')).length, 2);
  } finally {
    fixture.restore();
  }
});

Deno.test('Focus picker withholds rows after a binding change or malformed result', async () => {
  const fixture = stage();
  try {
    fixture.failBinding();
    const rejected = await invoke({ focusSessionListAfter: null });
    strictEqual(rejected.status, 401);
    strictEqual(rejected.payload.focusSessionList, undefined);
    fixture.invalidPage();
    const malformed = await invoke({ focusSessionListAfter: null });
    strictEqual(malformed.status, 500);
    strictEqual(malformed.payload.code, 'FOCUS_SESSION_LIST_FAILED');
    strictEqual(malformed.payload.focusSessionList, undefined);
  } finally {
    fixture.restore();
  }
});

Deno.test('Focus picker rejects owner and pagination boundary violations before binding finalization', async () => {
  const fixture = stage();
  const first = { ...sessions[0], user_id: owner };
  const second = { ...sessions[1], user_id: owner };
  try {
    for (const [after, rows] of [
      [null, [{ ...first, user_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }]],
      [first.id, [first, second]],
      [null, [second, first]],
      [null, [first, first]],
      [null, [...sessions.map(row => ({ ...row, user_id: owner })), { ...first, id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }]],
    ] as const) {
      fixture.replacePickerPage([...rows]);
      const reply = await invoke({ focusSessionListAfter: after });
      strictEqual(reply.status, 500);
      strictEqual(reply.payload.code, 'FOCUS_SESSION_LIST_FAILED');
      strictEqual(reply.payload.focusSessionList, undefined);
    }
    strictEqual(fixture.queries.some(url => url.pathname.endsWith('/finalize_widget_summary_binding')), false);
  } finally {
    fixture.restore();
  }
});

Deno.test('explicit selection never uses the workspace aggregate or a different session', async () => {
  const fixture = stage();
  try {
    const selected = await invoke({ focusSessionId: sessions[1].id });
    strictEqual(selected.status, 200);
    strictEqual(selected.payload.focus.focusSessionId, sessions[1].id);
    const selectedOther = await invoke({ focusSessionId: sessions[0].id });
    strictEqual(selectedOther.payload.focus.focusSessionId, sessions[0].id);
    strictEqual(selectedOther.payload.summaryVersion === selected.payload.summaryVersion, false);
    const absent = await invoke({ focusSessionId: '55555555-5555-4555-8555-555555555555' });
    strictEqual(absent.payload.focus.focusSessionId, null);
    deepStrictEqual(absent.payload.degradedReasons, ['selected-focus-session-unavailable']);
    strictEqual(absent.payload.warnings.includes('no-focus-session'), true);
    const ambiguous = await invoke({});
    strictEqual(ambiguous.payload.focus.focusSessionId, null);
    deepStrictEqual(ambiguous.payload.degradedReasons, ['ambiguous-active-session']);
    strictEqual(ambiguous.payload.warnings.includes('ambiguous-active-session'), true);
    strictEqual((await invoke({ focusSessionId: 'invalid' })).payload.code, 'INVALID_FOCUS_SESSION_ID');
    strictEqual((await invoke({ focusSessionId: sessions[0].id, focusSessionListAfter: null })).payload.code,
      'INVALID_FOCUS_SESSION_LIST_CURSOR');
  } finally {
    fixture.restore();
  }
});

Deno.test('switching, ambiguity and closure retain the owner cursor and keep the selected revision scoped', async () => {
  const fixture = stage();
  const older = sessions[0];
  const newer = { ...sessions[1], updated_at: '2026-12-22T12:00:00.123456+00:00' };
  const closedAt = '2026-12-22T13:00:00.654321+00:00';
  try {
    fixture.selectOpenSessions([older, newer], newer.updated_at, newer);
    const first = await invoke({ focusSessionId: newer.id });
    const lastKnownSummaryVersion = first.payload.summaryVersion;
    const switched = await invoke({ focusSessionId: older.id, lastKnownSummaryVersion });
    strictEqual(switched.status, 200);
    strictEqual(switched.payload.focus.focusSessionId, older.id);
    strictEqual(Date.parse(switched.payload.focus.focusSessionUpdatedAt), Date.parse(older.updated_at));
    strictEqual(switched.payload.cloudUpdatedAt, newer.updated_at);
    strictEqual(switched.payload.degradedReasons.includes('summary-version-regressed'), false);
    strictEqual(switched.payload.summaryVersion === lastKnownSummaryVersion, false);

    const ambiguous = await invoke({ lastKnownSummaryVersion });
    strictEqual(ambiguous.payload.focus.focusSessionId, null);
    deepStrictEqual(ambiguous.payload.degradedReasons, ['ambiguous-active-session']);
    strictEqual(ambiguous.payload.cloudUpdatedAt, newer.updated_at);

    fixture.selectOpenSessions([older], closedAt, { ...newer, updated_at: closedAt });
    const closed = await invoke({ focusSessionId: newer.id, lastKnownSummaryVersion });
    strictEqual(closed.payload.focus.focusSessionId, null);
    deepStrictEqual(closed.payload.degradedReasons, ['selected-focus-session-unavailable']);
    strictEqual(closed.payload.cloudUpdatedAt, closedAt);

    const automaticAfterClose = await invoke({ lastKnownSummaryVersion });
    strictEqual(automaticAfterClose.payload.focus.focusSessionId, null);
    strictEqual(automaticAfterClose.payload.cloudUpdatedAt, closedAt);
    strictEqual(automaticAfterClose.payload.warnings.includes('no-focus-session'), true);

    const explicitAfterClose = await invoke({ focusSessionId: older.id, lastKnownSummaryVersion });
    strictEqual(explicitAfterClose.payload.focus.focusSessionId, older.id);
    strictEqual(explicitAfterClose.payload.cloudUpdatedAt, closedAt);
    strictEqual(fixture.queries.filter(url => url.pathname.endsWith('/widget_summary_wave1')).length, 6);
    strictEqual(fixture.queries.filter(url => url.pathname.endsWith('/focus_sessions')).length, 6);
  } finally {
    fixture.restore();
  }
});


Deno.test('Focus picker keeps the configured rate limit when the combined config query fails', async () => {
  const fixture = stage();
  try {
    fixture.failConfigBatch();
    const response = await invoke({ focusSessionListAfter: null });
    strictEqual(response.status, 200);
    const keys = fixture.queries.filter(url => url.pathname.endsWith('/app_config')).map(url => url.searchParams.get('key'));
    strictEqual(keys[0], 'in.(widget_capabilities,widget_limits)');
    deepStrictEqual(keys.slice(1).sort(), ['eq.widget_capabilities', 'eq.widget_limits']);
  } finally {
    fixture.restore();
  }
});

Deno.test('Focus and Gate share one bounded query for owner-visible project references', async () => {
  const fixture = stage('stable');
  try {
    const originalLog = console.log;
    const successTiming: unknown[] = [];
    console.log = (...args: unknown[]) => {
      const prefix = '[WidgetTelemetry] widget_summary_fetch_success ';
      const line = args[0];
      if (typeof line === 'string' && line.startsWith(prefix)) {
        successTiming.push(JSON.parse(line.slice(prefix.length)).extra);
      }
    };
    const { status, payload } = await invoke({ focusSessionId: sessions[0].id })
      .finally(() => { console.log = originalLog; });
    strictEqual(successTiming.length, 1);
    const timing = successTiming[0] as Record<string, number>;
    deepStrictEqual(Object.keys(timing).sort(), ['admissionMs', 'configMs', 'finalizeMs', 'hydrationMs']);
    strictEqual(Object.values(timing).every(value => Number.isInteger(value) && value >= 0 && value <= 600_000), true);
    strictEqual(status, 200);
    strictEqual(payload.focus.projectTitle, 'Original project');
    deepStrictEqual(payload.blackBox.previews.map((item: { projectTitle: string | null }) => item.projectTitle),
      ['Gate project', 'Original project', null]);
    const projects = fixture.queries.filter(url => url.pathname.endsWith('/projects'));
    deepStrictEqual(projects.map(url => url.searchParams.get('id')), ['in.(' + originalProject + ',' + gateProject + ')']);
  } finally {
    fixture.restore();
  }
});

Deno.test('a task moved since the Focus snapshot resolves its current authorized project', async () => {
  const fixture = stage('moved');
  try {
    const { status, payload } = await invoke({ focusSessionId: sessions[0].id });
    strictEqual(status, 200);
    strictEqual(payload.focus.projectId, currentProject);
    strictEqual(payload.focus.projectTitle, 'Current project');
    strictEqual(payload.focus.valid, true);
    strictEqual(payload.commandCenter.slots[0].projectTitle, 'Current project');
    const projects = fixture.queries.filter(url => url.pathname.endsWith('/projects'));
    deepStrictEqual(projects.map(url => url.searchParams.get('id')), [
      'in.(' + originalProject + ',' + gateProject + ')', 'in.(' + currentProject + ')',
    ]);
  } finally {
    fixture.restore();
  }
});

Deno.test('project hydration stops at the owner boundary and final binding fence', async () => {
  const fixture = stage('foreign');
  try {
    const excluded = await invoke({ focusSessionId: sessions[0].id });
    strictEqual(excluded.status, 200);
    strictEqual(excluded.payload.focus.valid, false);
    strictEqual(excluded.payload.focus.title, null);
    strictEqual(fixture.queries.filter(url => url.pathname.endsWith('/projects')).length, 1);

    fixture.failBinding();
    const rejected = await invoke({ focusSessionId: sessions[0].id });
    strictEqual(rejected.status, 401);
    strictEqual(rejected.payload.focus.taskId, null);
    strictEqual(rejected.payload.focus.title, null);
    strictEqual(rejected.payload.focus.valid, false);
    deepStrictEqual(rejected.payload.blackBox.previews ?? [], []);
  } finally {
    fixture.restore();
  }
});

Deno.test('Focus picker registers a pending FCM token after validating the device binding', async () => {
  const fixture = stage();
  fixture.enablePush();
  try {
    const result = await invoke({ supportsPush: true, pushToken: 'synthetic-fcm-token', focusSessionListAfter: null });
    strictEqual(result.status, 200);
    strictEqual(result.payload.pushTokenStatus, 'registered');
    strictEqual(result.payload.pushTokenRetryable, false);
    strictEqual(typeof result.payload.pushTokenAcceptedAt, 'string');
    strictEqual(fixture.pushTokenUpdates.length, 1);
    strictEqual(fixture.pushTokenUpdates[0].push_token, 'synthetic-fcm-token');
    strictEqual(typeof fixture.pushTokenUpdates[0].push_token_updated_at, 'string');
  } finally {
    fixture.restore();
  }
});

Deno.test('binding mismatch never commits a pending FCM token', async () => {
  const fixture = stage();
  fixture.enablePush();
  fixture.failBinding();
  try {
    const result = await invoke({ supportsPush: true, pushToken: 'synthetic-fcm-token', focusSessionListAfter: null });
    strictEqual(result.status, 401);
    strictEqual(fixture.pushTokenUpdates.length, 0);
    strictEqual(
      fixture.queries.some(url => url.pathname.endsWith('/finalize_widget_summary_binding_v2')),
      true,
    );
  } finally {
    fixture.restore();
  }
});

Deno.test('disabled push capability rejects a pending token before any token finalizer', async () => {
  const fixture = stage();
  try {
    const result = await invoke({ supportsPush: true, pushToken: 'synthetic-fcm-token', focusSessionListAfter: null });
    strictEqual(result.status, 200);
    strictEqual(result.payload.pushTokenStatus, 'rejected');
    strictEqual(result.payload.pushTokenRetryable, false);
    strictEqual(fixture.pushTokenUpdates.length, 0);
    strictEqual(
      fixture.queries.some(url => url.pathname.endsWith('/finalize_widget_summary_binding_v2')),
      false,
    );
  } finally {
    fixture.restore();
  }
});

Deno.test('workspace summary acknowledges a registered FCM token without retaining the missing-token warning', async () => {
  const fixture = stage();
  fixture.enablePush();
  try {
    const result = await invoke({ supportsPush: true, pushToken: 'synthetic-fcm-token' });
    strictEqual(result.status, 200);
    strictEqual(result.payload.pushTokenStatus, 'registered');
    strictEqual(result.payload.pushTokenRetryable, false);
    strictEqual(result.payload.degradedReasons.includes('push-token-missing'), false);
    strictEqual(result.payload.warnings.includes('open-app-to-restore-push'), false);
    strictEqual(fixture.pushTokenUpdates.length, 1);
  } finally {
    fixture.restore();
  }
});

Deno.test('Focus picker retains a pending FCM token when the guarded device update is unavailable', async () => {
  const fixture = stage();
  fixture.enablePush();
  fixture.failPushToken();
  try {
    const result = await invoke({ supportsPush: true, pushToken: 'synthetic-fcm-token', focusSessionListAfter: null });
    strictEqual(result.status, 200);
    strictEqual(result.payload.pushTokenStatus, 'retryable-failure');
    strictEqual(result.payload.pushTokenRetryable, true);
    strictEqual(result.payload.pushTokenAcceptedAt, undefined);
    strictEqual(fixture.pushTokenUpdates.length, 0);
  } finally {
    fixture.restore();
  }
});

Deno.test('widget-summary rejects a malformed push token without reading device state', async () => {
  const fixture = stage();
  try {
    const result = await invoke({ supportsPush: true, pushToken: ' padded-token', focusSessionListAfter: null });
    strictEqual(result.status, 400);
    strictEqual(result.payload.code, 'INVALID_PUSH_TOKEN');
    strictEqual(fixture.queries.length, 0);
  } finally {
    fixture.restore();
  }
});
