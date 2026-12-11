import { readFileSync, existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const migrationPath = 'supabase/migrations/20261206050000_task_delete_replay_boundary.sql';
const sql = () => readFileSync(migrationPath, 'utf8').replace(/\r\n/g, '\n');
describe('task delete forward boundary', () => {
  it('ships a forward-only exact-source task boundary', () => {
    expect(existsSync(migrationPath)).toBe(true);
    expect(sql()).toContain('a663e46d0e8fe0e3133b192c8e63ac0f');
    expect(sql()).toContain('2206f1ab8265adf005e3694d47d73fb0');
    expect(sql()).toContain('task delete boundary changed non-body function metadata');
    expect(sql()).not.toMatch(/UPDATE\s+public\.tasks/i);
  });
  it('keeps a durable no-resurrection rejection without removing explicit restore', () => {
    expect(sql()).toContain("'reason','task_deleted'");
    expect(sql()).toContain("'reason','remote-tombstone'");
    expect(sql()).toContain("IN ('task_full_upsert','task_text_update','task_structure_update','task_attachment_update')");
    expect(sql()).toContain('INSERT INTO public.sync_operation_log');
    expect(sql()).toContain('v_before_acl');
  });
  it('requires explicit null restore data and rejects ambiguous deletion aliases', () => {
    expect(sql()).toContain("IS DISTINCT FROM 'task_soft_delete'");
    expect(sql()).toContain("COALESCE(v_task->'deletedAt',v_task->'deleted_at') IS DISTINCT FROM 'null'::jsonb");
    expect(sql()).toContain("v_task->'deletedAt' IS DISTINCT FROM v_task->'deleted_at'");
    expect(sql()).toContain('4a90099fceb08c61544af6879785656a');
    expect(sql()).toContain('632be2fd651f817eeaabf0f862c7bad0');
  });
  it('keeps the init mirror exact without weakening any existing function ACL', () => {
    const init = readFileSync('scripts/init-supabase.sql', 'utf8').replace(/\r\n/g, '\n');
    const marker = '-- Source migration 20261206050000_task_delete_replay_boundary.sql\n';
    const start = init.indexOf(marker) + marker.length;
    const next = init.indexOf('-- Source migration ', start);
    const end = next === -1 ? init.length : next;
    expect(init.slice(start, end).trimEnd()).toBe(sql().trimEnd());
    expect(sql()).not.toMatch(/^(?:GRANT|REVOKE) /m);
    expect(sql()).toContain('proacl IS DISTINCT FROM v_before_acl');
  });
  it('ships real public-RPC scenarios rather than only shape assertions', () => {
    const test = readFileSync('supabase/tests/task-delete-replay-boundary.sql', 'utf8');
    expect(test).toContain('result:=public.sync_upsert_task(payload)');
    expect(test).toContain('result:=public.sync_delete_tasks');
    expect(test).toContain('after_row IS DISTINCT FROM before_row');
    expect(test).toContain('replay IS DISTINCT FROM result');
    expect(test).toContain('empty deletion field was normalized into implicit restore');
    expect(test).toContain('foreign tombstone ownership bypass');
    expect(test).toContain('historical over-limit ACK replay');
    expect(test).toContain('generate_series(1, 101)');
    expect(test).toContain('generate_series(1, 102)');
    expect(test).toContain('changed historical payload did not fail closed');
    expect(test).toContain('new over-limit delete was not rejected');
    expect(test).toContain('historical claimed task-upsert ACK was not replayed exactly');
    expect(test).toContain('dedicated_task_structure_restore_required');
    expect(test).toContain('public.sync_rpc_replay_identity');
    expect(test).toContain('ROLLBACK');
  });

});
