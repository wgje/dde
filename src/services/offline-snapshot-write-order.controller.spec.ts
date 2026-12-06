import { describe, expect, it, vi } from 'vitest';
import { OfflineSnapshotWriteOrderController } from './offline-snapshot-write-order.controller';
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
describe('owner-scoped offline snapshot replacement order', () => {
  it('waits for the first write to settle before the next same-owner write starts', async () => {
    const order = new OfflineSnapshotWriteOrderController(); const held = deferred(); const entered = deferred(); const calls: string[] = [];
    const first = order.run('owner-a', 1, async () => { calls.push('first'); entered.resolve(); await held.promise; calls.push('first-committed'); });
    await entered.promise;
    const second = order.run('owner-a', 2, async () => { calls.push('second'); });
    await Promise.resolve(); expect(calls).toEqual(['first']);
    held.resolve(); await Promise.all([first, second]); expect(calls).toEqual(['first', 'first-committed', 'second']);
  });
  it('does not retire an older retained snapshot merely because a newer attempted write failed', async () => {
    const order = new OfflineSnapshotWriteOrderController();
    await expect(order.run('owner-a', 2, async () => { throw new Error('IO failed'); })).rejects.toThrow('IO failed');
    const retained = vi.fn(async () => undefined);
    await order.run('owner-a', 1, retained); expect(retained).toHaveBeenCalledOnce();
  });
  it('rejects an older retry after a newer commit without executing it', async () => {
    const order = new OfflineSnapshotWriteOrderController(); await order.run('owner-a', 2, async () => undefined);
    const stale = vi.fn(async () => undefined);
    await expect(order.run('owner-a', 1, stale)).rejects.toMatchObject({ reason: 'superseded' });
    expect(stale).not.toHaveBeenCalled();
  });
  it('does not serialize independent owners behind each other', async () => {
    const order = new OfflineSnapshotWriteOrderController(); const held = deferred(); const entered = deferred();
    const first = order.run('owner-a', 2, async () => { entered.resolve(); await held.promise; }); await entered.promise;
    const other = vi.fn(async () => undefined); await order.run('owner-b', 1, other); expect(other).toHaveBeenCalledOnce();
    held.resolve(); await first;
  });
  it('allocates one monotonic ordering namespace for independent callers', () => {
    const order = new OfflineSnapshotWriteOrderController();
    const first = order.allocateRequestId(); const second = order.allocateRequestId();
    expect(second).toBeGreaterThan(first);
  });

  it('retains superseded immutable recovery bytes for inspection instead of silently discarding them', async () => {
    const order = new OfflineSnapshotWriteOrderController();
    const owner = 'order-evidence-owner'; const savedAt = '2026-12-06T00:00:00Z';
    const oldPayload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [{ id: 'original', name: 'preserve bytes' }] });
    const currentPayload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [{ id: 'current', name: 'new bytes' }] });
    const old = order.capture(owner, oldPayload, savedAt); const current = order.capture(owner, currentPayload, savedAt);
    await order.run(owner, current, async () => undefined);
    await expect(order.run(owner, old, async () => { throw new Error('must never execute'); })).rejects.toMatchObject({ reason: 'superseded' });
    expect(order.exportOwner(owner)).toEqual([expect.objectContaining({ payload: oldPayload, state: 'superseded', reason: 'superseded' })]);
  });

});
