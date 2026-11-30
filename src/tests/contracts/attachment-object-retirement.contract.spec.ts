import fs from 'node:fs';
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { stripApprovedInitBlackboxOwnerFence } from './blackbox-owner-conflict-fence.helpers';

const migrationFile = 'supabase/migrations/20261129130000_attachment_object_retirement_protocol.sql';
const migration = fs.readFileSync(migrationFile, 'utf8');
const suffix = '\n\n-- FINAL CONVERGENCE: 20261129130000 attachment object retirement protocol\n';
// Updated after removing the two duplicate Widget owner-index declarations; the reviewed preimage is otherwise unchanged.
const priorInitSha256 = '3ff0e526516c6519b059ff3ee991853c29b18009d48b54fee2d4b4ac0fb408a1';

describe('permanent attachment object retirement protocol', () => {
  it('preserves all historical fresh-init bytes and appends the exact reviewed migration', () => {
    const init = fs.readFileSync('scripts/init-supabase.sql', 'utf8');
    const index = init.indexOf(suffix);
    expect(index).toBeGreaterThan(0);
    expect(init.indexOf(suffix, index + 1)).toBe(-1);
    const migrationStart = index + suffix.length;
    expect(init.slice(migrationStart, migrationStart + migration.length)).toBe(migration);
    const postMigration = init.slice(migrationStart + migration.length);
    expect(postMigration).toContain('-- FINAL CONVERGENCE: deny direct hard-delete of attachment-bearing entities');
    expect(postMigration).toContain('REVOKE DELETE ON TABLE public.projects, public.tasks FROM PUBLIC, anon, authenticated;');
    expect(crypto.createHash('sha256').update(stripApprovedInitBlackboxOwnerFence(Buffer.from(init.slice(0, index)))).digest('hex')).toBe(priorInitSha256);
  });
  it('keeps the attachment-aware retention override callable only by its cron owner', () => {
    const init = fs.readFileSync('scripts/init-supabase.sql', 'utf8');
    const convergenceMarker = '-- Scheduled maintenance functions converged to pg_cron owner-only execution.';
    const finalInit = init.slice(init.lastIndexOf(convergenceMarker));
    const ownerOnlyRevoke = 'REVOKE ALL ON FUNCTION public.cleanup_old_deleted_tasks()\n  FROM PUBLIC, anon, authenticated, service_role;';
    expect(migration).toContain(ownerOnlyRevoke);
    expect(finalInit).toContain(ownerOnlyRevoke);
    expect(migration).not.toMatch(/GRANT EXECUTE ON FUNCTION public\.cleanup_old_deleted_tasks\(\)\s+TO service_role;/i);
    expect(finalInit).not.toMatch(/GRANT EXECUTE ON FUNCTION public\.cleanup_old_deleted_tasks\(\)\s+TO service_role;/i);
  });
  it('skips only optional personal-retention scheduling when pg_cron is absent', () => {
    const init = fs.readFileSync('scripts/init-supabase.sql', 'utf8');
    expect(init).toContain("IF to_regclass('cron.job') IS NULL THEN");
    expect(init).toContain('Skipping personal retention cron convergence; pg_cron job table is absent.');
  });
  it('keeps retirement proof separate from disposable cloud outbox receipts', () => {
    expect(migration).toContain('PRIMARY KEY (bucket, object_path)');
    expect(migration).toContain('ALTER TABLE public.attachment_object_retirements FORCE ROW LEVEL SECURITY');
    expect(migration).toContain('FROM PUBLIC, anon, authenticated, service_role');
    expect(migration).not.toMatch(/DELETE\s+FROM\s+(?:public\.)?attachment_object_retirements/i);
    expect(migration).not.toMatch(/GRANT\s+(?:ALL|UPDATE|DELETE|INSERT).*attachment_object_retirements/i);
  });
  it('guards all task metadata writers and locks the same immutable path as retirement', () => {
    expect(migration).toContain('BEFORE INSERT OR UPDATE OF attachments,project_id,id ON public.tasks');
    expect(migration).toContain("CONSTRAINT = 'attachment_object_path_retired'");
    expect(migration.match(/hashtextextended\('nanoflow:attachment:attachments:'/g)).toHaveLength(4);
    expect(migration).toContain("'status','referenced'");
    expect(migration).toContain('retirement identity conflict');
    expect(migration).toContain("'status', CASE WHEN path = ANY(existing_paths) THEN 'already-retired' ELSE 'retired' END");
    expect(migration).toContain('bounded_retire_attachment_jobs_then_delete');
    expect(migration).toContain('attachment_paths := public.attachment_object_paths(');
  });
  it('uses supported restrictive Storage policies without editing Storage metadata', () => {
    expect(migration).toContain('AS RESTRICTIVE FOR INSERT TO authenticated');
    expect(migration).toContain('AS RESTRICTIVE FOR UPDATE TO authenticated');
    expect(migration).toContain('AS RESTRICTIVE FOR DELETE TO authenticated');
    expect(migration).not.toMatch(/(?:INSERT\s+INTO|DELETE\s+FROM|UPDATE)\s+storage\.objects/i);
    expect(migration).not.toMatch(/CREATE\s+TRIGGER[^;]+ON\s+storage\.objects/is);
  });
  it('enforces retirement before every actual application and worker Storage deletion', () => {
    for (const file of [
      'src/services/attachment.service.ts',
      'src/services/attachment-cleanup-outbox.service.ts',
      'src/app/core/services/sync/tombstone-remote-cleanup.helpers.ts',
      'supabase/functions/cleanup-attachments/cleanup-outbox.ts',
    ]) {
      const source = fs.readFileSync(file, 'utf8');
      expect(source, file).toContain('retireAttachmentObjectsBeforeDelete(');
      expect(source, file).toMatch(/if \(!retirement\.ok\)/);
    }
    const upload = fs.readFileSync('src/services/attachment.service.ts', 'utf8');
    expect(upload).toContain('this.cleanupCancelledStorageUpload(context, generation)');
    expect(upload).toContain('await this.deleteFiles(ownerUserId, [context.filePath])');
    expect(upload).toContain('await this.cleanupOutbox.enqueuePaths([context.filePath], { ownerUserId })');
  });
  it('rejects unsupported transaction snapshots before any retirement path operation', () => {
    expect(migration.match(/current_setting\('transaction_isolation'\) IS DISTINCT FROM 'read committed'/g)).toHaveLength(3);
    expect(migration.match(/requires READ COMMITTED isolation/g)).toHaveLength(3);
    expect(migration.match(/ERRCODE = '25000'/g)).toHaveLength(3);
  });
  it('uses a SQL-string-safe backslash removal and the complete ECMAScript trim set', () => {
    expect(migration).toContain("'/' || chr(92) || '<>:\"|?*'");
    for (const codePoint of [9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279]) {
      expect(migration).toContain(`chr(${codePoint})`);
    }
    expect(migration).not.toContain('btrim(regexp_replace(regexp_replace(file_ext');
  });
  it('patches purge path construction through the same canonical legacy/generation resolver', () => {
    expect(migration).toContain('attachment_paths := attachment_paths || public.attachment_object_paths(');
    expect(migration).toContain('attachment-path preimage changed; review before applying');
    expect(migration).toContain("object_id := object_id || '--' || (a->>'storageGeneration')");
  });
});
