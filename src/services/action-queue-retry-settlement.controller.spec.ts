import { describe, expect, it, vi } from 'vitest';
import { ActionQueueRetrySettlementController } from './action-queue-retry-settlement.controller';
import type { QueuedAction, TaskPayload, DeadLetterItem } from './action-queue.types';
function action(): QueuedAction {
  return { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'task', entityId: crypto.randomUUID(),
    payload: { projectId: crypto.randomUUID(), task: { id: crypto.randomUUID(), content: 'original' } } as TaskPayload,
    timestamp: 1, retryCount: 0, syncState: 'syncing', priority: 'normal' };
}
function changed(value: QueuedAction): QueuedAction {
  const payload = value.payload as TaskPayload;
  return { ...value, payload: { ...payload, task: { ...payload.task, content: 'newer intent' } } };
}
function harness(initial: QueuedAction[]) {
  let queue = initial; let owner = 'owner-a'; let generation = 1;
  const failClosed = vi.fn(); const publish = vi.fn(); const notify = vi.fn();
  const stage = vi.fn(async (value: QueuedAction, reason: string): Promise<DeadLetterItem | null> => ({ action: value, reason, failedAt: '2026-12-06T00:00:00Z' }));
  const moveToDeadLetter = vi.fn(); const scheduleRetry = vi.fn();
  const persist = vi.fn(async (_owner: string, update: (queue: QueuedAction[]) => QueuedAction[]) => { queue = update(queue); return queue; });
  const controller = new ActionQueueRetrySettlementController({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, toast: { error: vi.fn() },
    updatePendingActions: vi.fn(), saveQueueToStorage: vi.fn(), moveToDeadLetter, scheduleRetry, getActionLabel: () => 'task',
    captureCurrentOwnerStorageFence: () => { const captured = generation; return () => captured === generation; }, getCurrentOwnerUserId: () => owner, persistQueueMutationForOwner: persist, applyPersistedQueue: publish,
    stageDeadLetter: stage, restoreTerminalTargetPending: vi.fn(async () => {}),
    notifyDeadLetterMoved: notify, failClosed,
  });
  return { controller, stage, persist, failClosed, publish, notify, moveToDeadLetter, scheduleRetry, queue: () => queue,
    setQueue: (next: QueuedAction[]) => { queue = next; }, setOwner: (next: string) => { owner = next; generation++; } };
}
const terminal = 'permission denied';
describe('database transaction retry budget', () => {
  it.each(['40001', '40P01', '55P03'])('defers SQLSTATE %s at the retry limit', code => {
    const original = { ...action(), retryCount: 5 };
    const h = harness([original]);

    expect(h.controller.handleRetry(original, { code, message: 'transaction aborted' })).toBe('retry');
    expect(h.moveToDeadLetter).not.toHaveBeenCalled();
    expect(h.scheduleRetry).toHaveBeenCalledTimes(1);
  });
});

