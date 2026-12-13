import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reviewedAttachmentReleaseFinalBlock, stripReviewedMainAppendices } from './widget-register-atomic-init.spec-helpers';

const migrationPath = 'supabase/migrations/20261213010000_attachment_restore_hold_release.sql';
const behaviorPath = 'supabase/tests/database/attachment-restore-hold-release.sql';
const previousMigrationPath = 'supabase/migrations/20261208110000_attachment_restore_durable_holds.sql';
// Forward-only provenance: the release lane must not rewrite the durable-hold
// migration it builds on. A deliberate edit requires updating this receipt.
const previousMigrationSha256 = 'f5d8d4d77abffec20fa6cb18d9f622816642764657f8a33646ccb31c48da3f50';
const initPath = 'scripts/init-supabase.sql';
const deferralManifestPath = 'scripts/fresh-init-target-rpc-deferrals.json';
const releaseMigrationSha256 = 'd4e0119981a2310a490bdf5b9793ddbb526be5386ffedcc27a9d44740e9f6edf';

const migration = fs.readFileSync(path.join(process.cwd(), migrationPath), 'utf8');
const behavior = fs.readFileSync(path.join(process.cwd(), behaviorPath), 'utf8');
const compact = (sql: string): string => sql.replace(/\s+/g, ' ').trim();

