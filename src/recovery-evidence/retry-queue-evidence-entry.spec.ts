import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RetryQueueRawEvidencePackage,
  RetryQueueRawFenceEvidence,
  RetryQueueRawFenceSection,
  RetryQueueRawSourceEvidence,
} from '../services/retry-queue-raw-evidence';
import {
  isEvidenceIncomplete,
  isRecoveryEvidencePreview,
  resolveRecoveryEvidencePreviewState,
  runRecoveryEvidenceEntry,
  type RecoveryEvidenceDeps,
} from './retry-queue-evidence-entry';

const OWNER_ID = '11111111-1111-1111-1111-111111111111';

function source(
  name: RetryQueueRawSourceEvidence['source'],
  overrides: Partial<RetryQueueRawSourceEvidence> = {},
): RetryQueueRawSourceEvidence {
  return {
    source: name,
    readStatus: 'parsed',
    ownerStatus: 'owner-proven',
    items: [],
    itemCount: 1,
    ownerItemCount: 1,
    foreignItemCount: 0,
    unknownOwnerItemCount: 0,
    unsupportedItemCount: 0,
    rawTextIncluded: false,
    ...overrides,
  };
}

function evidence(overrides: Partial<RetryQueueRawEvidencePackage> = {}): RetryQueueRawEvidencePackage {
  return {
    schemaVersion: 1,
    exportKind: 'retry-queue-raw-evidence',
    restorable: false,
    selection: 'none',
    ownerUserId: OWNER_ID,
    exportedAt: '2026-12-14T00:00:00.000Z',
    reason: 'retry-queue-export-divergence',
    sources: {
      indexedDB: source('indexedDB'),
      localStorage: source('localStorage'),
    },
    coverage: { ownerScoped: true, bothSourcesRead: true },
    ...overrides,
  };
}

function fenceSource(source: 'localStorage' | 'sessionStorage'): RetryQueueRawFenceEvidence {
  return { source, readStatus: 'missing', ownerStatus: 'unverified', fence: null, rawTextIncluded: false };
}

function v2Fences(overrides: Partial<RetryQueueRawFenceSection> = {}): RetryQueueRawFenceSection {
  return {
    localStorage: fenceSource('localStorage'),
    sessionStorage: fenceSource('sessionStorage'),
    coverage: {
      bothStoragesRead: true,
      ownerScoped: true,
      present: false,
      orphanStatus: 'unverified',
      divergence: { state: 'none', localRecordedAt: null, sessionRecordedAt: null },
      state: 'clear',
      foreignFenceCount: 0,
    },
    ...overrides,
  };
}

function deps(overrides: Partial<RecoveryEvidenceDeps> = {}): RecoveryEvidenceDeps {
  return {
    verifyOwner: vi.fn(async () => ({ ok: true as const, ownerUserId: OWNER_ID, expiresAt: null, isCurrent: () => true })),
    readEvidence: vi.fn(async () => evidence()),
    download: vi.fn(),
    ...overrides,
  };
}

function byTestId(testId: string): HTMLElement {
  const element = document.querySelector(`[data-testid="${testId}"]`);
  if (!(element instanceof HTMLElement)) throw new Error(`Missing test id: ${testId}`);
  return element;
}

beforeEach(() => {
  document.body.innerHTML = '<div id="recovery-evidence-root"></div>';
});

