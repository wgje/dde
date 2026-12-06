import { describe, expect, it } from 'vitest';
import {
  assertDecimalRevision, parseTaskStructureKeepChildrenAppliedReceipt,
  parseTaskStructureKeepChildrenRestoreReceipt, TaskStructureKeepChildrenManifestError,
  validateTaskStructureKeepChildrenDeclaration,
  type TaskStructureKeepChildrenDeclaration,
} from './task-structure-keep-children-manifest';

const operation = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const project = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const parent = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const child = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
const restore = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5';
function applied() {
  return { status: 'applied', operation_id: operation, project_id: project, member_count: 2, connection_count: 0, connection_manifest: [],
    request_digest: 'a'.repeat(64), manifest_digest: 'b'.repeat(64), members: [
      { task_id: parent, pre_revision: '9007199254740993', post_revision: '9007199254740994' },
      { task_id: child, pre_revision: '3', post_revision: '4' },
    ] };
}
function restored() {
  return { status: 'applied', operation_id: operation, restore_operation_id: restore,
    project_id: project, manifest_digest: 'b'.repeat(64), restored_count: 2, connection_count: 0, restored_connection_count: 0, connection_ids: [],
    members: [{ task_id: parent, restored_revision: '9007199254740995' }, { task_id: child, restored_revision: '5' }] };
}

describe('operation-bound structure receipt validation', () => {
  it('keeps decimal revisions exact above Number.MAX_SAFE_INTEGER', () => {
    expect(parseTaskStructureKeepChildrenAppliedReceipt(applied()).members[0].preRevision).toBe('9007199254740993');
  });
  it.each(['3', '2', '5'])('refuses non-unit database revision transition %s', post => {
    const raw = applied(); raw.members[1].post_revision = post;
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt(raw)).toThrow(TaskStructureKeepChildrenManifestError);
  });
  it('does not mistake a repeated member for complete forward coverage', () => {
    const raw = applied(); raw.members[1] = { ...raw.members[0] };
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt(raw)).toThrow(TaskStructureKeepChildrenManifestError);
  });
  it('does not accept UUID case aliases as distinct forward members', () => {
    const raw = applied(); raw.members[1].task_id = parent.toUpperCase();
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt(raw)).toThrow(TaskStructureKeepChildrenManifestError);
  });
  it('does not mistake a repeated member for complete inverse coverage', () => {
    const raw = restored(); raw.members[1] = { ...raw.members[0] };
    expect(() => parseTaskStructureKeepChildrenRestoreReceipt(raw)).toThrow(TaskStructureKeepChildrenManifestError);
  });
  it.each([null, [], 'not-an-object'])('classifies malformed member as a refusal, not a TypeError (%j)', member => {
    const raw = applied(); (raw.members as unknown[])[0] = member;
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt(raw)).toThrow(TaskStructureKeepChildrenManifestError);
  });
  it('rejects decimal revisions outside the database bigint contract', () => {
    expect(() => assertDecimalRevision('9223372036854775808')).toThrow(TaskStructureKeepChildrenManifestError);
  });
  it('checks the parent reference of the deleted task before serialization', () => {
    const member = { expectedPreRevision: '3', stage: 1, order: 0, rank: 0, x: 0, y: 0, shortId: null,
      deletedAt: null, parkingMeta: null, postParentId: null, postStage: 1, postOrder: 0,
      postRank: 0, postX: 0, postY: 0, postShortId: null, postDeletedAt: null, postParkingMeta: null };
    expect(() => validateTaskStructureKeepChildrenDeclaration({ version: 1, operationId: operation,
      projectId: project, deletedTaskId: parent, members: [
        { ...member, taskId: parent, parentId: 'not-a-uuid' }, { ...member, taskId: child, parentId: parent },
      ] })).toThrow(TaskStructureKeepChildrenManifestError);
  });
});


