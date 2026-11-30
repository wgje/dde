import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { approvedInitBlackboxOwnerFence, blackboxOwnerFenceMarker, stripApprovedInitBlackboxOwnerFence } from './blackbox-owner-conflict-fence.helpers';

const migrationPath = 'supabase/migrations/20261129120000_sync_upsert_blackbox_entry_owner_conflict_fence.sql';
const readMigration = (): string => fs.readFileSync(migrationPath, 'utf8');

describe('blackbox atomic owner conflict fence', () => {
  it('binds the forward patch to the reviewed production source before execution', () => {
    const sql = readMigration();
    expect(sql).toContain("md5(v_body) <> 'fad6d03279d5cee3943f28527c16e192'");
    expect(sql.indexOf("md5(v_body) <> 'fad6d03279d5cee3943f28527c16e192'"))
      .toBeLessThan(sql.indexOf('EXECUTE v_patched_definition;'));
    expect(sql).toContain('expected one reviewed blackbox conflict UPDATE RETURNING clause');
    expect(sql).toContain('blackbox owner conflict migration postcondition failed');
  });

  it('rejects a late different-owner collision instead of certifying an applied result', () => {
    const sql = readMigration();
    expect(sql).toContain('WHERE b.user_id = v_user');
    expect(sql).toContain('RETURNING b.updated_at INTO v_written_updated;');
    expect(sql).toContain('IF NOT FOUND THEN');
    expect(sql).toContain("'status', 'unauthorized', 'reason', 'entry_owned_by_other'");
    expect(sql).toContain("'operation_id', v_op_id, 'entry_id', v_entry_id");
    expect(sql).toContain('client_git_sha, client_origin, result_payload)');
    expect(sql).toContain('RETURN v_result;');
  });

  it('keeps the fresh-init private implementation fenced while retaining its replay wrapper', () => {
    const sql = fs.readFileSync('scripts/init-supabase.sql', 'utf8');
    const approved = approvedInitBlackboxOwnerFence();
    expect(sql).toContain(approved);
    expect(approved).toContain("to_regprocedure('public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb)')");
    expect(sql.indexOf(blackboxOwnerFenceMarker)).toBeGreaterThan(
      sql.indexOf('RETURN public.sync_upsert_blackbox_entry__unguarded_20260628(payload);'),
    );
    expect(sql).toContain('public.sync_resolve_operation_replay(v_op_id, v_user, payload)');
  });

  it('does not exempt mutations inside or surrounding the approved init append', () => {
    const prefix = Buffer.from('frozen-prefix');
    const approved = Buffer.from(approvedInitBlackboxOwnerFence());
    expect(stripApprovedInitBlackboxOwnerFence(Buffer.concat([prefix, approved])).equals(prefix)).toBe(true);
    expect(() => stripApprovedInitBlackboxOwnerFence(Buffer.concat([prefix, approved, Buffer.from('tail')]))).toThrow();
    expect(() => stripApprovedInitBlackboxOwnerFence(Buffer.from('frozen-prefix' + approved.toString().replace('WHERE b.user_id = v_user', 'WHERE true')))).toThrow();
  });
  it('does not change grants, ownership, Auth rows, or table RLS', () => {
    const sql = readMigration();
    expect(sql).not.toMatch(/\b(?:GRANT|REVOKE|ALTER\s+FUNCTION|ALTER\s+TABLE|POLICY)\b/i);
    expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\s+(?:INTO\s+|TABLE\s+)?auth\.users\b/i);
    expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\s+(?:INTO\s+|TABLE\s+)?public\.(?!sync_operation_log\b)[a-z_]+/i);
  });
});