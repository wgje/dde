import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const coverage = require('../../../scripts/lib/supabase-schema-coverage.cjs') as {
  extractUnindexedPublicForeignKeys(source: string): string[];
  extractRedundantPublicIndexes(source: string): unknown[];
};
const dryRun = require('../../../scripts/validate-migration-dry-run-rollback.cjs') as {
  classifyMigration(source: string): { category: string; reasons: string[] };
};
const migrationPath = 'supabase/migrations/20261129170000_widget_user_foreign_key_indexes.sql';
const migration = fs.readFileSync(path.join(process.cwd(), migrationPath), 'utf8');
const freshInit = fs.readFileSync(path.join(process.cwd(), 'scripts/init-supabase.sql'), 'utf8').replace(/\r\n/g, '\n');
const executable = migration.replace(/^--.*$/gm, '');
const normalized = executable.replace(/\s+/g, ' ').trim().toLowerCase();

// The converged schema retires the old full instances owner/platform/sort index.
// All three CASCADE children and the SET NULL child must remain covered afterward.
const widgetForeignKeyFixture = `
  CREATE TABLE public.widget_devices (
    id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    platform text NOT NULL, revoked_at timestamptz
  );
  CREATE TABLE public.widget_instances (
    id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    platform text NOT NULL, device_id uuid NOT NULL, binding_generation integer NOT NULL,
    uninstalled_at timestamptz
  );
  CREATE TABLE public.widget_notify_events (
    webhook_id uuid PRIMARY KEY, user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    processed_at timestamptz
  );
  CREATE TABLE public.widget_notify_throttle (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE
  );
  CREATE INDEX idx_widget_devices_active_owner_platform
    ON public.widget_devices (user_id, platform) WHERE revoked_at IS NULL;
  CREATE INDEX idx_widget_instances_active_owner_platform
    ON public.widget_instances (user_id, platform) INCLUDE (device_id, binding_generation)
    WHERE uninstalled_at IS NULL;
  CREATE INDEX idx_widget_notify_events_user_processed
    ON public.widget_notify_events (user_id, processed_at DESC);
`;

describe('Widget owner foreign key indexes', () => {
  it('detects the archived-row coverage gap in the final active-only fanout schema', () => {
    expect(coverage.extractUnindexedPublicForeignKeys(widgetForeignKeyFixture)).toEqual([
      'widget_devices.user_id', 'widget_instances.user_id',
    ]);
  });

  it('covers every Widget auth.users child without duplicating the existing complete indexes', () => {
    const converged = `${widgetForeignKeyFixture}\n${migration}`;
    expect(coverage.extractUnindexedPublicForeignKeys(converged)).toEqual([]);
    expect(coverage.extractRedundantPublicIndexes(converged)).toEqual([]);
    expect(normalized).toContain('create index if not exists idx_widget_devices_user_id on public.widget_devices using btree (user_id);');
    expect(normalized).toContain('create index if not exists idx_widget_instances_user_id on public.widget_instances using btree (user_id);');
    expect(normalized.match(/\bcreate index\b/g)).toHaveLength(2);
    expect(normalized).not.toMatch(/create index[^;]+\bwhere\b/);
  });

  it('includes the complete owner FK indexes in fresh-init beside the active fanout indexes', () => {
    expect(freshInit).toContain('CREATE INDEX IF NOT EXISTS idx_widget_devices_user_id\n  ON public.widget_devices USING btree (user_id);');
    expect(freshInit).toContain('CREATE INDEX IF NOT EXISTS idx_widget_instances_user_id\n  ON public.widget_instances USING btree (user_id);');
    expect(freshInit.match(/CREATE INDEX IF NOT EXISTS idx_widget_devices_user_id/g)).toHaveLength(1);
    expect(freshInit.match(/CREATE INDEX IF NOT EXISTS idx_widget_instances_user_id/g)).toHaveLength(1);
    expect(freshInit).toContain('WHERE revoked_at IS NULL;');
    expect(freshInit).toContain('WHERE uninstalled_at IS NULL;');
  });

  it('keeps the small-table build atomic and inside the normal rollback dry-run', () => {
    expect(dryRun.classifyMigration(migration)).toEqual({ category: 'transaction-safe', reasons: [] });
    expect(executable).not.toMatch(/\b(?:BEGIN|COMMIT|ROLLBACK)\s*;/i);
    expect(executable).not.toMatch(/\bCONCURRENTLY\b/i);
    const manifest = JSON.parse(fs.readFileSync('scripts/migration-dry-run-manifest.json', 'utf8')) as {
      entries: Array<{ path: string }>;
    };
    expect(manifest.entries.some(entry => entry.path === migrationPath)).toBe(false);
  });

  it('locks both snapshots before exact bounded checks and caps lock/build duration', () => {
    const lock = 'lock table public.widget_devices, public.widget_instances in share mode;';
    expect(normalized).toContain("set local lock_timeout = '2s';");
    expect(normalized).toContain("set local statement_timeout = '15s';");
    expect(normalized.indexOf(lock)).toBeLessThan(normalized.indexOf('pg_catalog.pg_relation_size(table_oid)'));
    expect(normalized).toContain('table_bytes > 8388608');
    expect(normalized).toContain('limit 10001');
    expect(normalized).toContain('observed_rows > 10000');
    expect(migration).toContain('Prepare a separately reviewed concurrent index migration');
  });

  it('rejects wrong same-name objects and verifies complete valid uuid B-tree indexes after creation', () => {
    for (const condition of [
      'index_row.indisvalid AND index_row.indisready AND index_row.indislive',
      'index_row.indnkeyatts = 1 AND index_row.indnatts = 1',
      'index_row.indpred IS NULL AND index_row.indexprs IS NULL',
      "access_method.amname = 'btree'",
      "operator_class.opcname = 'uuid_ops' AND operator_class.opcdefault",
    ]) {
      expect(migration.split(condition)).toHaveLength(3);
    }
    expect(migration).toContain('widget owner FK index name is occupied by a different or invalid object');
    expect(migration).toContain('widget owner FK index postcondition failed');
    expect(migration).toContain("constraint_row.confrelid = 'auth.users'::pg_catalog.regclass");
    expect(migration).toContain("constraint_row.confdeltype = 'c' AND constraint_row.convalidated");
  });

  it('preserves row data and existing hot lookup indexes with a two-index-only rollback', () => {
    expect(executable).not.toMatch(/\b(?:DROP|ALTER)\s+(?:INDEX|TABLE|POLICY|FUNCTION)\b/i);
    expect(executable).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|GRANT|REVOKE)\b/i);
    for (const index of ['idx_widget_devices_user_id', 'idx_widget_instances_user_id']) {
      expect(migration).toContain(`-- DROP INDEX IF EXISTS public.${index};`);
    }
    expect(migration).not.toMatch(/CREATE INDEX[^;]*(?:platform|updated_at|device_id|binding_generation)/i);
  });
});
