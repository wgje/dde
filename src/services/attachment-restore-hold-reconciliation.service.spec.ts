import { afterEach, describe, expect, it } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { AuthService } from './auth.service';
import {
  AttachmentRestoreHoldService,
  type AttachmentRestoreHoldAbandonInput,
  type AttachmentRestoreHoldReleaseInput,
  type AttachmentRestoreHoldReleaseResult,
  type AttachmentRestoreHoldEvidenceResult,
} from './attachment-restore-hold.service';
import {
  AttachmentRestoreHoldRegistryConflictError,
  AttachmentRestoreHoldRegistryService,
} from './attachment-restore-hold-registry.service';
import type { AttachmentRestoreHoldRegistryRecord, AttachmentRestoreHoldRegistryListOptions } from './attachment-restore-hold-registry.types';
import { AttachmentRestoreHoldReconciliationService } from './attachment-restore-hold-reconciliation.service';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER_OWNER = '99999999-9999-4999-8999-999999999999';
const RUN = '22222222-2222-4222-8222-222222222222';
const FENCE = 'generation-1:owner:';
const DIGEST = 'a'.repeat(64);
const OBSERVED = 'b'.repeat(64);
const ISO = '2026-12-13T00:00:00.000Z';

function makeRecord(overrides: Partial<AttachmentRestoreHoldRegistryRecord> = {}): AttachmentRestoreHoldRegistryRecord {
  return {
    schemaVersion: 1,
    key: `${OWNER}:${RUN}`,
    ownerUserId: OWNER,
    runId: RUN,
    actionQueueRestoreRunId: 'queue-run-1',
    sourceKind: 'local-file',
    sourceChecksum: 'sha256:' + 'c'.repeat(64),
    phase: 'restored-local',
    origin: 'live',
    expectedDigest: DIGEST,
    observedDigest: DIGEST,
    objectCount: 2,
    missingCount: 0,
    completedBatches: 1,
    totalBatches: 1,
    failedBatchIndex: null,
    createdAt: ISO,
    updatedAt: ISO,
    lastObservedAt: ISO,
    lastError: null,
    release: null,
    abandonEvidence: null,
    serverState: 'holding',
    conflict: null,
    conflicts: [],
    history: [
      { at: ISO, phase: 'held', code: 'begin' },
      { at: ISO, phase: 'restored-local', code: 'restore-completed' },
    ],
    revision: 3,
    ...overrides,
  };
}

function releasedResult(mode: 'published' | 'abandoned' | 'settled' = 'published'): AttachmentRestoreHoldReleaseResult {
  return { kind: 'released', runId: RUN, payloadDigest: DIGEST, objectCount: 2, releasedAt: ISO, mode };
}

type CapturedRelease = {
  mode: 'published' | 'abandoned' | 'settled';
  input: AttachmentRestoreHoldReleaseInput & { evidence?: AttachmentRestoreHoldAbandonInput['evidence'] };
};

function fakeHolds(result: AttachmentRestoreHoldReleaseResult | (() => Promise<AttachmentRestoreHoldReleaseResult>)) {
  const calls: CapturedRelease[] = [];
  const resolve = async () => (typeof result === 'function' ? await result() : result);
  return {
    calls,
    async readRunEvidence(): Promise<AttachmentRestoreHoldEvidenceResult> { return { kind: 'unknown', reason: 'not-configured' }; },
    async releasePublished(input: AttachmentRestoreHoldReleaseInput) {
      calls.push({ mode: 'published', input });
      return await resolve();
    },
    async releaseAbandoned(input: AttachmentRestoreHoldAbandonInput) {
      calls.push({ mode: 'abandoned', input });
      return await resolve();
    },
    async releaseSettled(input: AttachmentRestoreHoldReleaseInput) {
      calls.push({ mode: 'settled', input });
      return await resolve();
    },
  };
}

