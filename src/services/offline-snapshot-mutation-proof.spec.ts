import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SnapshotDurableAuthority, verifySnapshotLocalMutationProof, type SnapshotCandidate } from './offline-snapshot-durable-authority';
let factory: IDBFactory;
let owner: string;
let authority: SnapshotDurableAuthority;
const payloadBinding = `sha256:${'a'.repeat(64)}`;
const instances: SnapshotDurableAuthority[] = [];
beforeEach(() => { factory = new IDBFactory(); owner = crypto.randomUUID(); authority = instance(); });
afterEach(() => { for (const item of instances.splice(0)) item.close(); });
function instance() { const value = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner }); instances.push(value); return value; }
function candidate(marker: unknown = { schemaVersion: 1, intentIdentity: 'intent-1', payloadBinding }): SnapshotCandidate {
  const savedAt = '2026-12-06T00:00:00.000Z';
  return { id: crypto.randomUUID(), ownerUserId: owner, savedAt, payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [], localMutationIntent: marker }) };
}
async function committed(value = candidate()) {
  const reserved = await authority.reserve(value); await authority.commit(reserved);
  return { ownerUserId: owner, candidateId: value.id, ordinal: reserved.ordinal, intentIdentity: 'intent-1', payloadBinding };
}
async function mutateRow(id: string, change: (row: Record<string, unknown>) => Record<string, unknown> | undefined) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const req = factory.open('nanoflow-offline-snapshots', 1); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction('snapshots', 'readwrite'); const store = tx.objectStore('snapshots'); const req = store.get(id);
    req.onsuccess = () => { const next = change(req.result); if (next) store.put(next); else store.delete(id); }; tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
  }); } finally { db.close(); }
}
describe('snapshot-backed local mutation proof (not cross-database atomicity)', () => {
  it('requires committed lineage and issues opaque unforgeable tokens', async () => {
    const binding = await committed(); const token = await authority.issueLocalMutationProof(binding);
    expect(authority.verifyLocalMutationProof(binding, token)).toEqual({ status: 'verified' });
    expect(Object.isFrozen(token)).toBe(true); expect(Object.keys(token)).toEqual([]);
    for (const fake of [{}, structuredClone(token)]) expect(authority.verifyLocalMutationProof(binding, fake)).toMatchObject({ status: 'rejected' });
  });
  it('exposes a fixed trusted verifier, never a caller-registered approval callback', async () => {
    const binding = await committed(); const token = await authority.issueLocalMutationProof(binding);
    expect(verifySnapshotLocalMutationProof(binding, token)).toEqual({ status: 'verified' });
    expect(verifySnapshotLocalMutationProof(binding, {})).toMatchObject({ status: 'rejected' });
    expect(verifySnapshotLocalMutationProof({ ...binding, intentIdentity: 'other' }, token)).toMatchObject({ status: 'rejected' });
    authority.close(); expect(verifySnapshotLocalMutationProof(binding, token)).toMatchObject({ status: 'rejected' });
  });
  it.each(['savedAt', 'candidateId', 'ordinal', 'snapshotRecordId'])('rejects corrupt receipt %s', async field => {
    const binding = await committed();
    await mutateRow(`__snapshot-authority:receipt:${owner}:${binding.ordinal}`, row => ({ ...row,
      [field]: field === 'ordinal' ? 2 : field === 'candidateId' ? crypto.randomUUID() : 'corrupt' }));
    await expect(authority.issueLocalMutationProof(binding)).rejects.toMatchObject({ code: 'corrupt-metadata' });
  });
  it('rejects reserved-only candidates', async () => {
    const reserved = await authority.reserve(candidate());
    await expect(authority.issueLocalMutationProof({ ...reserved, intentIdentity: 'intent-1', payloadBinding })).rejects.toMatchObject({ code: 'restore-stale' });
  });
  it.each([null, {}, { schemaVersion: 2, intentIdentity: 'intent-1', payloadBinding }, { schemaVersion: 1, intentIdentity: 'different', payloadBinding }, { schemaVersion: 1, intentIdentity: 'intent-1', payloadBinding: `sha256:${'b'.repeat(64)}` }])('rejects mismatched snapshot marker %j', async marker => {
    await expect(authority.issueLocalMutationProof(await committed(candidate(marker)))).rejects.toMatchObject({ code: 'rebinding' });
  });
  it.each(['ownerUserId', 'candidateId', 'ordinal', 'intentIdentity', 'payloadBinding'] as const)('refuses token rebinding of %s', async field => {
    const binding = await committed(); const token = await authority.issueLocalMutationProof(binding);
    expect(authority.verifyLocalMutationProof({ ...binding, [field]: field === 'ordinal' ? 2 : 'changed' }, token)).toMatchObject({ status: 'rejected' });
    expect(authority.verifyLocalMutationProof(binding, token)).toEqual({ status: 'verified' });
  });
  it('copies request before awaiting storage', async () => {
    const binding = await committed(); const original = { ...binding }; const pending = authority.issueLocalMutationProof(binding); binding.intentIdentity = 'changed'; const token = await pending;
    expect(authority.verifyLocalMutationProof(original, token)).toEqual({ status: 'verified' });
    expect(authority.verifyLocalMutationProof(binding, token)).toMatchObject({ status: 'rejected' });
  });
  it('requires new durable verification after reload or in another instance', async () => {
    const binding = await committed(); const token = await authority.issueLocalMutationProof(binding); const second = instance();
    expect(second.verifyLocalMutationProof(binding, token)).toMatchObject({ status: 'rejected' });
    expect(second.verifyLocalMutationProof(binding, await second.issueLocalMutationProof(binding))).toEqual({ status: 'verified' });
  });
  it('rejects superseded issuance; an already-issued token proves historical commit only', async () => {
    const binding = await committed(); const token = await authority.issueLocalMutationProof(binding); await committed(candidate());
    await expect(authority.issueLocalMutationProof(binding)).rejects.toMatchObject({ code: 'restore-stale' });
    expect(authority.verifyLocalMutationProof(binding, token)).toEqual({ status: 'verified' });
  });
  it.each(['missing', 'mismatched'])('rejects %s committed journal evidence', async mode => {
    const binding = await committed(); await mutateRow(`__snapshot-authority:journal:${owner}:${binding.ordinal}:committed`, row => mode === 'missing' ? undefined : { ...row, candidateId: crypto.randomUUID() });
    await expect(authority.issueLocalMutationProof(binding)).rejects.toMatchObject({ code: 'corrupt-metadata' });
  });
  it('rejects an aliased current receipt pointer even when canonical receipt bytes still exist', async () => {
    const binding = await committed(); const canonical = `__snapshot-authority:receipt:${owner}:${binding.ordinal}`;
    const alias = `${canonical}:alias`;
    await mutateRow(canonical, row => ({ ...row, id: alias }));
    await mutateRow(`__snapshot-authority:current:${owner}`, row => ({ ...row, receiptId: alias }));
    await expect(authority.issueLocalMutationProof(binding)).rejects.toMatchObject({ code: 'corrupt-metadata' });
    expect((await authority.exportOwner(owner)).candidates).toHaveLength(1);
  });
  it('detects legacy overwrite and retains immutable candidate for export', async () => {
    const binding = await committed(); await mutateRow(`offline-snapshot:${owner}`, row => ({ ...row, data: candidate(null).payload }));
    await expect(authority.issueLocalMutationProof(binding)).rejects.toMatchObject({ code: 'corrupt-metadata' });
    expect((await authority.exportOwner(owner)).candidates).toHaveLength(1);
  });
  it('refuses a corrupt zero ordering counter instead of reserving a replayable ordinal zero', async () => {
    await committed(); await mutateRow(`__snapshot-authority:counter:${owner}`, row => ({ ...row, nextOrdinal: 0 }));
    await expect(authority.reserve(candidate())).rejects.toMatchObject({ code: 'corrupt-metadata' });
  });
  it('revokes process-local tokens when the authority closes', async () => {
    const binding = await committed(); const token = await authority.issueLocalMutationProof(binding); authority.close();
    expect(authority.verifyLocalMutationProof(binding, token)).toMatchObject({ status: 'rejected' });
    await expect(authority.issueLocalMutationProof(binding)).rejects.toMatchObject({ code: 'closed' });
  });
  it.each([0, -1, Number.MAX_SAFE_INTEGER + 1, NaN])('rejects invalid ordinal %s', async ordinal => {
    await expect(authority.issueLocalMutationProof({ ...await committed(), ordinal })).rejects.toMatchObject({ code: 'invalid-request' });
  });
  it('classifies exact-current and committed-historical lineage without mutating current', async () => {
    const binding = await committed();
    const query = { ownerUserId: owner, candidateId: binding.candidateId,
      intentIdentity: binding.intentIdentity, payloadBinding: binding.payloadBinding };
    await expect(authority.inspectLocalMutationCommitLineage(query)).resolves.toMatchObject({
      status: 'exact-current', ownerUserId: owner, candidateId: binding.candidateId,
      ordinal: binding.ordinal, currentCandidateId: binding.candidateId,
      currentOrdinal: binding.ordinal, currentMarker: 'exact',
    });

    const savedAt = '2026-12-06T01:00:00.000Z';
    const newer = { id: crypto.randomUUID(), ownerUserId: owner, savedAt,
      payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [] }) };
    const reserved = await authority.reserve(newer);
    await authority.commit({ ownerUserId: owner, candidateId: newer.id });
    const before = await authority.exportOwner(owner);

    await expect(authority.inspectLocalMutationCommitLineage(query)).resolves.toMatchObject({
      status: 'committed-historical', ownerUserId: owner, candidateId: binding.candidateId,
      ordinal: binding.ordinal, currentCandidateId: newer.id,
      currentOrdinal: reserved.ordinal, currentMarker: 'absent',
    });
    const after = await authority.exportOwner(owner);
    expect(after.current).toEqual(before.current);
    expect(after.snapshot).toEqual(before.snapshot);
    expect(after.candidates).toEqual(before.candidates);
    expect(after.receipts).toEqual(before.receipts);
    expect(after.journal).toEqual(before.journal);
  });
  it('reports corrupt historical receipt lineage as unreadable instead of inferring superseded', async () => {
    const binding = await committed();
    await mutateRow(`__snapshot-authority:receipt:${owner}:${binding.ordinal}`, row => ({ ...row, ordinal: 2 }));
    await expect(authority.inspectLocalMutationCommitLineage({ ownerUserId: owner, candidateId: binding.candidateId,
      intentIdentity: binding.intentIdentity, payloadBinding: binding.payloadBinding })).resolves.toMatchObject({
      status: 'unreadable', reason: 'corrupt-metadata',
    });
  });

  it('keeps a verified committed candidate historical when another writer advances current during inspection', async () => {
    const binding = await committed();
    const successor = instance();
    const savedAt = '2026-12-06T01:00:00.000Z';
    const next = await successor.reserve({
      id: crypto.randomUUID(), ownerUserId: owner, savedAt,
      payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [] }),
    });
    const readCurrent = authority.readCommittedCurrent.bind(authority);
    vi.spyOn(authority, 'readCommittedCurrent').mockImplementationOnce(async userId => {
      await successor.commit(next);
      return readCurrent(userId);
    });

    await expect(authority.inspectLocalMutationCommitLineage(binding)).resolves.toMatchObject({
      status: 'committed-historical',
      candidateId: binding.candidateId,
      ordinal: binding.ordinal,
      currentCandidateId: next.candidateId,
      currentOrdinal: next.ordinal,
    });
    await expect(authority.issueLocalMutationProof(binding)).rejects.toMatchObject({ code: 'restore-stale' });
  });
});
