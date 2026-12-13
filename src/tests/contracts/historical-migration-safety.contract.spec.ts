import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const taskOnlyPath = 'supabase/migrations/20261211002339_task_structure_standalone_restore.sql';
const offlinePayloadPath = 'supabase/migrations/20261211002532_offline_connection_domain_payload.sql';
const taskOnly = readFileSync(taskOnlyPath, 'utf8');
const offlinePayload = readFileSync(offlinePayloadPath, 'utf8');
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe('historical migration source safety', () => {
  it('keeps the reviewed task-only restore source bytes', () => {
    expect(sha256(taskOnly)).toBe('95af5a64b27d87f7da670836e8f98f4aabeaf50e6a64c0fda7de3533a1a2674a');
  });

  it('keeps the reviewed offline connection payload source bytes', () => {
    expect(sha256(offlinePayload)).toBe('2a0c4a3fe4c00df0934e500ad2ff09fbfe3c8088f0b0bcd770984f58598b723c');
  });

  it('does not reintroduce the weaker task-only restore implementation', () => {
    for (const marker of [
      "v_receipt.manifest_digest <> v_manifest.manifest_digest",
      "reason', 'member_count_mismatch",
      "reason', 'deleted_parent_identity_mismatch",
      "reason', 'deleted_task_identity_mismatch",
      "reason', 'malformed_manifest_root_postimage",
      "reason', 'member_missing",
      "reason', 'task_tombstoned",
      "reason', 'root_postimage_mismatch",
      'FROM public.task_tombstones tt',
      'WHERE t.project_id = v_project_id AND t.parent_id = v_deleted_task_id',
      'WHERE c.project_id = v_project_id AND (c.source_id = v_deleted_task_id OR c.target_id = v_deleted_task_id)',
    ]) expect(taskOnly).toContain(marker);
    expect(taskOnly).not.toContain("reason', 'task_only_requires_single_deleted_root");
    expect(taskOnly).not.toContain("reason', 'deleted_root_mismatch");
  });

  it('keeps the task-only migration replayable without dropping reviewed state', () => {
    expect(taskOnly).toMatch(/^BEGIN;/);
    expect(taskOnly).toContain("SET LOCAL lock_timeout = '5s'");
    expect(taskOnly).toContain('CREATE TABLE IF NOT EXISTS public.task_structure_task_only_restore_receipts');
    expect(taskOnly).toContain('CREATE INDEX IF NOT EXISTS idx_task_structure_task_only_restores_owner_project');
    expect(taskOnly).toContain('CREATE INDEX IF NOT EXISTS idx_task_structure_task_only_restores_project');
    expect(taskOnly).toContain('DROP POLICY IF EXISTS task_structure_task_only_restores_owner_access');
    expect(taskOnly).toContain('DROP TRIGGER IF EXISTS zz_task_structure_task_only_terminal_guard');
    expect(taskOnly).not.toMatch(/DROP TABLE(?: IF EXISTS)? public\.task_structure_task_only_restore_receipts/i);
    expect(taskOnly.trim()).toMatch(/COMMIT;$/);
  });

  it('keeps both helper and domain-apply ACL drift fences', () => {
    for (const marker of [
      "v_helper oid := pg_catalog.to_regprocedure('public.sync_offline_connection_rpc_payload(jsonb)')",
      "has_function_privilege('anon', v_helper, 'EXECUTE')",
      "has_function_privilege('authenticated', v_helper, 'EXECUTE')",
      "has_function_privilege('service_role', v_helper, 'EXECUTE')",
      "has_function_privilege('anon', v_oid, 'EXECUTE')",
      "has_function_privilege('authenticated', v_oid, 'EXECUTE')",
      "NOT has_function_privilege('service_role', v_oid, 'EXECUTE')",
      "RAISE EXCEPTION 'offline connection helper ACL drift'",
      "RAISE EXCEPTION 'offline domain apply ACL drift'",
      'IF v_after IS DISTINCT FROM v_expected_after THEN',
    ]) expect(offlinePayload).toContain(marker);
  });

  it('checks ACL drift before the helper revoke can erase it', () => {
    const precondition = offlinePayload.indexOf('DO $offline_connection_acl_precondition$');
    const helperRevoke = offlinePayload.indexOf(
      'REVOKE ALL ON FUNCTION public.sync_offline_connection_rpc_payload(JSONB)',
    );
    const patch = offlinePayload.indexOf('DO $offline_connection_domain_patch$');
    expect(precondition).toBeGreaterThan(-1);
    expect(helperRevoke).toBeGreaterThan(precondition);
    expect(patch).toBeGreaterThan(precondition);
    expect(offlinePayload).toContain("RAISE EXCEPTION 'offline connection helper ACL drift'");
    expect(offlinePayload).toContain("RAISE EXCEPTION 'offline domain apply ACL drift'");
  });

  it('keeps offline payload replay on the exact reviewed postimage branch', () => {
    expect(offlinePayload).toMatch(/^-- Normalize the legacy offline command envelope/);
    expect(offlinePayload).toContain('BEGIN;');
    expect(offlinePayload).toContain("WHEN 'd308f517497e753e3240d203a7d27ce3' THEN '8cab17cca4e94a7ce18d8d185025e3a9'");
    expect(offlinePayload).toContain("WHEN 'd35c14e7dbc1befe97ffdc5d5dac8f8d' THEN 'afa82b345cb6f8331c5af6c17840db9e'");
    expect(offlinePayload).toContain("IF v_before IN ('8cab17cca4e94a7ce18d8d185025e3a9', 'afa82b345cb6f8331c5af6c17840db9e') THEN");
    expect(offlinePayload).toContain('v_definition := replace(v_definition, v_old, v_new);');
    expect(offlinePayload).toContain("EXECUTE v_definition;");
    expect(offlinePayload.trim()).toMatch(/COMMIT;$/);
  });
});
