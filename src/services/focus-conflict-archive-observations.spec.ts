import { describe, expect, it } from 'vitest';
import type { FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import type { DeadLetterItem } from './action-queue.types';
import { filterArchivedFocusActions, filterArchivedFocusDeadLetters } from './focus-conflict-archive-queue.helpers';
import { encodeFocusConflictSourceObservation } from './focus-conflict-source-observation.helpers';

function archivedFixture() {
  const original = { action: { id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityId: crypto.randomUUID(), entityType: 'focus-session', type: 'update', payload: { record: { snapshot: { entries: [{ title: 'local fact', manualOrder: undefined, inlineArchiveStatus: undefined }] } } }, timestamp: 1, retryCount: 0 }, failedAt: '2026-12-17T00:00:00.000Z', reason: 'remote-newer' } as unknown as DeadLetterItem;
  const raw = encodeFocusConflictSourceObservation(original)!;
  const omitted = encodeFocusConflictSourceObservation(raw.item)!;
  const archive = JSON.parse(JSON.stringify({ archives: [{ item: raw.item, sourceObservations: [raw, omitted] }] })) as FocusConflictArchiveRecord;
  return { original, omitted: omitted.item, archive };
}

describe('Focus archive observation replay fences', () => {
  it('retains exact legacy filtering for previously accepted values outside the new observation codec', () => {
    const { original } = archivedFixture();
    (original.action.payload as unknown as Record<string, unknown>)['oldValue'] = -0;
    const legacy = { archives: [{ item: original }] } as FocusConflictArchiveRecord;
    expect(filterArchivedFocusActions([original.action], legacy)).toEqual([]);
    const changed = structuredClone(original.action);
    (changed.payload as unknown as Record<string, unknown>)['oldValue'] = 0;
    expect(() => filterArchivedFocusActions([changed], legacy)).toThrow('different payload');
  });
  it('filters both preserved representations after JSON export without replaying either original', () => {
    const { original, omitted, archive } = archivedFixture();
    expect(filterArchivedFocusDeadLetters([original, omitted], archive)).toEqual([]);
    expect(filterArchivedFocusActions([original.action, omitted.action], archive)).toEqual([]);
    const fresh = { ...omitted.action, id: crypto.randomUUID(), operationId: crypto.randomUUID() };
    expect(filterArchivedFocusActions([fresh], archive)).toEqual([fresh]);
  });

  it('refuses changed content or a reused action identity carrying a different operation', () => {
    const { original, archive } = archivedFixture();
    const changed = structuredClone(original.action);
    (changed.payload as unknown as { record: { snapshot: { entries: Array<{ title: string }> } } }).record.snapshot.entries[0]!.title = 'different fact';
    expect(() => filterArchivedFocusActions([changed], archive)).toThrow('different payload');
    expect(() => filterArchivedFocusActions([{ ...original.action, operationId: crypto.randomUUID() }], archive)).toThrow('different payload');
  });

  it('fails closed on malformed observation evidence instead of hiding its source row', () => {
    const { original, archive } = archivedFixture();
    archive.archives[0]!.sourceObservations![0]!.undefinedPaths = [['action', 'id']];
    expect(() => filterArchivedFocusDeadLetters([original], archive)).toThrow('source observation');
  });
});