describe('receipt-to-request correlation', () => {
  const member = { stage: 1, order: 0, rank: 0, x: 0, y: 0, shortId: null, deletedAt: null,
    parkingMeta: null, postParentId: null, postStage: 1, postOrder: 0, postRank: 0, postX: 0, postY: 0,
    postShortId: null, postDeletedAt: null, postParkingMeta: null };
  const declaration: TaskStructureKeepChildrenDeclaration = { version: 1, operationId: operation, projectId: project, deletedTaskId: parent,
    members: [{ ...member, taskId: parent, parentId: null, expectedPreRevision: '9007199254740993',
      postStage: null, postDeletedAt: '2026-12-07T00:00:00.000Z' },
      { ...member, taskId: child, parentId: parent, expectedPreRevision: '3' }] };
  it.each(['declared-id', 'member-id'])('uses UUID identity rather than text case for deleted parent (%s)', variant => {
    const request = structuredClone(declaration);
    if (variant === 'declared-id') request.deletedTaskId = parent.toUpperCase();
    else request.members[0].taskId = parent.toUpperCase();
    expect(() => validateTaskStructureKeepChildrenDeclaration(request)).not.toThrow();
  });
  it('does not bypass child promotion checks through a parent UUID case alias', () => {
    const request = structuredClone(declaration);
    request.members[1].parentId = parent.toUpperCase();
    request.members[1].postParentId = parent.toUpperCase();
    expect(() => validateTaskStructureKeepChildrenDeclaration(request)).toThrow('invalid-promoted-parent');
  });
  it('accepts exact declaration regardless of member ordering', () => {
    const raw = applied(); raw.members.reverse();
    expect(parseTaskStructureKeepChildrenAppliedReceipt(raw, declaration).memberCount).toBe(2);
  });
  it.each(['operation_id', 'project_id'] as const)('refuses another forward %s', field => {
    const raw = applied(); raw[field] = restore;
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt(raw, declaration)).toThrow('applied-receipt-binding-mismatch');
  });
  it('refuses same-count but different members and different baseline', () => {
    const raw = applied(); raw.members[1].task_id = restore;
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt(raw, declaration)).toThrow('applied-receipt-binding-mismatch');
    const other = applied(); other.members[1].pre_revision = '4'; other.members[1].post_revision = '5';
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt(other, declaration)).toThrow('applied-receipt-binding-mismatch');
  });
  const inverseExpectation = () => ({ request: { operation_id: operation, restore_operation_id: restore,
    manifest_digest: 'b'.repeat(64) }, applied: parseTaskStructureKeepChildrenAppliedReceipt(applied()) });
  it('accepts an inverse bound to original operation, manifest, exact members and next revision', () => {
    expect(parseTaskStructureKeepChildrenRestoreReceipt(restored(), inverseExpectation()).restoredCount).toBe(2);
  });
  it.each(['operation_id', 'restore_operation_id', 'project_id', 'manifest_digest'] as const)(
    'refuses a substituted inverse %s', field => {
      const raw = restored(); raw[field] = field === 'manifest_digest' ? 'c'.repeat(64) : child;
      expect(() => parseTaskStructureKeepChildrenRestoreReceipt(raw, inverseExpectation())).toThrow('restore-receipt-binding-mismatch');
    });
  it('refuses a same-size inverse with missing member or wrong revision', () => {
    const raw = restored(); raw.members[1].task_id = restore;
    expect(() => parseTaskStructureKeepChildrenRestoreReceipt(raw, inverseExpectation())).toThrow('restore-receipt-binding-mismatch');
    const other = restored(); other.members[1].restored_revision = '6';
    expect(() => parseTaskStructureKeepChildrenRestoreReceipt(other, inverseExpectation())).toThrow('restore-receipt-binding-mismatch');
  });
  it('accepts a single affected task when the keep-children operation has no active children', () => {
    const raw = applied(); raw.member_count = 1; raw.members = raw.members.slice(0, 1);
    expect(parseTaskStructureKeepChildrenAppliedReceipt(raw).memberCount).toBe(1);
    const inverse = restored(); inverse.restored_count = 1; inverse.members = inverse.members.slice(0, 1);
    expect(parseTaskStructureKeepChildrenRestoreReceipt(inverse).restoredCount).toBe(1);
  });
  it('requires complete connection settlement evidence even when no relations were affected', () => {
    const raw = applied(); delete (raw as Partial<typeof raw>).connection_count;
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt(raw)).toThrow(TaskStructureKeepChildrenManifestError);
  });
  it('refuses an incomplete or substituted forward relation set', () => {
    const expected = { ...declaration, connections: [{ connectionId: restore }] };
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt(applied(), expected))
      .toThrow('applied-receipt-binding-mismatch');
    const raw = { ...applied(), connection_count: 2, connection_manifest: [{ connection_id: restore }, { connection_id: restore.toUpperCase() }] };
    expect(() => parseTaskStructureKeepChildrenAppliedReceipt(raw)).toThrow('duplicate-receipt-connection');
  });
  it('binds inverse relation settlement to the original applied relation ids', () => {
    const forward = parseTaskStructureKeepChildrenAppliedReceipt({ ...applied(), connection_count: 1,
      connection_manifest: [{ connection_id: restore }] });
    const expected = { ...inverseExpectation(), applied: forward };
    expect(() => parseTaskStructureKeepChildrenRestoreReceipt(restored(), expected))
      .toThrow('restore-receipt-binding-mismatch');
    const raw = { ...restored(), connection_count: 1, restored_connection_count: 1, connection_ids: [child] };
    expect(() => parseTaskStructureKeepChildrenRestoreReceipt(raw, expected))
      .toThrow('restore-receipt-binding-mismatch');
    expect(parseTaskStructureKeepChildrenRestoreReceipt({ ...raw, connection_ids: [restore] }, expected).connectionIds)
      .toEqual([restore]);
  });

  it('does not accept claimed relation coverage when inverse affected-row count differs', () => {
    expect(() => parseTaskStructureKeepChildrenRestoreReceipt({ ...restored(), restored_connection_count: 1 }))
      .toThrow('restored-connection-count-mismatch');
  });

});
