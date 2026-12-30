import { deepStrictEqual, strictEqual } from "node:assert/strict";

// Synthetic contract harness for widget-focus-action.
// It imports the real function module, captures its Deno.serve handler, and
// replaces network access with a deterministic in-memory Supabase stub.
// No production project, database, device, or business code is touched.

const SUPABASE_URL = "http://supabase.test";
const EDGE_URL = "http://edge.test/functions/v1/widget-focus-action";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const TASK_A = "44444444-4444-4444-8444-444444444444";
const TASK_B = "55555555-5555-4555-8555-555555555555";
const OPERATION_LEGACY = "66666666-6666-4666-8666-666666666666";
const OPERATION_MALFORMED = "77777777-7777-4777-8777-777777777777";
const OPERATION_STALE = "88888888-8888-4888-8888-888888888888";
const OPERATION_RECEIPT = "99999999-9999-4999-8999-999999999999";
const OPERATION_ORDER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OPERATION_STALE_REPLAY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OMIT_ORIGIN = Symbol("omit-origin");
const PROJECT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SECOND_SESSION_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

type Handler = (request: Request) => Response | Promise<Response>;
type RpcCall = { args: Record<string, unknown> };

Deno.env.set("SUPABASE_URL", SUPABASE_URL);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-only-not-a-secret");
Deno.env.set("ALLOWED_ORIGINS", "http://edge.test");
Deno.env.set("ALLOW_PREVIEW_ORIGINS", "true");

let deviceGeneration = 12;
let receiptProbe: unknown = { ok: false, code: "RECEIPT_NOT_FOUND" };
let applyResult: unknown = {
  ok: true,
  action: "complete-front",
  taskId: TASK_A,
  updatedAt: "2026-12-08T04:00:00.000Z",
};
let deviceReads = 0;
let focusSessionReads = 0;
let rpcCalls: RpcCall[] = [];
let activeSessionCount = 1;
let receiptSessionId = SESSION_ID;
let receiptReads = 0;
let focusFilters: URLSearchParams[] = [];

const activeSession = {
  id: SESSION_ID,
  user_id: USER_ID,
  started_at: "2026-12-08T03:00:00.000Z",
  ended_at: null,
  session_state: {
    focusMode: true,
    entries: [
      {
        taskId: TASK_A, status: "focusing", isMain: true, manualOrder: 0,
        sourceKind: "project-task", sourceProjectId: PROJECT_ID,
      },
      {
        taskId: TASK_B,
        sourceKind: "project-task", sourceProjectId: PROJECT_ID,
        status: "pending_start",
        isMain: false,
        manualOrder: 1,
      },
    ],
    session: {
      mainTaskId: TASK_A,
      comboSelectIds: [TASK_B],
      backupIds: [],
    },
    focusSessionState: {
      schemaVersion: 2,
      isActive: true,
      isFocusOverlayOn: true,
      commandCenterOrderIds: [TASK_A, TASK_B],
      commandCenterTasks: [
        { taskId: TASK_A, zone: "command", zoneIndex: 0, isMaster: true },
      ],
      comboSelectTasks: [
        { taskId: TASK_B, zone: "combo-select", zoneIndex: 0, isMaster: false },
      ],
      backupTasks: [],
    },
    savedAt: "2026-12-08T03:00:00.000Z",
  },
  updated_at: "2026-12-08T03:00:00.000Z",
};

