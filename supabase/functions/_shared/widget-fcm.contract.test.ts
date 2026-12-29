import {
  FcmOAuthTokenError,
  getFcmAccessToken,
  isRetryableFcmOAuthStatus,
  resetFcmAccessTokenCacheForTests,
  sendFcmDataPush,
  type FcmPushFailureReason,
} from './widget-fcm.ts';

const fcmError = (errorCode: string) => ({
  '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
  errorCode,
});

const badRequest = {
  '@type': 'type.googleapis.com/google.rpc.BadRequest',
  fieldViolations: [{ field: 'message.data[0].value' }],
};

const cases: Array<{
  name: string;
  httpStatus: number;
  status: string;
  details?: unknown[];
  expected: FcmPushFailureReason;
}> = [
  { name: 'generic bad payload retains token', httpStatus: 400, status: 'INVALID_ARGUMENT', details: [badRequest], expected: 'provider-error' },
  { name: 'generic invalid argument retains token', httpStatus: 400, status: 'INVALID_ARGUMENT', expected: 'provider-error' },
  { name: 'generic missing provider resource retains token', httpStatus: 404, status: 'NOT_FOUND', expected: 'provider-error' },
  { name: 'structured missing registration invalidates token', httpStatus: 404, status: 'NOT_FOUND', details: [fcmError('UNREGISTERED')], expected: 'unregistered' },
  { name: 'structured invalid registration invalidates token', httpStatus: 400, status: 'INVALID_ARGUMENT', details: [fcmError('INVALID_ARGUMENT')], expected: 'invalid-token' },
  { name: 'conflicting payload and token diagnostics retain token', httpStatus: 400, status: 'INVALID_ARGUMENT', details: [fcmError('INVALID_ARGUMENT'), badRequest], expected: 'provider-error' },
  { name: 'quota responses retain token', httpStatus: 429, status: 'RESOURCE_EXHAUSTED', details: [fcmError('QUOTA_EXCEEDED')], expected: 'provider-quota-exceeded' },
  { name: 'request timeout provider failures retain token', httpStatus: 408, status: 'DEADLINE_EXCEEDED', expected: 'provider-unavailable' },
  { name: 'temporary provider failures retain token', httpStatus: 503, status: 'UNAVAILABLE', expected: 'provider-unavailable' },
];

Deno.test('FCM send classifies only structured token failures as invalidation candidates', async (test) => {
  for (const fixture of cases) {
    await test.step(fixture.name, async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = () => Promise.resolve(Response.json({
        error: { status: fixture.status, details: fixture.details },
      }, { status: fixture.httpStatus }));
      try {
        const result = await sendFcmDataPush({
          account: { projectId: 'fixture', clientEmail: 'fixture@example.test', privateKey: '' },
          accessToken: 'fixture-access',
          deviceToken: 'fixture-device',
          data: { type: 'widget_dirty' },
        });
        if (result.failure !== fixture.expected) {
          throw new Error(`Expected ${fixture.expected}, got ${result.failure}`);
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }
});

Deno.test('FCM OAuth transport failures keep only transient statuses retryable', () => {
  const cases: Array<[number | null, boolean]> = [
    [null, true],
    [408, true],
    [429, true],
    [500, true],
    [503, true],
    [400, false],
    [401, false],
    [403, false],
  ];
  for (const [statusCode, retryable] of cases) {
    if (isRetryableFcmOAuthStatus(statusCode) !== retryable) {
      throw new Error(`Unexpected OAuth retryability for ${statusCode}`);
    }
  }
  const permanent = new FcmOAuthTokenError('fixture-oauth-error', isRetryableFcmOAuthStatus(401), 401);
  if (permanent.retryable || permanent.statusCode !== 401) throw new Error('OAuth error classification was not retained');
});

Deno.test('invalid FCM service-account key material is a permanent OAuth configuration error', async () => {
  resetFcmAccessTokenCacheForTests();
  try {
    await getFcmAccessToken({
      projectId: 'fixture',
      clientEmail: 'fixture@example.test',
      privateKey: 'not-a-private-key',
    });
    throw new Error('invalid private key unexpectedly minted an OAuth token');
  } catch (error) {
    if (!(error instanceof FcmOAuthTokenError)
      || error.retryable !== false
      || error.statusCode !== null) {
      throw new Error('invalid private key was not classified as permanent configuration failure');
    }
  } finally {
    resetFcmAccessTokenCacheForTests();
  }
});

Deno.test('an expired fanout budget skips HTTP for a device waiting in the queue', async () => {
  const originalFetch = globalThis.fetch;
  let requestCount = 0;
  globalThis.fetch = () => {
    requestCount++;
    return Promise.resolve(Response.json({ name: 'unexpected-provider-call' }));
  };
  try {
    const result = await sendFcmDataPush({
      account: { projectId: 'fixture', clientEmail: 'fixture@example.test', privateKey: '' },
      accessToken: 'fixture-access',
      deviceToken: 'fixture-device',
      data: { type: 'widget_dirty' },
      signal: AbortSignal.abort(new DOMException('Synthetic provider timeout', 'TimeoutError')),
    });
    if (requestCount !== 0 || result.ok || result.failure !== 'provider-unavailable') {
      throw new Error('An expired deadline must leave the unsent device eligible for retry');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
