import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function read(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, ' ');
}

describe('database chain convergence migrations', () => {
  it('bounds cleanup_old_logs instead of deleting an unbounded history', () => {
    const sql = normalize(read('supabase/migrations/20261130161000_bounded_cleanup_old_logs_convergence.sql'));
    expect(sql).toContain('v_batch_size CONSTANT integer := 5000');
    expect(sql).toContain('LIMIT v_batch_size FOR UPDATE OF logs SKIP LOCKED');
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.cleanup_old_logs()');
  });

  it('schedules the retirement-aware cleanup worker without embedding its bearer', () => {
    const sql = normalize(read('supabase/migrations/20261130162000_schedule_cleanup_attachments.sql'));
    expect(sql).toContain("public.get_vault_secret('widget_notify_base_url')");
    expect(sql).toContain("public.get_vault_secret('cleanup_attachments_bearer')");
    expect(sql).toContain("'/functions/v1/cleanup-attachments'");
    expect(sql).toContain("'nanoflow-cleanup-attachments'");
    expect(sql).toContain("'SELECT public.invoke_cleanup_attachments_worker();'");
    const scheduleSection = sql.slice(sql.indexOf('cron.schedule'));
    expect(scheduleSection).not.toContain('Bearer');
  });

  it('retires direct service-role attachment mutation helpers', () => {
    const sql = normalize(read('supabase/migrations/20261130163000_retire_legacy_attachment_mutation_service_role.sql'));
    for (const signature of [
      'public.purge_tasks(uuid[])',
      'public.purge_tasks_v2(uuid, uuid[])',
      'public.purge_tasks_v3(uuid, uuid[])',
      'public.cleanup_deleted_attachments(integer)',
      'public.append_task_attachment(uuid, jsonb)',
      'public.remove_task_attachment(uuid, text)',
      'public.safe_delete_tasks(uuid[], uuid)',
    ]) {
      expect(sql).toContain(`REVOKE ALL ON FUNCTION ${signature}`);
    }
  });

  it('durably enqueues attachment cleanup during explicit task purge', () => {
    const sql = normalize(read('supabase/migrations/20261130164000_durable_explicit_purge_outbox.sql'));
    expect(sql).toContain('FOR UPDATE OF t');
    expect(sql).toContain('public.attachment_object_paths');
    expect(sql).toContain('INSERT INTO public.attachment_cleanup_jobs');
    expect(sql).toContain('DELETE FROM public.tasks t');
    expect(sql).toContain('ON CONFLICT (bucket, object_path) DO NOTHING');
  });

  it('dead-letters attachment cleanup after a bounded number of failures', () => {
    const sql = normalize(read('supabase/migrations/20261130165000_attachment_cleanup_dead_letter.sql'));
    expect(sql).toContain('jobs.attempt_count + 1 >= 10');
    expect(sql).toContain("'infinity'::timestamptz");
    expect(sql).toContain("'dead-letter: ' || v_message");
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.fail_attachment_cleanup_job');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION public.fail_attachment_cleanup_job');
  });

  it('blocks writes to soft-deleted projects through the owner RLS helper', () => {
    const sql = normalize(read('supabase/migrations/20261130166000_project_owner_rls_deleted_at_convergence.sql'));
    expect(sql).toContain('AND p.deleted_at IS NULL');
    expect(sql).toContain('public.user_is_project_owner');
  });

  it('enforces same-project parent and connection endpoints', () => {
    const sql = normalize(read('supabase/migrations/20261130167000_project_scoped_graph_fk_convergence.sql'));
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_tasks_id_project_id');
    expect(sql).toContain('FOREIGN KEY (parent_id, project_id)');
    expect(sql).toContain('FOREIGN KEY (source_id, project_id)');
    expect(sql).toContain('FOREIGN KEY (target_id, project_id)');
    expect(sql).toContain('VALIDATE CONSTRAINT tasks_parent_project_fkey');
    expect(sql).toContain('VALIDATE CONSTRAINT connections_source_project_fkey');
    expect(sql).toContain('VALIDATE CONSTRAINT connections_target_project_fkey');
  });

  it('retains expired black-box action receipts on a bounded schedule', () => {
    const sql = normalize(read('supabase/migrations/20261130168000_widget_black_box_receipt_retention.sql'));
    expect(sql).toContain('public.cleanup_widget_black_box_action_receipts');
    expect(sql).toContain('LIMIT p_batch_size');
    expect(sql).toContain('FOR UPDATE OF receipts SKIP LOCKED');
    expect(sql).toContain("'nanoflow-cleanup-widget-black-box-receipts'");
  });
});