let selectedSession = activeSession;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function resetScenario(): void {
  deviceGeneration = 12;
  receiptProbe = { ok: false, code: "RECEIPT_NOT_FOUND" };
  applyResult = {
    ok: true,
    action: "complete-front",
    taskId: TASK_A,
    updatedAt: "2026-12-08T04:00:00.000Z",
  };
  deviceReads = 0;
  focusSessionReads = 0;
  rpcCalls = [];
  activeSessionCount = 1;
  receiptSessionId = SESSION_ID;
  receiptReads = 0;
  focusFilters = [];
  selectedSession = activeSession;
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);

  if (url.origin !== SUPABASE_URL) {
    throw new Error(`Unexpected fetch origin: ${url.origin}`);
  }

  if (url.pathname === "/rest/v1/widget_devices") {
    deviceReads += 1;
    return jsonResponse({
      id: DEVICE_ID,
      user_id: USER_ID,
      secret_hash: "synthetic-secret-hash",
      token_hash: "synthetic-token-hash",
      binding_generation: deviceGeneration,
      revoked_at: null,
      expires_at: "2099-01-01T00:00:00.000Z",
    });
  }

  if (url.pathname === "/rest/v1/focus_sessions") {
    focusSessionReads += 1;
    focusFilters.push(url.searchParams);
    const filterId = url.searchParams.get("id");
    if (filterId) return jsonResponse(filterId === `eq.${SESSION_ID}` ? selectedSession : null);
    const other = { ...activeSession, id: SECOND_SESSION_ID };
    return jsonResponse(activeSessionCount === 1 ? [selectedSession] : [other, selectedSession]);
  }

  if (url.pathname === "/rest/v1/widget_focus_action_receipts") {
    receiptReads += 1;
    strictEqual(url.searchParams.get("user_id"), `eq.${USER_ID}`);
    return jsonResponse({ code: "42501", message: "permission denied for table widget_focus_action_receipts" }, 403);
  }

  if (url.pathname === "/rest/v1/rpc/apply_widget_focus_action") {
    const args = JSON.parse(await request.clone().text()) as Record<
      string,
      unknown
    >;
    rpcCalls.push({ args });
    if (args.p_apply === false) return jsonResponse(receiptProbe);
    const actionResult = args.p_action_result as Record<string, unknown>;
    return jsonResponse({ ...applyResult as object, ...actionResult, operationId: args.p_operation_id });
  }

  throw new Error(`Unexpected fetch target: ${url.pathname}`);
};

let capturedHandler: Handler | null = null;
const denoWithMutableServe = Deno as unknown as {
  serve: (
    handler: Handler,
    options?: { port?: number; hostname?: string },
  ) => void;
};
const originalServe = denoWithMutableServe.serve;
denoWithMutableServe.serve = (handler: Handler) => {
  capturedHandler = handler;
};

try {
  await import("./index.ts");
} finally {
  denoWithMutableServe.serve = originalServe;
}

if (!capturedHandler) {
  throw new Error("widget-focus-action did not register a Deno.serve handler");
}

const handleRequest = capturedHandler as Handler;

function focusRequest(body: unknown): Request {
  return new Request(EDGE_URL, {
    method: "POST",
    headers: {
      Authorization: "Bearer synthetic-widget-token",
      "Content-Type": "application/json",
      Origin: "http://edge.test",
    },
    body: JSON.stringify(body),
  });
}

function completeFrontBody(
  operationId: string,
  originBindingGeneration: unknown = OMIT_ORIGIN,
): Record<string, unknown> {
  return {
    action: "complete-front",
    taskId: TASK_A,
    operationId,
    ...(originBindingGeneration === OMIT_ORIGIN
      ? {}
      : { originBindingGeneration }),
  };
}

function canonicalReceipt(operationId = OPERATION_RECEIPT) {
  return {
    ok: true,
    operationId,
    action: "complete-front",
    taskId: TASK_A,
    mainTaskId: TASK_B,
    comboSelectIds: [],
    backupIds: [],
    updatedAt: "2026-12-08T03:30:00.000Z",
  };
}