function fakeRegistry(initial: AttachmentRestoreHoldRegistryRecord | null) {
  let current = initial;
  const calls: string[] = [];
  const releases: AttachmentRestoreHoldReleaseResult[] = [];
  let prepareGate: Promise<void> | null = null;
  let recordFailure: Error | null = null;
  let rearmFailure: Error | null = null;
  const registry = {
    calls,
    releases,
    current: () => current,
    setPrepareGate(gate: Promise<void>) { prepareGate = gate; },
    failRecordRelease(error: Error) { recordFailure = error; },
    failRearm(error: Error) { rearmFailure = error; },
    async find() { calls.push('find'); return current; },
    async prepareRelease(input: { mode: 'published' | 'abandoned' | 'settled' }) {
      calls.push(`prepare:${input.mode}`);
      if (prepareGate) await prepareGate;
      if (!current) throw new Error('missing record');
      if (!['restored-local', 'abandon-pending', 'release-pending'].includes(current.phase)) {
        throw new AttachmentRestoreHoldRegistryConflictError('release requires manual reconciliation');
      }
      current = {
        ...current,
        phase: 'release-pending',
        revision: current.revision + 1,
        history: [...current.history, { at: ISO, phase: 'release-pending', code: `release-requested-${input.mode}` }],
      };
      return current;
    },
    async recordRelease(input: { mode: 'published' | 'abandoned' | 'settled'; result: AttachmentRestoreHoldReleaseResult }) {
      calls.push(`record:${input.result.kind}`);
      if (recordFailure) throw recordFailure;
      if (!current) throw new Error('missing record');
      releases.push(input.result);
      const released = input.result.kind === 'released' || input.result.kind === 'already-released';
      const phase = released
        ? 'released'
        : input.result.kind === 'unknown' && input.result.mayHaveCommitted ? 'needs-review' : 'release-pending';
      current = {
        ...current,
        phase: released && input.mode !== 'published' ? input.mode : phase,
        release: released ? { mode: input.mode, requestedAt: ISO, result: input.result.kind,
          releasedAt: 'releasedAt' in input.result ? input.result.releasedAt : null, objectCount: 2 } as AttachmentRestoreHoldRegistryRecord['release'] : current.release,
        serverState: released ? 'released' : current.serverState,
        revision: current.revision + 1,
      };
      return current;
    },
    async reconcileServerRelease(input: { mode: 'published' | 'abandoned' | 'settled'; result: AttachmentRestoreHoldReleaseResult }) {
      calls.push('reconcile-server');
      return await registry.recordRelease(input);
    },
    async rearmReleaseAfterHolding(input: { mode: 'abandoned'; expectedRevision: number; expectedDigest: string;
      observed: { state: 'holding'; runId: string; payloadDigest: string; objectCount: number } }) {
      calls.push('rearm:abandoned');
      if (rearmFailure) throw rearmFailure;
      if (!current) throw new Error('missing record');
      if (current.revision !== input.expectedRevision || current.expectedDigest !== input.expectedDigest
        || current.release?.mode !== 'abandoned' || !current.abandonEvidence
        || !['needs-review', 'release-pending'].includes(current.phase)
        || input.observed.payloadDigest !== current.expectedDigest
        || input.observed.objectCount !== current.objectCount) {
        throw new AttachmentRestoreHoldRegistryConflictError('rearm evidence changed');
      }
      current = { ...current, phase: 'abandon-pending', revision: current.revision + 1,
        history: [...current.history, { at: ISO, phase: 'abandon-pending', code: 'release-holding-confirmed-abandoned' }] };
      return current;
    },
    async list(_owner?: string, _options?: AttachmentRestoreHoldRegistryListOptions) { calls.push('list'); return { records: current ? [current] : [], malformed: [], nextCursor: null }; },
    async reconcileLocal() { calls.push('reconcileLocal'); return { active: 0, restoredLocal: 0, unconfirmed: 0, conflicts: 0, malformed: 0 }; },
  };
  return registry;
}

interface SetupOptions {
  record?: AttachmentRestoreHoldRegistryRecord | null;
  holds?: ReturnType<typeof fakeHolds>;
  registry?: ReturnType<typeof fakeRegistry>;
}

