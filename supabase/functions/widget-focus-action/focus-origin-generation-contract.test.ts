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

type Handler = (request: Request) => Response | Promise<Response>;
type RpcCall = { args: Record<string, unknown> };

Deno.env.set("SUPABASE_URL", SUPABASE_URL);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-only-not-a-secret");
Deno.env.set("ALLOWED_ORIGINS", "http://edge.test");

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

const activeSession = {
  id: SESSION_ID,
  user_id: USER_ID,
  started_at: "2026-12-08T03:00:00.000Z",
  ended_at: null,
  session_state: {
    focusMode: true,
    entries: [
      { taskId: TASK_A, status: "focusing", isMain: true, manualOrder: 0 },
      {
        taskId: TASK_B,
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
    return jsonResponse(activeSession);
  }

  if (url.pathname === "/rest/v1/rpc/apply_widget_focus_action") {
    const args = JSON.parse(await request.clone().text()) as Record<
      string,
      unknown
    >;
    rpcCalls.push({ args });
    return jsonResponse(args.p_apply === false ? receiptProbe : applyResult);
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

function canonicalReceipt() {
  return {
    ok: true,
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
  } finally {
    globalThis.fetch = originalFetch;
  }
});