describe('attachment restore hold release contract', () => {
  it('sorts after the durable-hold migration and adds receipt columns fail-closed', () => {
    expect(path.basename(migrationPath) > path.basename(previousMigrationPath)).toBe(true);
    expect(compact(migration)).toContain('ADD COLUMN IF NOT EXISTS released_reason text');
    expect(compact(migration)).toContain('ADD COLUMN IF NOT EXISTS released_by uuid');
    expect(compact(migration)).toContain('DROP CONSTRAINT IF EXISTS attachment_restore_runs_released_receipt_check');
    expect(compact(migration)).toContain('attachment_restore_runs_released_receipt_check');
    expect(compact(migration)).toContain("released_reason IS NULL OR released_reason IN ('published', 'abandoned', 'settled')");
  });

  it('has no TTL, no automatic release, no hold deletion and no direct table write grant', () => {
    expect(migration).not.toMatch(/expires?_at|expire_attachment/i);
    expect(migration).not.toMatch(/DELETE\s+FROM\s+public\.attachment_object_restore_holds/i);
    expect(migration).not.toMatch(/GRANT\s+[^;]*attachment_restore_runs/i);
    expect(migration).not.toMatch(/GRANT\s+[^;]*attachment_object_restore_holds/i);
    expect(compact(migration)).toContain('REVOKE ALL ON FUNCTION public.release_attachment_restore_hold(uuid,uuid,text,text) FROM PUBLIC, anon');
    expect(compact(migration)).toContain('GRANT EXECUTE ON FUNCTION public.release_attachment_restore_hold(uuid,uuid,text,text) TO authenticated, service_role');
  });

  it('freezes the release signature and owner/digest/mode validation', () => {
    expect(compact(migration)).toContain('CREATE OR REPLACE FUNCTION public.release_attachment_restore_hold( p_owner_id uuid, p_restore_run_id uuid, p_expected_digest text, p_mode text ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public');
    expect(compact(migration)).toContain("p_expected_digest !~ '^[0-9a-f]{64}$'");
    expect(compact(migration)).toContain("p_mode NOT IN ('published', 'abandoned', 'settled')");
    expect(compact(migration)).toContain("'reason','owner_auth_mismatch'");
    expect(compact(migration)).toContain("'reason','restore_run_owner_mismatch'");
  });

  it('serializes with acquire on the same run advisory key and row lock', () => {
    const releaseStart = migration.indexOf('CREATE OR REPLACE FUNCTION public.release_attachment_restore_hold');
    const release = migration.slice(releaseStart);
    const advisory = release.indexOf("hashtext('attachment_restore_hold_run')");
    const rowLock = release.indexOf('FOR UPDATE;', advisory);
    expect(advisory).toBeGreaterThanOrEqual(0);
    expect(rowLock).toBeGreaterThan(advisory);
  });

  it('proves published references before any state update and keeps not-ready holding', () => {
    const releaseStart = migration.indexOf('CREATE OR REPLACE FUNCTION public.release_attachment_restore_hold');
    const release = migration.slice(releaseStart);
    const published = release.indexOf("IF p_mode = 'published'");
    const proof = release.indexOf('public.attachment_object_paths(p_owner_id, t.project_id, t.id, t.attachments, true)');
    const notReady = release.indexOf("'status','not-ready'");
    const update = release.indexOf('UPDATE public.attachment_restore_runs');
    expect(published).toBeGreaterThanOrEqual(0);
    expect(proof).toBeGreaterThan(published);
    expect(notReady).toBeGreaterThan(proof);
    expect(update).toBeGreaterThan(notReady);
  });

  it('adds a settled mode that requires tombstone-retained references and fails closed', () => {
    const releaseStart = migration.indexOf('CREATE OR REPLACE FUNCTION public.release_attachment_restore_hold');
    const release = migration.slice(releaseStart);
    const settled = release.indexOf("IF p_mode = 'settled'");
    expect(settled).toBeGreaterThan(release.indexOf("IF p_mode = 'published'"));
    expect(settled).toBeLessThan(release.indexOf('UPDATE public.attachment_restore_runs'));
    const branch = release.slice(settled, release.indexOf('UPDATE public.attachment_restore_runs'));
    // Tombstone-aware proof keeps soft-deleted attachments; published stays active-only.
    expect(compact(branch)).toContain('public.attachment_object_paths( p_owner_id, t.project_id, t.id, t.attachments, false)');
    expect(compact(branch)).toContain('t.deleted_at IS NULL AND p.deleted_at IS NULL');
    expect(compact(branch)).toContain("'reason','unreferenced_hold_paths'");
    expect(compact(branch)).toContain("'reason','no_deleted_reference'");
    expect(compact(branch)).toContain("'deleted_count',0");
    expect(branch).not.toMatch(/DELETE\s+FROM|retire_attachment|cleanup/i);
  });

  it('releases only the exact holding run and is idempotent on replay', () => {
    expect(compact(migration)).toContain("SET state = 'released', released_at = now(), released_reason = p_mode, released_by = auth.uid(), updated_at = now()");
    expect(compact(migration)).toContain("AND state = 'holding' AND payload_digest = p_expected_digest");
    expect(compact(migration)).toContain("'status','already-released'");
    expect(compact(migration)).toContain("'status','stale'");
    expect(compact(migration)).toContain("'status','missing'");
    expect(compact(migration)).toContain("'status','unauthorized'");
  });

  it('keeps released runs readable with their receipt', () => {
    const readStart = migration.indexOf('CREATE OR REPLACE FUNCTION public.read_attachment_restore_hold');
    const read = migration.slice(readStart);
    expect(read).toContain('released_reason');
    expect(read).toContain('released_by');
    expect(compact(read)).toContain("'released_at',v_released_at,'released_reason',v_released_reason,'released_by',v_released_by");
  });

  it('converges all eight fences to holding runs only', () => {
    const fenceJoins = migration.match(/JOIN public\.attachment_restore_runs AS r/g) ?? [];
    const holdingChecks = migration.match(/r\.state = 'holding'/g) ?? [];
    expect(fenceJoins).toHaveLength(8);
    expect(holdingChecks).toHaveLength(8);
    expect(compact(migration)).toContain("WHERE h.bucket = 'attachments' AND h.object_path = path AND r.state = 'holding'");
    expect(compact(migration)).toContain("WHERE h.project_id = tasks.project_id AND h.task_id = tasks.id AND r.state = 'holding'");
    expect(compact(migration)).toContain("WHERE h.project_id = p_project_id AND h.task_id = p_task_id AND r.state = 'holding'");
  });

  it('is embedded once in the reviewed fresh-init appendix order', () => {
    const init = fs.readFileSync(path.join(process.cwd(), initPath), 'utf8');
    expect(createHash('sha256').update(fs.readFileSync(path.join(process.cwd(), migrationPath))).digest('hex')).toBe(releaseMigrationSha256);
    // The release appendix is no longer the last appendix. The reviewed helper
    // enforces the complete owner -> release -> rotate -> summary -> ticket
    // order, exact bytes, single insertion, and terminal ticket appendix.
    expect(stripReviewedMainAppendices(init).length).toBeLessThan(init.length);
    expect(init).toContain(reviewedAttachmentReleaseFinalBlock() + '\n\n');
    expect(init.split('-- BEGIN ' + path.basename(migrationPath) + '\n')).toHaveLength(2);
    expect(init.split('-- END ' + path.basename(migrationPath)).length).toBe(2);
  });

  it('no longer defers the release RPC from fresh init', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), deferralManifestPath), 'utf8')) as {
      format: string;
      deferredRpcDeclarations: Array<{ rpcName: string }>;
    };
    expect(manifest.format).toBe('FRESH_INIT_TARGET_RPC_DEFERRALS_V1');
    expect(manifest.deferredRpcDeclarations.map(entry => entry.rpcName))
      .not.toContain('release_attachment_restore_hold');
  });

  it('does not rewrite the durable-hold migration it builds on', () => {
    const previous = fs.readFileSync(path.join(process.cwd(), previousMigrationPath));
    expect(createHash('sha256').update(previous).digest('hex')).toBe(previousMigrationSha256);
  });

  it('behavior test covers published, settled, not-ready, abandoned, idempotent, stale, cross-owner and fence transitions', () => {
    for (const marker of [
      "'published'",
      "'abandoned'",
      "'settled'",
      "'not-ready'",
      "'already-released'",
      "'stale'",
      "'unauthorized'",
      "'shielded'",
      "'released'",
    ]) {
      expect(behavior).toContain(marker);
    }
    expect(behavior).toContain('soft-deleted attachment');
    expect(behavior).toContain('settled trash acquire');
    expect(behavior).toContain('holding settled run did not block trash cleanup');
    expect(behavior).toContain('settled accepted an active-only run');
    expect(behavior).toContain('settled treated a missing reference as deleted');
    expect(behavior).toContain('settled release still blocked trash cleanup');
    expect(behavior).toContain('second holding run still shields');
    expect(behavior).toContain('released run no longer shields');
    expect(behavior).toContain('ROLLBACK;');
    expect(behavior).toContain('attachment restore hold release behavior PASS');
  });
});