function setup(options: SetupOptions = {}) {
  const auth = {
    owner: OWNER as string | null,
    fence: FENCE,
    currentUserId: () => auth.owner,
    captureAuthIdentityFence: () => auth.fence,
  };
  const registry = options.registry ?? fakeRegistry(options.record === undefined ? makeRecord() : options.record);
  const holds = options.holds ?? fakeHolds(releasedResult());
  TestBed.configureTestingModule({
    providers: [
      { provide: AuthService, useValue: auth },
      { provide: AttachmentRestoreHoldRegistryService, useValue: registry },
      { provide: AttachmentRestoreHoldService, useValue: holds },
    ],
  });
  const service = TestBed.inject(AttachmentRestoreHoldReconciliationService);
  return { service, auth, registry, holds };
}

afterEach(() => { TestBed.resetTestingModule(); });

describe('AttachmentRestoreHoldReconciliationService', () => {
  it('persists the release intent before the RPC and records the terminal receipt', async () => {
    const { service, registry, holds } = setup();
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome.kind).toBe('released');
    expect(registry.calls).toEqual(['find', 'prepare:published', 'record:released']);
    expect(holds.calls).toHaveLength(1);
    expect(holds.calls[0].input).toMatchObject({ ownerUserId: OWNER, runId: RUN, authFence: FENCE, expectedDigest: DIGEST });
    if (outcome.kind === 'released') {
      expect(outcome.record.phase).toBe('released');
      expect(outcome.server.kind).toBe('released');
    }
  });

  it('refuses a published release without durable local completion', async () => {
    const record = makeRecord({ phase: 'held', history: [{ at: ISO, phase: 'held', code: 'begin' }] });
    const { service, registry, holds } = setup({ record });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toEqual({ kind: 'refused', reason: 'release-authority-missing' });
    expect(registry.calls).toEqual(['find']);
    expect(holds.calls).toHaveLength(0);
  });

  it('requires local abandon evidence before an abandoned release', async () => {
    const record = makeRecord({ abandonEvidence: null });
    const { service, registry, holds } = setup({ record });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'abandoned' });

    expect(outcome).toEqual({ kind: 'refused', reason: 'abandon-evidence-missing' });
    expect(registry.calls).toEqual(['find']);
    expect(holds.calls).toHaveLength(0);
  });

  it('passes recorded abandon evidence and digest to the abandoned RPC', async () => {
    const record = makeRecord({ phase: 'abandon-pending', abandonEvidence: 'rollback-complete' });
    const { service, holds } = setup({ record, holds: fakeHolds(releasedResult('abandoned')) });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'abandoned' });

    expect(outcome.kind).toBe('released');
    expect(holds.calls[0]).toMatchObject({
      mode: 'abandoned',
      input: { expectedDigest: DIGEST, evidence: { kind: 'rollback-complete', ownerUserId: OWNER, runId: RUN, payloadDigest: DIGEST } },
    });
  });

  it('never releases imported evidence', async () => {
    const { service, registry, holds } = setup({ record: makeRecord({ origin: 'imported', phase: 'imported-unverified' }) });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toEqual({ kind: 'refused', reason: 'imported-evidence-read-only' });
    expect(registry.calls).toEqual(['find']);
    expect(holds.calls).toHaveLength(0);
  });

  it('reports an existing terminal release without another RPC', async () => {
    const record = makeRecord({ phase: 'released', serverState: 'released' });
    const { service, registry, holds } = setup({ record });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toEqual({ kind: 'already-released', record });
    expect(registry.calls).toEqual(['find']);
    expect(holds.calls).toHaveLength(0);
  });

  it('refuses when the durable release intent cannot be persisted', async () => {
    const registry = fakeRegistry(makeRecord());
    registry.prepareRelease = async () => { throw new AttachmentRestoreHoldRegistryConflictError('release requires manual reconciliation'); };
    const { service, holds } = setup({ registry });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toEqual({ kind: 'refused', reason: 'release-intent-conflict' });
    expect(holds.calls).toHaveLength(0);
  });

  it('stops before the RPC when the identity fence changes after prepare', async () => {
    const { service, auth, registry, holds } = setup();
    const original = registry.prepareRelease.bind(registry);
    registry.prepareRelease = async input => {
      const prepared = await original(input);
      auth.fence = 'generation-2:other:';
      return prepared;
    };
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toEqual({ kind: 'refused', reason: 'identity-changed' });
    expect(holds.calls).toHaveLength(0);
    expect(registry.calls).not.toContain('record:released');
  });

  it('never writes a registry receipt after the owner changes during the RPC', async () => {
    const { service, auth, registry } = setup({
      holds: fakeHolds(async () => {
        auth.owner = OTHER_OWNER;
        return releasedResult();
      }),
    });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toMatchObject({ kind: 'unconfirmed', reason: 'identity-changed', server: null });
    expect(registry.calls).not.toContain('record:released');
  });

  it('reports an unconfirmed release when the server receipt cannot be persisted', async () => {
    const registry = fakeRegistry(makeRecord());
    registry.failRecordRelease(new Error('quota exceeded'));
    const { service } = setup({ registry });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toMatchObject({ kind: 'unconfirmed', reason: 'registry-write-failed', server: { kind: 'released' } });
  });

  it('shares one in-flight attempt for repeated clicks on the same run and mode', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    const registry = fakeRegistry(makeRecord());
    registry.setPrepareGate(gate);
    const { service, registry: used, holds } = setup({ registry });

    const first = service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });
    const second = service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });
    expect(second).toBe(first);
    releaseGate();
    const [a, b] = await Promise.all([first, second]);

    expect(a).toEqual(b);
    expect(used.calls.filter(call => call.startsWith('prepare:'))).toHaveLength(1);
    expect(holds.calls).toHaveLength(1);
  });

  it('keeps a not-ready server result as held and records it without claiming success', async () => {
    const notReady: AttachmentRestoreHoldReleaseResult = {
      kind: 'not-ready', runId: RUN, reason: 'unreferenced_hold_paths',
      unreferencedCount: 1, samplePaths: ['owner/project/task/a'], activeCount: 1, deletedCount: 0,
    };
    const { service, registry } = setup({ holds: fakeHolds(notReady) });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'settled' });

    expect(outcome).toMatchObject({ kind: 'held', server: { kind: 'not-ready' } });
    expect(registry.calls).toContain('record:not-ready');
  });

  it('sends the original expected digest on stale and never adopts the observed digest', async () => {
    const stale: AttachmentRestoreHoldReleaseResult = {
      kind: 'stale', runId: RUN, reason: 'digest changed', payloadDigest: OBSERVED, expectedDigest: DIGEST,
    };
    const { service, holds } = setup({ holds: fakeHolds(stale) });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toMatchObject({ kind: 'held', server: { kind: 'stale' } });
    expect(holds.calls[0].input.expectedDigest).toBe(DIGEST);
    expect(holds.calls[0].input.expectedDigest).not.toBe(OBSERVED);
  });

  it('refuses a request for another owner before reading the registry', async () => {
    const { service, auth, registry } = setup();
    auth.owner = OTHER_OWNER;
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toEqual({ kind: 'refused', reason: 'owner-mismatch' });
    expect(registry.calls).toHaveLength(0);
  });

  it('refuses read-only surfaces for a different owner without touching the registry', async () => {
    const { service, auth, registry } = setup();
    auth.owner = OTHER_OWNER;
    await expect(service.list(OWNER)).rejects.toMatchObject({ reason: 'owner-mismatch' });
    await expect(service.inspect(OWNER, RUN)).rejects.toMatchObject({ reason: 'owner-mismatch' });
    await expect(service.reconcileLocal(OWNER)).rejects.toMatchObject({ reason: 'owner-mismatch' });
    expect(registry.calls).toHaveLength(0);
  });

  it('rejects read-only results when the auth fence changes during the read', async () => {
    const { service, auth, registry } = setup();
    const original = registry.list.bind(registry);
    registry.list = async (owner: string, options?: Parameters<typeof original>[1]) => {
      const result = await original(owner, options);
      auth.fence = 'generation-2:other:';
      return result;
    };
    await expect(service.list(OWNER)).rejects.toMatchObject({ reason: 'identity-changed' });
  });

  it('re-checks identity before reporting an already-released terminal record', async () => {
    const registry = fakeRegistry(makeRecord({ phase: 'released', serverState: 'released' }));
    const { service, auth, holds } = setup({ registry });
    const original = registry.find.bind(registry);
    registry.find = async () => {
      const record = await original();
      auth.fence = 'generation-2:other:';
      return record;
    };
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toEqual({ kind: 'refused', reason: 'identity-changed' });
    expect(holds.calls).toHaveLength(0);
  });

  it('refuses a different mode while the same run is in flight', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    const registry = fakeRegistry(makeRecord());
    registry.setPrepareGate(gate);
    const { service, holds } = setup({ registry });

    const first = service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });
    const second = service.release({ ownerUserId: OWNER, runId: RUN, mode: 'settled' });
    const refusedOutcome = await second;
    releaseGate();
    await first;

    expect(refusedOutcome).toEqual({ kind: 'refused', reason: 'release-inflight-conflict' });
    expect(holds.calls).toHaveLength(1);
    expect(registry.calls.filter(call => call.startsWith('prepare:'))).toHaveLength(1);
  });

  it('does not share an in-flight attempt across auth generations', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    const registry = fakeRegistry(makeRecord());
    registry.setPrepareGate(gate);
    const { service, auth } = setup({ registry });

    const first = service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });
    // Let the first attempt durably prepare, then start a new auth generation.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(registry.calls).toContain('prepare:published');
    auth.fence = 'generation-2:owner:';
    const second = service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(second).not.toBe(first);
    releaseGate();
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome).toEqual({ kind: 'refused', reason: 'identity-changed' });
    expect(secondOutcome.kind).toBe('released');
    expect(registry.calls.filter(call => call.startsWith('prepare:'))).toHaveLength(2);
  });

  it('persists an unknown outcome when the release RPC throws', async () => {
    const registry = fakeRegistry(makeRecord());
    const { service } = setup({ registry, holds: fakeHolds(async () => { throw new Error('network down'); }) });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toMatchObject({ kind: 'unconfirmed', reason: 'release-call-failed', server: null, persisted: true });
    expect(registry.calls).toContain('record:unknown');
    expect(registry.releases[0]).toEqual({
      kind: 'unknown', runId: RUN, reason: 'release-call-failed', mayHaveCommitted: true,
    });
    expect(registry.current()?.phase).toBe('needs-review');
    const retry = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });
    expect(retry).toEqual({ kind: 'refused', reason: 'release-intent-conflict' });
  });

  it('reports persisted:false when the unknown outcome cannot be recorded', async () => {
    const registry = fakeRegistry(makeRecord());
    registry.failRecordRelease(new Error('quota exceeded'));
    const { service } = setup({ registry, holds: fakeHolds(async () => { throw new Error('network down'); }) });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toMatchObject({ kind: 'unconfirmed', reason: 'release-call-failed', persisted: false });
  });

  it('does not record an unknown outcome after the owner changes during the failed RPC', async () => {
    const { service, auth, registry } = setup({
      holds: fakeHolds(async () => { auth.owner = OTHER_OWNER; throw new Error('network down'); }),
    });
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });

    expect(outcome).toEqual({ kind: 'unconfirmed', mode: 'published', server: null, reason: 'identity-changed', persisted: false });
    expect(registry.calls).not.toContain('record:unknown');
  });

  it('does not expose the previous owner receipt after identity changes during persistence', async () => {
    const registry = fakeRegistry(makeRecord());
    const original = registry.recordRelease.bind(registry);
    const { service, auth } = setup({ registry });
    registry.recordRelease = async input => {
      const record = await original(input);
      auth.owner = OTHER_OWNER;
      return record;
    };

    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });
    expect(outcome).toEqual({ kind: 'unconfirmed', mode: 'published', server: null,
      reason: 'identity-changed', persisted: true });
    expect(outcome).not.toHaveProperty('record');
  });

  it('does not report release success when the durable receipt retained a digest conflict', async () => {
    const registry = fakeRegistry(makeRecord());
    const original = registry.recordRelease.bind(registry);
    registry.recordRelease = async input => ({ ...await original(input), phase: 'needs-review',
      serverState: 'holding', observedDigest: OBSERVED, release: null });
    const { service } = setup({ registry });

    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });
    expect(outcome).toMatchObject({ kind: 'unconfirmed', reason: 'registry-receipt-conflict', persisted: true });
    expect(outcome).not.toHaveProperty('record');
  });

  it('redacts the failed RPC result when identity changes while recording unknown outcome', async () => {
    const registry = fakeRegistry(makeRecord());
    const original = registry.recordRelease.bind(registry);
    const { service, auth } = setup({ registry, holds: fakeHolds(async () => { throw new Error('network'); }) });
    registry.recordRelease = async input => {
      const record = await original(input);
      auth.fence = 'new-session';
      return record;
    };
    const outcome = await service.release({ ownerUserId: OWNER, runId: RUN, mode: 'published' });
    expect(outcome).toEqual({ kind: 'unconfirmed', mode: 'published', server: null,
      reason: 'identity-changed', persisted: true });
  });

  it.each(['released', 'holding', 'missing', 'mismatch'] as const)(
    'manually reads %s evidence without repeating a release RPC', async state => {
      const record = makeRecord({ phase: 'needs-review', release: { mode: 'published', requestedAt: ISO,
        result: 'unknown', releasedAt: null, objectCount: null } });
      const { service, registry, holds } = setup({ record });
      holds.readRunEvidence = async () => state === 'missing' ? { kind: 'missing' } : {
        kind: 'evidence', runId: RUN, state: state === 'holding' ? 'holding' : 'released',
        payloadDigest: state === 'mismatch' ? OBSERVED : DIGEST, objectCount: 2, missingCount: 0,
        objects: [], releasedAt: state === 'holding' ? null : ISO, releasedReason: 'published',
      };
      const result = await service.verifyServerRelease(OWNER, RUN);
      expect(result.kind).toBe(state === 'released' ? 'confirmed' : state === 'holding' ? 'holding' : 'unconfirmed');
      expect(holds.calls).toHaveLength(0);
      expect(registry.calls.includes('reconcile-server')).toBe(state === 'released');
    });

  it('settles a lost release receipt through real registry CAS without a second remote release', async () => {
    TestBed.resetTestingModule();
    const registry = new AttachmentRestoreHoldRegistryService();
    await registry.deleteDatabaseForTests();
    const holds = fakeHolds(releasedResult());
    holds.readRunEvidence = async () => ({ kind: 'evidence', runId: RUN, state: 'released', payloadDigest: DIGEST,
      objectCount: 2, missingCount: 0, objects: [], releasedAt: ISO, releasedReason: 'published' });
    try {
      await registry.begin({ ownerUserId: OWNER, runId: RUN, actionQueueRestoreRunId: 'queue-run',
        sourceKind: 'local-file', sourceChecksum: 'sha256:source', authFence: FENCE });
      await registry.recordAcquire({ ownerUserId: OWNER, runId: RUN, authFence: FENCE,
        result: { kind: 'held', runId: RUN, payloadDigest: DIGEST, objectCount: 2, missingCount: 0 } });
      await registry.markRestoreRunning(OWNER, RUN, FENCE);
      const completed = await registry.recordRestoreOutcome({ ownerUserId: OWNER, runId: RUN,
        authFence: FENCE, outcome: 'restored-local' });
      const pending = await registry.prepareRelease({ ownerUserId: OWNER, runId: RUN, authFence: FENCE,
        mode: 'published', expectedDigest: DIGEST, expectedRevision: completed.revision });
      await registry.recordRelease({ ownerUserId: OWNER, runId: RUN, authFence: FENCE,
        mode: 'published', expectedRevision: pending.revision,
        result: { kind: 'unknown', runId: RUN, reason: 'transport', mayHaveCommitted: true } });
      const { service } = setup({ registry: registry as unknown as ReturnType<typeof fakeRegistry>, holds });
      const outcome = await service.verifyServerRelease(OWNER, RUN);
      expect(outcome.kind).toBe('confirmed');
      expect((await registry.find(OWNER, RUN))?.phase).toBe('released');
      expect(holds.calls).toHaveLength(0);
    } finally { await registry.deleteDatabaseForTests(); }
  });

  it('does not adopt a server digest when the original expected digest is absent', async () => {
    const { service, registry, holds } = setup({ record: makeRecord({ expectedDigest: null }) });
    const result = await service.verifyServerRelease(OWNER, RUN);
    expect(result.kind).toBe('refused');
    expect(holds.calls).toHaveLength(0);
    expect(registry.calls).toEqual(['find']);
  });

  it('redacts server evidence when the session changes during manual readback', async () => {
    const { service, auth, registry, holds } = setup({ record: makeRecord({ phase: 'needs-review',
      release: { mode: 'published', requestedAt: ISO, result: 'unknown', releasedAt: null, objectCount: null } }) });
    holds.readRunEvidence = async () => { auth.fence = 'next-session'; return { kind: 'missing' }; };
    await expect(service.verifyServerRelease(OWNER, RUN)).rejects.toMatchObject({ reason: 'identity-changed' });
    expect(registry.calls).toEqual(['find']);
    expect(holds.calls).toHaveLength(0);
  });

  it('re-arms and retries an abandoned release only after fresh holding evidence', async () => {
    const record = makeRecord({ phase: 'needs-review', abandonEvidence: 'rollback-complete',
      release: { mode: 'abandoned', requestedAt: ISO, result: 'unknown', releasedAt: null, objectCount: 2 } });
    const { service, registry, holds } = setup({ record, holds: fakeHolds(releasedResult('abandoned')) });
    holds.readRunEvidence = async () => ({ kind: 'evidence', runId: RUN, state: 'holding', payloadDigest: DIGEST,
      objectCount: 2, missingCount: 0, objects: [], releasedAt: null, releasedReason: null });

    const outcome = await service.retryAbandonedAfterHolding(OWNER, RUN);

    expect(outcome.kind).toBe('released');
    expect(registry.calls).toEqual(['find', 'rearm:abandoned', 'find', 'prepare:abandoned', 'record:released']);
    expect(holds.calls).toHaveLength(1);
    expect(holds.calls[0].mode).toBe('abandoned');
  });

  it('settles an already-released abandoned read-back without re-arming or resending release', async () => {
    const record = makeRecord({ phase: 'needs-review', abandonEvidence: 'rollback-complete',
      release: { mode: 'abandoned', requestedAt: ISO, result: 'unknown', releasedAt: null, objectCount: 2 } });
    const { service, registry, holds } = setup({ record });
    holds.readRunEvidence = async () => ({ kind: 'evidence', runId: RUN, state: 'released', payloadDigest: DIGEST,
      objectCount: 2, missingCount: 0, objects: [], releasedAt: ISO, releasedReason: 'abandoned' });

    const outcome = await service.retryAbandonedAfterHolding(OWNER, RUN);

    expect(outcome.kind).toBe('already-released');
    expect(registry.calls).toContain('reconcile-server');
    expect(registry.calls).not.toContain('rearm:abandoned');
    expect(holds.calls).toHaveLength(0);
  });

  it.each([
    ['digest', { payloadDigest: OBSERVED, objectCount: 2 }],
    ['count', { payloadDigest: DIGEST, objectCount: 3 }],
  ])('refuses retry when holding %s evidence changed', async (_label, evidence) => {
    const record = makeRecord({ phase: 'needs-review', abandonEvidence: 'rollback-complete',
      release: { mode: 'abandoned', requestedAt: ISO, result: 'unknown', releasedAt: null, objectCount: 2 } });
    const { service, registry, holds } = setup({ record });
    holds.readRunEvidence = async () => ({ kind: 'evidence', runId: RUN, state: 'holding', payloadDigest: evidence.payloadDigest,
      objectCount: evidence.objectCount, missingCount: 0, objects: [], releasedAt: null, releasedReason: null });

    await expect(service.retryAbandonedAfterHolding(OWNER, RUN))
      .resolves.toEqual({ kind: 'refused', reason: 'retry-not-authorized' });
    expect(registry.calls).toEqual(['find']);
    expect(holds.calls).toHaveLength(0);
  });

  it('refuses retry before any read when the current intent is not uncertain abandoned', async () => {
    const record = makeRecord({ phase: 'needs-review', abandonEvidence: 'rollback-complete',
      release: { mode: 'published', requestedAt: ISO, result: 'unknown', releasedAt: null, objectCount: 2 } });
    const { service, registry, holds } = setup({ record });
    await expect(service.retryAbandonedAfterHolding(OWNER, RUN))
      .resolves.toEqual({ kind: 'refused', reason: 'retry-not-authorized' });
    expect(registry.calls).toEqual(['find']);
    expect(holds.calls).toHaveLength(0);
  });

  it('does not release when the local re-arm CAS conflicts', async () => {
    const record = makeRecord({ phase: 'needs-review', abandonEvidence: 'rollback-complete',
      release: { mode: 'abandoned', requestedAt: ISO, result: 'unknown', releasedAt: null, objectCount: 2 } });
    const { service, registry, holds } = setup({ record });
    registry.failRearm(new AttachmentRestoreHoldRegistryConflictError('revision changed'));
    holds.readRunEvidence = async () => ({ kind: 'evidence', runId: RUN, state: 'holding', payloadDigest: DIGEST,
      objectCount: 2, missingCount: 0, objects: [], releasedAt: null, releasedReason: null });

    await expect(service.retryAbandonedAfterHolding(OWNER, RUN))
      .resolves.toEqual({ kind: 'refused', reason: 'retry-intent-conflict' });
    expect(holds.calls).toHaveLength(0);
  });

  it('rejects an identity change during abandoned retry read-back', async () => {
    const record = makeRecord({ phase: 'needs-review', abandonEvidence: 'rollback-complete',
      release: { mode: 'abandoned', requestedAt: ISO, result: 'unknown', releasedAt: null, objectCount: 2 } });
    const { service, auth, registry, holds } = setup({ record });
    holds.readRunEvidence = async () => { auth.fence = 'next-session'; return { kind: 'missing' }; };
    await expect(service.retryAbandonedAfterHolding(OWNER, RUN)).rejects.toMatchObject({ reason: 'identity-changed' });
    expect(registry.calls).toEqual(['find']);
    expect(holds.calls).toHaveLength(0);
  });

  it('rearms through the real registry only after matching holding evidence', async () => {
    TestBed.resetTestingModule();
    const registry = new AttachmentRestoreHoldRegistryService();
    await registry.deleteDatabaseForTests();
    const holds = fakeHolds(releasedResult('abandoned'));
    holds.readRunEvidence = async () => ({ kind: 'evidence', runId: RUN, state: 'holding', payloadDigest: DIGEST,
      objectCount: 2, missingCount: 0, objects: [], releasedAt: null, releasedReason: null });
    try {
      await registry.begin({ ownerUserId: OWNER, runId: RUN, actionQueueRestoreRunId: 'queue-run',
        sourceKind: 'local-file', sourceChecksum: 'sha256:source', authFence: FENCE });
      await registry.recordAcquire({ ownerUserId: OWNER, runId: RUN, authFence: FENCE,
        result: { kind: 'held', runId: RUN, payloadDigest: DIGEST, objectCount: 2, missingCount: 0 } });
      await registry.markRestoreRunning(OWNER, RUN, FENCE);
      const pending = await registry.recordRestoreOutcome({ ownerUserId: OWNER, runId: RUN,
        authFence: FENCE, outcome: 'rolled-back' });
      const intent = await registry.prepareRelease({ ownerUserId: OWNER, runId: RUN, authFence: FENCE,
        mode: 'abandoned', expectedDigest: DIGEST, expectedRevision: pending.revision });
      await registry.recordRelease({ ownerUserId: OWNER, runId: RUN, authFence: FENCE,
        mode: 'abandoned', expectedRevision: intent.revision,
        result: { kind: 'unknown', runId: RUN, reason: 'transport', mayHaveCommitted: true } });
      const { service } = setup({ registry: registry as unknown as ReturnType<typeof fakeRegistry>, holds });
      const outcome = await service.retryAbandonedAfterHolding(OWNER, RUN);
      expect(outcome.kind).toBe('released');
      expect((await registry.find(OWNER, RUN))?.phase).toBe('abandoned');
      expect(holds.calls).toHaveLength(1);
      expect(holds.calls[0].mode).toBe('abandoned');
    } finally { await registry.deleteDatabaseForTests(); }
  });

  it('exposes read-only listing and local reconciliation without any RPC', async () => {
    const { service, registry, holds } = setup();
    await service.list(OWNER);
    await service.inspect(OWNER, RUN);
    await service.reconcileLocal(OWNER);

    expect(registry.calls).toEqual(['list', 'find', 'reconcileLocal']);
    expect(holds.calls).toHaveLength(0);
  });
});