Deno.test("widget-focus-action origin generation contract", async (t) => {
  try {
    await t.step("requires a durable operation ID before any business I/O", async () => {
      resetScenario();
      const response = await handleRequest(focusRequest({ action: "complete-front", taskId: TASK_A }));
      strictEqual(response.status, 400);
      strictEqual((await response.json()).code, "OPERATION_ID_REQUIRED");
      strictEqual(deviceReads, 0);
      strictEqual(rpcCalls.length, 0);
    });

    await t.step("Focus CORS admits the configured origin and exact Pages preview policy", async () => {
      for (const [origin, allowed] of [
        ["http://edge.test", true],
        ["https://test.nanoflow.pages.dev", true],
        ["https://nested.test.nanoflow.pages.dev", false],
        ["https://test.nanoflow.pages.dev:444", true],
        ["https://dde-test.vercel.app", false],
      ] as const) {
        const response = await handleRequest(new Request(EDGE_URL, { method: "OPTIONS", headers: { Origin: origin } }));
        strictEqual(response.status, 200);
        strictEqual(response.headers.get("Access-Control-Allow-Origin"), allowed ? origin : "http://edge.test");
      }
    });

    await t.step(
      "non-object request roots reject 400 without device/session/RPC writes",
      async () => {
        for (const root of [null, [], "body"]) {
          resetScenario();
          const response = await handleRequest(focusRequest(root));
          const body = await response.json() as Record<string, unknown>;

          strictEqual(response.status, 400);
          strictEqual(body.code, "INVALID_BODY");
          strictEqual(deviceReads, 0);
          strictEqual(focusSessionReads, 0);
          strictEqual(rpcCalls.length, 0);
        }
      },
    );

    const malformedOrigins: Array<[string, unknown]> = [
      ["explicit null", null],
      ["string", "12"],
      ["boolean", true],
      ["zero", 0],
      ["negative", -1],
      ["fraction", 1.5],
      ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
    ];

    for (const [label, malformedOrigin] of malformedOrigins) {
      await t.step(
        `malformed origin ${label} rejects 400 without session/RPC writes`,
        async () => {
          resetScenario();
          const response = await handleRequest(
            focusRequest(
              completeFrontBody(OPERATION_MALFORMED, malformedOrigin),
            ),
          );
          const body = await response.json() as Record<string, unknown>;

          strictEqual(response.status, 400);
          strictEqual(body.code, "INVALID_BINDING_GENERATION");
          strictEqual(deviceReads, 0);
          strictEqual(focusSessionReads, 0);
          strictEqual(rpcCalls.length, 0);
        },
      );
    }

    await t.step(
      "legacy request without originBindingGeneration remains accepted",
      async () => {
        resetScenario();
        const response = await handleRequest(
          focusRequest(completeFrontBody(OPERATION_LEGACY)),
        );
        const body = await response.json() as Record<string, unknown>;

        strictEqual(response.status, 200);
        strictEqual(body.ok, true);
        strictEqual(deviceReads, 1);
        strictEqual(focusSessionReads, 1);
        deepStrictEqual(rpcCalls.map((call) => call.args.p_apply), [
          false,
          true,
        ]);
        strictEqual(rpcCalls[0]?.args.p_binding_generation, 12);
        strictEqual(rpcCalls[1]?.args.p_binding_generation, 12);
      },
    );

    await t.step(
      "stale valid origin rejects a new operation before session/apply",
      async () => {
        resetScenario();
        const response = await handleRequest(
          focusRequest(completeFrontBody(OPERATION_STALE, 11)),
        );
        const body = await response.json() as Record<string, unknown>;

        strictEqual(response.status, 409);
        strictEqual(body.code, "BINDING_GENERATION_MISMATCH");
        strictEqual(deviceReads, 1);
        strictEqual(focusSessionReads, 0);
        strictEqual(rpcCalls.length, 0);
      },
    );

    await t.step(
      "stale origin canonical receipt is refused before receipt probe/replay",
      async () => {
        resetScenario();
        receiptProbe = canonicalReceipt();
        const response = await handleRequest(
          focusRequest(completeFrontBody(OPERATION_STALE_REPLAY, 11)),
        );
        const body = await response.json() as Record<string, unknown>;

        strictEqual(response.status, 409);
        strictEqual(body.code, "BINDING_GENERATION_MISMATCH");
        strictEqual(deviceReads, 1);
        strictEqual(focusSessionReads, 0);
        strictEqual(
          rpcCalls.length,
          0,
          "stale-origin replay must not probe/delete or apply the durable receipt",
        );
      },
    );

    await t.step(
      "matching valid origin replays canonical receipt before session/apply",
      async () => {
        resetScenario();
        const receipt = canonicalReceipt();
        receiptProbe = receipt;
        const response = await handleRequest(
          focusRequest(completeFrontBody(OPERATION_RECEIPT, 12)),
        );
        const body = await response.json() as Record<string, unknown>;

        strictEqual(response.status, 200);
        deepStrictEqual(body, receipt);
        strictEqual(deviceReads, 1);
        strictEqual(focusSessionReads, 0);
        strictEqual(rpcCalls.length, 1);
        strictEqual(rpcCalls[0]?.args.p_apply, false);
        strictEqual(rpcCalls[0]?.args.p_binding_generation, 12);
      },
    );

    await t.step(
      "matching valid origin uses probe, session, then apply on receipt miss",
      async () => {
        resetScenario();
        const response = await handleRequest(
          focusRequest(completeFrontBody(OPERATION_ORDER, 12)),
        );
        const body = await response.json() as Record<string, unknown>;

        strictEqual(response.status, 200);
        strictEqual(body.ok, true);
        strictEqual(deviceReads, 1);
        strictEqual(focusSessionReads, 1);
        deepStrictEqual(rpcCalls.map((call) => call.args.p_apply), [
          false,
          true,
        ]);
        strictEqual(rpcCalls[0]?.args.p_binding_generation, 12);
        strictEqual(rpcCalls[1]?.args.p_binding_generation, 12);
      },
    );

    await t.step("moves the secondary to the front while retaining the primary and task provenance", async () => {
      resetScenario();
      activeSessionCount = 2;
      const response = await handleRequest(focusRequest({
        action: "promote-secondary",
        focusSessionId: SESSION_ID,
        taskId: TASK_B,
        operationId: OPERATION_ORDER,
        originBindingGeneration: 12,
      }));
      const body = await response.json();
      strictEqual(response.status, 200, JSON.stringify(body));
      strictEqual(body.operationId, OPERATION_ORDER);
      strictEqual(body.taskId, TASK_B);
      strictEqual(body.mainTaskId, TASK_A);
      deepStrictEqual(body.comboSelectIds, [TASK_B]);
      strictEqual(focusFilters[0]?.get("id"), `eq.${SESSION_ID}`);
      strictEqual(focusFilters[0]?.get("user_id"), `eq.${USER_ID}`);
      strictEqual(rpcCalls[0]?.args.p_focus_session_id, SESSION_ID);
      const apply = rpcCalls[1]?.args;
      strictEqual(apply?.p_focus_session_id, SESSION_ID);
      strictEqual(apply?.p_task_patch_id, null);
      const snapshot = apply?.p_next_session_state as typeof activeSession.session_state;
      const promoted = snapshot.entries.find(entry => entry.taskId === TASK_B);
      strictEqual(promoted?.sourceProjectId, PROJECT_ID);
      strictEqual(promoted?.sourceKind, "project-task");
      strictEqual(promoted?.status, "focusing");
      strictEqual(promoted?.manualOrder, 0);
    });

    await t.step("sends absolute wait minutes and matching task/session to durable apply", async () => {
      resetScenario();
      const actionAt = "2026-12-08T04:00:00.000Z";
      const response = await handleRequest(focusRequest({
        action: "wait-front", taskId: TASK_A, focusSessionId: SESSION_ID,
        operationId: OPERATION_LEGACY, waitMinutes: 60, originBindingGeneration: 12,
        actionAt, focusSessionUpdatedAt: activeSession.updated_at,
      }));
      const body = await response.json();
      strictEqual(response.status, 200, JSON.stringify(body));
      strictEqual(body.operationId, OPERATION_LEGACY);
      strictEqual(body.action, "wait-front");
      const apply = rpcCalls[1]?.args;
      strictEqual(apply?.p_wait_minutes, 60);
      strictEqual(apply?.p_task_patch_kind, "wait");
      strictEqual(apply?.p_task_patch_wait_minutes, 60);
      strictEqual(apply?.p_task_patch_id, TASK_A);
      strictEqual(apply?.p_focus_session_id, SESSION_ID);
      const snapshot = apply?.p_next_session_state as typeof activeSession.session_state;
      const suspended = snapshot.entries.find(entry => entry.taskId === TASK_A);
      strictEqual(suspended?.status, "suspended_waiting");
      strictEqual((suspended as { waitStartedAt?: string } | undefined)?.waitStartedAt, actionAt);
      strictEqual((suspended as { waitEndAt?: string } | undefined)?.waitEndAt, "2026-12-08T05:00:00.000Z");
      strictEqual(Date.parse(String(apply?.p_action_now)) > Date.parse("2026-12-08T05:00:00.000Z"), true);
    });

    await t.step("rejects a future durable wait action time", async () => {
      resetScenario();
      const response = await handleRequest(focusRequest({
        action: "wait-front", taskId: TASK_A, focusSessionId: SESSION_ID,
        operationId: OPERATION_LEGACY, waitMinutes: 60, originBindingGeneration: 12,
        actionAt: "2099-01-01T00:00:00.000Z",
      }));
      const body = await response.json();
      strictEqual(response.status, 400, JSON.stringify(body));
      strictEqual(body.code, "INVALID_ACTION_TIMESTAMP");
      deepStrictEqual(rpcCalls, []);
    });

    await t.step("rejects an action time from before the selected Focus session without applying", async () => {
      resetScenario();
      const response = await handleRequest(focusRequest({
        action: "wait-front", taskId: TASK_A, focusSessionId: SESSION_ID,
        operationId: OPERATION_LEGACY, waitMinutes: 60, originBindingGeneration: 12,
        actionAt: "2026-12-08T02:59:59Z", focusSessionUpdatedAt: activeSession.updated_at,
      }));
      const body = await response.json();
      strictEqual(response.status, 400, JSON.stringify(body));
      strictEqual(body.code, "INVALID_ACTION_TIMESTAMP");
      deepStrictEqual(rpcCalls.map(call => call.args.p_apply), [false]);
    });

    await t.step("a PWA primary switch rejects the queued wait for the old front", async () => {
      resetScenario();
      const state = activeSession.session_state;
      const primary = { ...state.entries[1]!, status: "focusing", isMain: true, manualOrder: 0 };
      const previous = { ...state.entries[0]!, status: "stalled", isMain: false, manualOrder: 1 };
      selectedSession = {
        ...activeSession,
        session_state: {
          ...state,
          entries: [primary, previous],
          session: { ...state.session, mainTaskId: TASK_B, comboSelectIds: [TASK_A] },
          focusSessionState: {
            ...state.focusSessionState,
            commandCenterOrderIds: [TASK_B, TASK_A],
            commandCenterTasks: [{ taskId: TASK_B, zone: "command", zoneIndex: 0, isMaster: true }],
            comboSelectTasks: [{ taskId: TASK_A, zone: "combo-select", zoneIndex: 0, isMaster: false }],
          },
        },
      };
      const response = await handleRequest(focusRequest({
        action: "wait-front", taskId: TASK_A, focusSessionId: SESSION_ID,
        operationId: OPERATION_LEGACY, waitMinutes: 60, originBindingGeneration: 12,
      }));
      const body = await response.json();
      strictEqual(response.status, 409, JSON.stringify(body));
      strictEqual(body.code, "FOCUS_TARGET_CHANGED");
      deepStrictEqual(rpcCalls.map(call => call.args.p_apply), [false]);
    });

    await t.step("a PWA A-to-B-to-A switch cannot revive a queued wait", async () => {
      resetScenario();
      selectedSession = { ...activeSession, updated_at: "2026-12-08T03:01:00.123457+00:00" };
      const response = await handleRequest(focusRequest({
        action: "wait-front", taskId: TASK_A, focusSessionId: SESSION_ID,
        operationId: OPERATION_LEGACY, waitMinutes: 5, originBindingGeneration: 12,
        actionAt: "2026-12-08T03:01:00.123Z", focusSessionUpdatedAt: "2026-12-08T03:01:00.123456+00:00",
      }));
      const body = await response.json();
      strictEqual(response.status, 409, JSON.stringify(body));
      strictEqual(body.code, "FOCUS_SESSION_REVISION_CHANGED");
      deepStrictEqual(rpcCalls.map(call => call.args.p_apply), [false]);
    });

    await t.step("a timestamped wait without its original revision does not apply", async () => {
      resetScenario();
      const response = await handleRequest(focusRequest({
        action: "wait-front", taskId: TASK_A, focusSessionId: SESSION_ID,
        operationId: OPERATION_LEGACY, waitMinutes: 5, originBindingGeneration: 12,
        actionAt: "2026-12-08T04:00:00Z",
      }));
      strictEqual(response.status, 409);
      strictEqual((await response.json()).code, "FOCUS_SESSION_REVISION_CHANGED");
      deepStrictEqual(rpcCalls.map(call => call.args.p_apply), [false]);
    });

    await t.step("a settled wait returns its original receipt even after the session changed", async () => {
      resetScenario();
      const deadline = "2026-12-08T03:06:00.000Z";
      selectedSession = { ...activeSession, updated_at: "2026-12-08T03:10:00.000Z" };
      receiptProbe = { ...canonicalReceipt(), action: "wait-front", taskId: TASK_A, waitEndAt: deadline,
        receiptFocusSessionId: SESSION_ID };
      const response = await handleRequest(focusRequest({
        action: "wait-front", taskId: TASK_A, focusSessionId: SESSION_ID,
        operationId: OPERATION_RECEIPT, waitMinutes: 5, originBindingGeneration: 12,
        actionAt: "2026-12-08T03:01:00Z", focusSessionUpdatedAt: activeSession.updated_at,
      }));
      strictEqual(response.status, 200);
      strictEqual((await response.json()).waitEndAt, deadline);
      strictEqual(focusSessionReads, 0);
      deepStrictEqual(rpcCalls.map(call => call.args.p_apply), [false]);
    });


    for (const action of ["complete-front", "wait-front"] as const) {
      for (const waitingStatus of ["suspended_waiting", "wait_finished"] as const) {
        await t.step(`${action} preserves ${waitingStatus} and focuses the ready successor`, async () => {
          resetScenario();
          const nextId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
          const session = selectedSession.session_state;
          const waitEndAt = "2099-01-01T00:05:00.000Z";
          const entries = [
            session.entries[0]!,
            { ...session.entries[1]!, status: waitingStatus, waitMinutes: 5,
              waitStartedAt: "2099-01-01T00:00:00.000Z", waitEndAt },
            { ...session.entries[1]!, taskId: nextId, manualOrder: 2 },
          ];
          selectedSession = {
            ...activeSession,
            session_state: {
              ...session, entries,
              session: { ...session.session, comboSelectIds: [TASK_B, nextId] },
              focusSessionState: { ...session.focusSessionState, commandCenterOrderIds: [TASK_A, TASK_B, nextId] },
            },
          };
          const response = await handleRequest(focusRequest({
            action, taskId: TASK_A, focusSessionId: SESSION_ID, operationId: OPERATION_LEGACY,
            originBindingGeneration: 12, ...(action === "wait-front" ? { waitMinutes: 60 } : {}),
          }));
          strictEqual(response.status, 200, await response.text());
          const snapshot = rpcCalls[1]?.args.p_next_session_state as
            Omit<typeof activeSession.session_state, "entries"> & { entries: typeof entries };
          const retained = snapshot.entries.find(entry => entry.taskId === TASK_B);
          strictEqual(retained?.status, waitingStatus);
          strictEqual(retained && "waitMinutes" in retained ? retained.waitMinutes : undefined, 5);
          strictEqual(retained && "waitEndAt" in retained ? retained.waitEndAt : undefined, waitEndAt);
          strictEqual(snapshot.entries.find(entry => entry.taskId === nextId)?.status, "focusing");
          strictEqual(snapshot.focusSessionState.commandCenterOrderIds[0], nextId);
          strictEqual(snapshot.session.mainTaskId, action === "complete-front" ? nextId : TASK_A);
        });
      }
    }

    await t.step("completion with only a waiting successor keeps the timer and leaves no automatic primary", async () => {
      resetScenario();
      const session = selectedSession.session_state;
      const waiting = { ...session.entries[1]!, status: "suspended_waiting", waitMinutes: 5,
        waitStartedAt: "2099-01-01T00:00:00.000Z", waitEndAt: "2099-01-01T00:05:00.000Z" };
      selectedSession = { ...activeSession, session_state: { ...session, entries: [session.entries[0]!, waiting] } };
      const response = await handleRequest(focusRequest(completeFrontBody(OPERATION_LEGACY, 12)));
      strictEqual(response.status, 200, await response.text());
      const snapshot = rpcCalls[1]?.args.p_next_session_state as typeof activeSession.session_state;
      strictEqual(snapshot.session.mainTaskId, null);
      strictEqual(snapshot.entries.find(entry => entry.taskId === TASK_B)?.status, waiting.status);
      strictEqual(snapshot.entries.some(entry => entry.status === "focusing"), false);
    });

    await t.step("rejects ambiguous legacy session instead of applying to the newest session", async () => {
      resetScenario();
      activeSessionCount = 2;
      const response = await handleRequest(focusRequest(completeFrontBody(OPERATION_ORDER, 12)));
      const body = await response.json();
      strictEqual(response.status, 409);
      strictEqual(body.code, "AMBIGUOUS_ACTIVE_SESSION");
      deepStrictEqual(rpcCalls.map(call => call.args.p_apply), [false]);
    });

    for (const [name, requestedId, status] of [
      ["same session", SESSION_ID, 200],
      ["other session", SECOND_SESSION_ID, 409],
    ] as const) {
      await t.step(`receipt inspection ${name} never loads editable state or applies again`, async () => {
        resetScenario();
        receiptProbe = requestedId === receiptSessionId
          ? { ...canonicalReceipt(), receiptFocusSessionId: receiptSessionId }
          : { ok: false, status: 409, code: "OPERATION_ID_CONFLICT" };
        const response = await handleRequest(focusRequest({
          action: "inspect-receipt", receiptAction: "complete-front", receiptOnly: true,
          taskId: TASK_A, focusSessionId: requestedId,
          operationId: OPERATION_RECEIPT, originBindingGeneration: 12,
        }));
        const body = await response.json();
        strictEqual(response.status, status, JSON.stringify(body));
        strictEqual(body.receiptOnly, true);
        strictEqual(body.operationId, OPERATION_RECEIPT);
        strictEqual(focusSessionReads, 0);
        strictEqual(receiptReads, 0);
        strictEqual("receiptFocusSessionId" in body, false);
        deepStrictEqual(rpcCalls.map(call => call.args.p_apply), [false]);
        strictEqual(rpcCalls[0]?.args.p_focus_session_id, requestedId);
      });
    }

    const postgresReceiptFixture = Deno.env.get("NANOFLOW_WIDGET_FOCUS_RECEIPT_SQL_FIXTURE");
    if (postgresReceiptFixture) {
      await t.step("serves the exact PostgreSQL receipt after widget re-registration", async () => {
        resetScenario();
        const { receiptFocusSessionId, ...receipt } = JSON.parse(postgresReceiptFixture);
        strictEqual(receiptFocusSessionId, "d117f0c0-0000-4000-8000-000000000301");
        strictEqual(receipt.operationId, "d117f0c0-0000-4000-8000-000000000504");
        strictEqual(receipt.taskId, "d117f0c0-0000-4000-8000-000000000201");
        receiptProbe = { ...receipt, receiptFocusSessionId };

        for (const inspect of [false, true]) {
          const response = await handleRequest(focusRequest({
            action: inspect ? "inspect-receipt" : "complete-front",
            ...(inspect ? { receiptAction: "complete-front", receiptOnly: true } : {}),
            operationId: receipt.operationId,
            taskId: receipt.taskId,
            focusSessionId: receiptFocusSessionId,
            originBindingGeneration: 12,
          }));
          const body = await response.json();
          strictEqual(response.status, 200, JSON.stringify(body));
          deepStrictEqual(body, inspect ? { ...receipt, receiptOnly: true } : receipt);
        }
        strictEqual(focusSessionReads, 0);
        strictEqual(receiptReads, 0);
        deepStrictEqual(rpcCalls.map(call => call.args.p_apply), [false, false]);
        deepStrictEqual(rpcCalls.map(call => call.args.p_focus_session_id), [receiptFocusSessionId, receiptFocusSessionId]);
      });
    }

    await t.step("explicit terminal rejection retains its status and requires no proof", async () => {
      resetScenario();
      receiptProbe = { ok: false, status: 409, code: "TASK_SOURCE_PROVENANCE_UNRESOLVED" };
      const response = await handleRequest(focusRequest({
        ...completeFrontBody(OPERATION_RECEIPT, 12), focusSessionId: SESSION_ID,
      }));
      const body = await response.json();
      strictEqual(response.status, 409);
      strictEqual(body.code, "TASK_SOURCE_PROVENANCE_UNRESOLVED");
      strictEqual("receiptFocusSessionId" in body, false);
      strictEqual(focusSessionReads, 0);
      strictEqual(receiptReads, 0);
      deepStrictEqual(rpcCalls.map(call => call.args.p_apply), [false]);
    });

    for (const [label, proof, status] of [
      ["older RPC without proof", undefined, 503],
      ["wrong proof", SECOND_SESSION_ID, 409],
    ] as const) {
      await t.step(`an explicit replay fails safely with ${label}`, async () => {
        resetScenario();
        receiptProbe = { ...canonicalReceipt(), receiptFocusSessionId: proof };
        const response = await handleRequest(focusRequest({
          ...completeFrontBody(OPERATION_RECEIPT, 12), focusSessionId: SESSION_ID,
        }));
        const body = await response.json();
        strictEqual(response.status, status, JSON.stringify(body));
        strictEqual(body.ok, false);
        strictEqual("receiptFocusSessionId" in body, false);
        strictEqual(focusSessionReads, 0);
        strictEqual(receiptReads, 0);
        deepStrictEqual(rpcCalls.map(call => call.args.p_apply), [false]);
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
