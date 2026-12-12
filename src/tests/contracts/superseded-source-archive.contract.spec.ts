import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const ARCHIVE_DIR = 'supabase/migrations/archive/20261213-superseded-source-provenance';
const RECEIPT_PATH = 'docs/audits/2026-12-13-superseded-source-archive-readback.json';

interface Successor {
  version: string;
  path: string;
  bytes?: number;
  sha256?: string;
  md5?: string;
  note: string;
  baseline?: boolean;
}

interface ArchiveFile {
  name: string;
  bytes: number;
  sha256: string;
  successors: Successor[];
}

interface Receipt {
  files: ArchiveFile[];
  excluded: Array<{
    name: string;
    reason: string;
    active?: boolean;
    localBytes?: number;
    localMd5?: string;
    appliedStatementBytes?: number;
    appliedStatementMd5?: string;
  }>;
  qualityGate: { beforeUnmatched: number; afterUnmatched: number; exitCode: number; status: string };
  productionWrites: number;
  productionProof: boolean;
  releaseGate: string;
}

const receipt = JSON.parse(readFileSync(path.join(process.cwd(), RECEIPT_PATH), 'utf8')) as Receipt;

describe('superseded source archive', () => {
  it('keeps thirteen archived sources byte-identical and absent from the active root', () => {
    expect(receipt.files).toHaveLength(13);
    for (const file of receipt.files) {
      const archived = path.join(process.cwd(), ARCHIVE_DIR, file.name);
      const active = path.join(process.cwd(), 'supabase/migrations', file.name);
      expect(existsSync(archived), `${file.name} must be archived`).toBe(true);
      expect(existsSync(active), `${file.name} must not remain active`).toBe(false);
      const bytes = readFileSync(archived);
      expect(bytes.byteLength).toBe(file.bytes);
      expect(sha256(bytes)).toBe(file.sha256);
    }
  });

  it('records applied successor bytes, hashes and statement MD5 values', () => {
    for (const file of receipt.files) {
      for (const successor of file.successors) {
        const absolute = path.join(process.cwd(), successor.path);
        expect(existsSync(absolute), `${successor.path} must exist`).toBe(true);
        if (successor.baseline) continue;
        const bytes = readFileSync(absolute);
        expect(bytes.byteLength).toBe(successor.bytes);
        expect(sha256(bytes)).toBe(successor.sha256);
        expect(md5(bytes)).toBe(successor.md5);
      }
    }
  });

  it('binds the seven concurrent indexes to the transactional successor', () => {
    const successor = readFileSync(
      path.join(process.cwd(), 'supabase/migrations/20261124030751_concurrent_index_additions_transactional_backfill.sql'),
      'utf8',
    );
    for (const indexName of [
      'external_source_links_user_id_cursor_idx',
      'idx_cleanup_logs_attachment_cursor',
      'idx_tasks_nonempty_attachments_id',
      'idx_tasks_attachments_containment_gin',
      'idx_tasks_project_created_id',
      'idx_connection_tombstones_legacy_project_deleted',
      'idx_projects_owner_id_active',
    ]) {
      expect(successor).toContain(indexName);
    }
  });

  it('binds the operation identity, owner policy and bounded RPC sources to their applied successors', () => {
    const operation = readFileSync(
      path.join(process.cwd(), 'supabase/migrations/20261124034105_external_source_link_operation_identity_convergence.sql'),
      'utf8',
    );
    expect(operation).toContain('add column if not exists operation_id uuid');
    expect(operation).toContain('external_source_links_operation_id_unique_idx');
    expect(operation).toContain('create policy external_source_links_owner_update');

    const widget = readFileSync(
      path.join(process.cwd(), 'supabase/migrations/20261201021000_widget_notify_bounded_devices_rpc.sql'),
      'utf8',
    );
    expect(widget).toContain('Exact source: 20260716001000_widget_notify_bounded_fanout_rpc.sql');
    expect(widget).toContain('list_widget_notify_devices');

    const maintenance = readFileSync(
      path.join(process.cwd(), 'supabase/migrations/20261201019000_bounded_maintenance_convergence.sql'),
      'utf8',
    );
    expect(maintenance).toContain('cleanup_cron_job_run_details');
    expect(maintenance).not.toMatch(/grant execute on function public\.cleanup_cron_job_run_details\(interval\) to service_role/i);

    const constraints = readFileSync(
      path.join(process.cwd(), 'supabase/migrations/20261210100000_external_source_links_lowercase_constraint_repair.sql'),
      'utf8',
    );
    expect(constraints).toContain('external_source_links_target_id_lowercase_check');
    expect(constraints).toContain('external_source_links_uri_lowercase_check');

    const required = readFileSync(
      path.join(process.cwd(), 'supabase/migrations/20261124035323_keyset_index_and_required_identity_convergence.sql'),
      'utf8',
    );
    expect(required).toContain('alter table public.tasks alter column created_at set not null;');
  });

  it('keeps unapplied and applied byte-mismatch provenance separate', () => {
    const unapplied = receipt.excluded.find(row => row.name === '20260716002300_bounded_project_head_keyset_rpc.sql');
    expect(unapplied).toMatchObject({
      active: true,
      localBytes: 4006,
      localMd5: '369748b6767a274a135c806aeac14ef9',
    });
    expect(unapplied?.reason).toContain('No ledger row');

    const unappliedPath = path.join(process.cwd(), 'supabase/migrations/20260716002300_bounded_project_head_keyset_rpc.sql');
    expect(existsSync(unappliedPath)).toBe(true);
    const unappliedBytes = readFileSync(unappliedPath);
    expect(unappliedBytes.byteLength).toBe(4006);
    expect(md5(unappliedBytes)).toBe('369748b6767a274a135c806aeac14ef9');
    expect(receipt.files.some(file => file.name === '20260716002300_bounded_project_head_keyset_rpc.sql')).toBe(false);

    const applied = receipt.excluded.find(row => row.name === '20261127081154_restore_project_head_keyset_rpc.sql');
    expect(applied).toMatchObject({
      active: true,
      localBytes: 4230,
      localMd5: '701679237b5401fb6f1be563586dd562',
      appliedStatementBytes: 3841,
      appliedStatementMd5: 'c1a1adf0a699d87cae605c47670d726d',
    });
    expect(applied?.reason).toContain('separate provenance mismatch');

    const appliedPath = path.join(process.cwd(), 'supabase/migrations/20261127081154_restore_project_head_keyset_rpc.sql');
    expect(existsSync(appliedPath)).toBe(true);
    const appliedBytes = readFileSync(appliedPath);
    expect(appliedBytes.byteLength).toBe(4230);
    expect(md5(appliedBytes)).toBe('701679237b5401fb6f1be563586dd562');
    expect(appliedBytes.equals(unappliedBytes)).toBe(false);

    const ledger = JSON.parse(readFileSync(path.join(process.cwd(), 'scripts/migration-ledger-snapshot.json'), 'utf8')) as {
      rows: Array<{ version: string }>;
    };
    expect(ledger.rows.some(row => row.version === '20260716002300')).toBe(false);
    expect(ledger.rows.some(row => row.version === '20261127081154')).toBe(true);
  });

  it('keeps the migration gate red and the production proof false', () => {
    expect(receipt.qualityGate.beforeUnmatched).toBe(90);
    expect(receipt.qualityGate.afterUnmatched).toBe(77);
    expect(receipt.qualityGate.exitCode).toBe(1);
    expect(receipt.qualityGate.status).toBe('PRODUCTION_GATE_HOLD');
    expect(receipt.productionWrites).toBe(0);
    expect(receipt.productionProof).toBe(false);
    expect(receipt.releaseGate).toBe('PRODUCTION_GATE_HOLD');
  });
});

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').toUpperCase();
}

function md5(bytes: Uint8Array): string {
  return createHash('md5').update(bytes).digest('hex');
}