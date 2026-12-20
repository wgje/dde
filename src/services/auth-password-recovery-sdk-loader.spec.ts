import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdkState = vi.hoisted(() => ({
  attempts: 0,
  failure: null as Error | null,
  createClient: vi.fn(),
}));

vi.mock('@supabase/supabase-js', () => ({
  get createClient() {
    sdkState.attempts += 1;
    if (sdkState.failure) throw sdkState.failure;
    return sdkState.createClient;
  },
}));

async function loadFreshLoader() {
  vi.resetModules();
  return await import('./auth-password-recovery-sdk-loader');
}

describe('auth-password-recovery-sdk-loader', () => {
  beforeEach(() => {
    sdkState.attempts = 0;
    sdkState.failure = null;
    sdkState.createClient.mockReset();
  });

  it('shares one module load across concurrent callers', async () => {
    const { loadPasswordRecoveryCreateClient } = await loadFreshLoader();

    const [first, second] = await Promise.all([
      loadPasswordRecoveryCreateClient(),
      loadPasswordRecoveryCreateClient(),
    ]);

    expect(first).toBe(sdkState.createClient);
    expect(second).toBe(sdkState.createClient);
    expect(sdkState.attempts).toBe(1);
  });

  it('clears a rejected module load so a later caller can retry', async () => {
    const { loadPasswordRecoveryCreateClient } = await loadFreshLoader();
    const failure = new Error('SDK chunk unavailable');
    sdkState.failure = failure;

    await expect(loadPasswordRecoveryCreateClient()).rejects.toBe(failure);
    sdkState.failure = null;
    await expect(loadPasswordRecoveryCreateClient()).resolves.toBe(sdkState.createClient);
    expect(sdkState.attempts).toBe(2);
  });
});