describe('isEvidenceIncomplete v2 fence coverage', () => {
  it('keeps divergence/orphan as known states and only flags unreadable or foreign fences', () => {
    const base = evidence({ schemaVersion: 2, fences: v2Fences() });
    expect(isEvidenceIncomplete(evidence())).toBe(false);
    expect(isEvidenceIncomplete(base)).toBe(false);

    expect(isEvidenceIncomplete(evidence({
      schemaVersion: 2,
      fences: v2Fences({
        coverage: {
          ...v2Fences().coverage,
          state: 'divergent',
          divergence: { state: 'recordedAt', localRecordedAt: 10, sessionRecordedAt: 20 },
        },
      }),
    }))).toBe(false);

    expect(isEvidenceIncomplete(evidence({
      schemaVersion: 2,
      fences: v2Fences({
        coverage: { ...v2Fences().coverage, state: 'orphan', orphanStatus: 'orphan' },
      }),
    }))).toBe(false);

    expect(isEvidenceIncomplete(evidence({
      schemaVersion: 2,
      fences: v2Fences({
        sessionStorage: { ...fenceSource('sessionStorage'), readStatus: 'read-error' },
        coverage: { ...v2Fences().coverage, state: 'unreadable', bothStoragesRead: false },
      }),
    }))).toBe(true);

    expect(isEvidenceIncomplete(evidence({
      schemaVersion: 2,
      fences: v2Fences({
        coverage: { ...v2Fences().coverage, ownerScoped: false, foreignFenceCount: 1 },
      }),
    }))).toBe(true);

    expect(isEvidenceIncomplete(evidence({ schemaVersion: 2, fences: undefined }))).toBe(true);
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('isRecoveryEvidencePreview', () => {
  it('matches only the explicit fixture parameter', () => {
    expect(isRecoveryEvidencePreview('?preview=fixture')).toBe(true);
    expect(isRecoveryEvidencePreview('?preview=real')).toBe(false);
    expect(isRecoveryEvidencePreview('?preview=fixture-result')).toBe(true);
    expect(isRecoveryEvidencePreview('')).toBe(false);
  });
});

describe('runRecoveryEvidenceEntry', () => {
  it('renders the fixture without auth, fetch, storage, reader, or download', async () => {
    const fake = deps();
    await runRecoveryEvidenceEntry({ preview: true, deps: fake });

    expect(document.body.textContent).toContain('示例模式');
    expect(document.body.textContent).toContain('不会读取真实会话');
    expect(fake.verifyOwner).not.toHaveBeenCalled();
    expect(fake.readEvidence).not.toHaveBeenCalled();
    expect(fake.download).not.toHaveBeenCalled();
    expect((byTestId('recovery-evidence-export') as HTMLButtonElement).disabled).toBe(true);
    expect(getComputedStyle(byTestId('recovery-evidence-preview-badge')).display).toBe('inline-block');
  });

  it('reads with the verified owner and downloads only on explicit click', async () => {
    const fake = deps();
    await runRecoveryEvidenceEntry({ preview: false, deps: fake });

    expect(fake.readEvidence).toHaveBeenCalledTimes(1);
    expect(fake.readEvidence).toHaveBeenCalledWith(OWNER_ID);
    expect(fake.download).not.toHaveBeenCalled();
    expect(byTestId('recovery-evidence-auth').textContent).toContain('已确认');
    expect((byTestId('recovery-evidence-preview-badge') as HTMLElement).hidden).toBe(true);
    expect(getComputedStyle(byTestId('recovery-evidence-preview-badge')).display).toBe('none');

    const button = byTestId('recovery-evidence-export') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    button.click();

    expect(fake.download).toHaveBeenCalledTimes(1);
    expect(fake.download).toHaveBeenCalledWith(expect.objectContaining({
      restorable: false,
      selection: 'none',
      ownerUserId: OWNER_ID,
    }));
    expect(button.disabled).toBe(true);
    expect(byTestId('recovery-evidence-status').textContent).toContain('已发起下载');
  });

  it('marks partial coverage as inspect-only without auto-selecting a side', async () => {
    const partial = evidence({
      sources: {
        indexedDB: source('indexedDB', { readStatus: 'partial', ownerStatus: 'mixed', foreignItemCount: 1 }),
        localStorage: source('localStorage'),
      },
      coverage: { ownerScoped: false, bothSourcesRead: false },
    });
    const fake = deps({ readEvidence: vi.fn(async () => partial) });
    await runRecoveryEvidenceEntry({ preview: false, deps: fake });

    expect(byTestId('recovery-evidence-notice').textContent).toContain('读取不完整');
    expect(byTestId('recovery-evidence-coverage').textContent).toContain('不完整');
    expect((byTestId('recovery-evidence-export') as HTMLButtonElement).disabled).toBe(false);
  });

  it('stops before reading when auth fails', async () => {
    const fake = deps({
      verifyOwner: vi.fn(async () => ({ ok: false as const, code: 'missing-session' as const, message: '未找到当前登录会话。' })),
    });
    await runRecoveryEvidenceEntry({ preview: false, deps: fake });

    expect(fake.readEvidence).not.toHaveBeenCalled();
    expect(byTestId('recovery-evidence-status').textContent).toContain('未找到当前登录会话');
    expect((byTestId('recovery-evidence-export') as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows a read failure without exposing payload details', async () => {
    const fake = deps({
      readEvidence: vi.fn(async () => { throw new Error('payload-secret'); }),
    });
    await runRecoveryEvidenceEntry({ preview: false, deps: fake });

    const text = byTestId('recovery-evidence-status').textContent ?? '';
    expect(text).toContain('读取失败');
    expect(text).not.toContain('payload-secret');
    expect((byTestId('recovery-evidence-export') as HTMLButtonElement).disabled).toBe(true);
  });
});
describe('recovery evidence session fence', () => {
  it('stops before rendering evidence when the session changes during read', async () => {
    let current = true;
    const fake = deps({
      verifyOwner: vi.fn(async () => ({
        ok: true as const,
        ownerUserId: OWNER_ID,
        expiresAt: null,
        isCurrent: () => current,
      })),
      readEvidence: vi.fn(async () => {
        current = false;
        return evidence();
      }),
    });

    await runRecoveryEvidenceEntry({ preview: false, deps: fake });

    const status = byTestId('recovery-evidence-status').textContent ?? '';
    expect(status).toContain('会话在读取期间已变化');
    expect((byTestId('recovery-evidence-export') as HTMLButtonElement).disabled).toBe(true);
  });

  it('rechecks the fence before download and refuses a changed session', async () => {
    let current = true;
    const fake = deps({
      verifyOwner: vi.fn(async () => ({
        ok: true as const,
        ownerUserId: OWNER_ID,
        expiresAt: null,
        isCurrent: () => current,
      })),
    });

    await runRecoveryEvidenceEntry({ preview: false, deps: fake });
    current = false;
    (byTestId('recovery-evidence-export') as HTMLButtonElement).click();

    expect(fake.download).not.toHaveBeenCalled();
    expect(byTestId('recovery-evidence-status').textContent).toContain('会话已变化');
  });
});
describe('recovery evidence preview states', () => {
  it('renders a before state without reading or downloading', async () => {
    const fake = deps();
    await runRecoveryEvidenceEntry({ preview: true, previewState: 'before', deps: fake });

    expect(byTestId('recovery-evidence-auth').textContent).toBe('未读取');
    expect(byTestId('recovery-evidence-idb').textContent).toBe('未读取');
    expect((byTestId('recovery-evidence-export') as HTMLButtonElement).disabled).toBe(true);
    expect(fake.download).not.toHaveBeenCalled();
  });

  it('renders a result state with the same DOM renderer but no download', async () => {
    const fake = deps();
    await runRecoveryEvidenceEntry({ preview: true, previewState: 'result', deps: fake });

    expect(byTestId('recovery-evidence-auth').textContent).toBe('已确认');
    expect(byTestId('recovery-evidence-idb').textContent).toContain('部分');
    expect(byTestId('recovery-evidence-notice').textContent).toContain('结果仅展示');
    expect((byTestId('recovery-evidence-export') as HTMLButtonElement).disabled).toBe(true);
    expect(fake.verifyOwner).not.toHaveBeenCalled();
    expect(fake.readEvidence).not.toHaveBeenCalled();
    expect(fake.download).not.toHaveBeenCalled();
  });

  it('resolves explicit before/result query states', () => {
    expect(resolveRecoveryEvidencePreviewState('?preview=fixture&state=result')).toBe('result');
    expect(resolveRecoveryEvidencePreviewState('?preview=fixture-result')).toBe('result');
    expect(resolveRecoveryEvidencePreviewState('?preview=fixture&state=before')).toBe('before');
  });
});

describe('recovery evidence completeness predicate', () => {
  it('never shows complete while the notice says incomplete', async () => {
    const inconsistent = evidence({
      sources: {
        indexedDB: source('indexedDB', { readStatus: 'missing', ownerStatus: 'unverified' }),
        localStorage: source('localStorage'),
      },
      coverage: { ownerScoped: true, bothSourcesRead: true },
    });
    const fake = deps({ readEvidence: vi.fn(async () => inconsistent) });
    await runRecoveryEvidenceEntry({ preview: false, deps: fake });

    expect(byTestId('recovery-evidence-coverage').textContent).toContain('不完整');
    expect(byTestId('recovery-evidence-notice').textContent).toContain('读取不完整');
  });

  it('does not render the owner UUID in the auth line', async () => {
    const fake = deps();
    await runRecoveryEvidenceEntry({ preview: false, deps: fake });
    const authText = byTestId('recovery-evidence-auth').textContent ?? '';
    expect(authText).toBe('已确认');
    expect(authText).not.toContain(OWNER_ID);
  });
});
describe('recovery evidence read deadline', () => {
  it('times out a never-settling readEvidence with an explicit error', async () => {
    vi.useFakeTimers();
    const fake = deps({
      readEvidence: vi.fn(() => new Promise<RetryQueueRawEvidencePackage>(() => undefined)),
    });

    const pending = runRecoveryEvidenceEntry({ preview: false, deps: fake, readTimeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    await pending;

    expect(byTestId('recovery-evidence-status').textContent).toContain('读取超时');
    expect((byTestId('recovery-evidence-export') as HTMLButtonElement).disabled).toBe(true);
  });
});