describe('current-owner durable failure settlement', () => {
  it('awaits a durable dead-letter acknowledgement and preserves pending on failure', async () => {
    const original = action(); const h = harness([original]);
    let acknowledge!: (value: null) => void;
    h.stage.mockImplementationOnce(() => new Promise<null>(resolve => { acknowledge = resolve; }));
    const pending = h.controller.handleRetryDurably(original, terminal);
    await vi.waitFor(() => expect(h.stage).toHaveBeenCalledOnce());
    expect(h.queue()).toEqual([original]); expect(h.notify).not.toHaveBeenCalled();
    acknowledge(null); await expect(pending).resolves.toBe('persistence-failed');
    expect(h.queue()).toEqual([original]); expect(h.failClosed).toHaveBeenCalled();
  });
  it.each(['retry', 'terminal'] as const)('refuses changed payload before %s without changing retry or removal state', async mode => {
    const original = action(); const newer = changed(original); const h = harness([newer]);
    expect(await h.controller.handleRetryDurably(original, mode === 'retry' ? 'Network timeout' : terminal)).toBe('persistence-failed');
    expect(h.queue()).toEqual([newer]); expect(h.stage).not.toHaveBeenCalled();
  });
  it.each(['entity', 'operation', 'handoff'] as const)('rejects %s identity drift without staging or retrying another operation', async drift => {
    const original = action(); const newer = structuredClone(original);
    if (drift === 'entity') newer.entityId = crypto.randomUUID();
    else if (drift === 'operation') newer.operationId = crypto.randomUUID();
    else newer.localHandoff = { kind: 'resolved-project-conflict', state: 'required', ownerUserId: 'owner-a',
      projectId: (newer.payload as TaskPayload).projectId, actionId: newer.id, operationId: newer.operationId,
      payloadDigest: 'different', conflictFingerprint: 'different' };
    const h = harness([newer]);
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('persistence-failed');
    expect(h.queue()).toEqual([newer]); expect(h.stage).not.toHaveBeenCalled();
  });
  it('does not publish a ghost dead-letter or delete pending intent when staging throws', async () => {
    const original = action(); const h = harness([original]); h.stage.mockRejectedValueOnce(new Error('IDB failed'));
    await expect(h.controller.handleRetryDurably(original, terminal)).resolves.toBe('persistence-failed');
    expect(h.queue()).toEqual([original]); expect(h.notify).not.toHaveBeenCalled(); expect(h.failClosed).toHaveBeenCalled();
  });
  it('refuses duplicate IDs rather than settling every matching record', async () => {
    const original = action(); const duplicate = changed(original); const h = harness([original, duplicate]);
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('persistence-failed');
    expect(h.queue()).toEqual([original, duplicate]); expect(h.stage).not.toHaveBeenCalled();
  });
  it('rechecks payload after dead-letter staging before deleting pending intent', async () => {
    const original = action(); const newer = changed(original); const h = harness([original]);
    h.stage.mockImplementationOnce(async (value, reason) => { h.setQueue([newer]); return { action: value, reason, failedAt: '2026-12-06T00:00:00Z' }; });
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('persistence-failed');
    expect(h.queue()).toEqual([newer]); expect(h.notify).not.toHaveBeenCalled();
  });
  it('rejects same-owner ABA without freezing or publishing into the replacement session', async () => {
    const original = action(); const h = harness([original]);
    h.stage.mockImplementationOnce(async (value, reason) => { h.setOwner('owner-b'); h.setOwner('owner-a'); return { action: value, reason, failedAt: '2026-12-06T00:00:00Z' }; });
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('missing');
    expect(h.queue()).toEqual([original]); expect(h.notify).not.toHaveBeenCalled(); expect(h.publish).not.toHaveBeenCalled(); expect(h.failClosed).not.toHaveBeenCalled();
  });
  it('leaves the original pending action when the fence retires before deletion updater executes', async () => {
    const original = action(); const h = harness([original]);
    h.persist.mockImplementationOnce(async (_owner, update) => update(h.queue()));
    h.persist.mockImplementationOnce(async (_owner, update) => { h.setOwner('owner-b'); return update(h.queue()); });
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('missing');
    expect(h.queue()).toEqual([original]); expect(h.failClosed).not.toHaveBeenCalled(); expect(h.notify).not.toHaveBeenCalled();
  });
  it('reports an already committed removal without publishing into the replacement owner', async () => {
    const original = action(); const h = harness([original]);
    h.persist.mockImplementationOnce(async (_owner, update) => { const next = update(h.queue()); h.setQueue(next); return next; });
    h.persist.mockImplementationOnce(async (_owner, update) => { const next = update(h.queue()); h.setQueue(next); h.setOwner('owner-b'); return next; });
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('dead-letter');
    expect(h.queue()).toEqual([]); expect(h.notify).not.toHaveBeenCalled(); expect(h.publish).not.toHaveBeenCalled();
  });
  it('does not publish or remove old-owner data when owner changes while staging', async () => {
    const original = action(); const h = harness([original]);
    h.stage.mockImplementationOnce(async (value, reason) => { h.setOwner('owner-b'); return { action: value, reason, failedAt: '2026-12-06T00:00:00Z' }; });
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('missing');
    expect(h.queue()).toEqual([original]); expect(h.notify).not.toHaveBeenCalled();
  });
});
