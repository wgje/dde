import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = 'supabase/migrations/20261214090000_widget_receipt_retention.sql';
const rotateMigration = 'supabase/migrations/20261213030000_widget_rotate_receipts.sql';

function read(path: string): string {
  return fs.readFileSync(path, 'utf8');
}

describe('widget receipt retention contract', () => {
  it('schedules bootstrap cleanup and bounds rotate cleanup with owner-only authority', () => {
    const source = read(migration);
    expect(source).toContain('CREATE INDEX IF NOT EXISTS idx_widget_rotate_receipts_retention');
    expect(source).toContain("p_retention INTERVAL DEFAULT INTERVAL '30 days'");
    expect(source).toContain('p_batch_size INTEGER DEFAULT 1000');
    expect(source).toContain('FOR UPDATE OF receipts SKIP LOCKED');
    expect(source).toContain('FROM PUBLIC, anon, authenticated, service_role');
    expect(source).toContain('nanoflow-cleanup-widget-bootstrap-receipts');
    expect(source).toContain('nanoflow-cleanup-widget-rotate-receipts');
    expect(source).toContain('SELECT public.cleanup_widget_bootstrap_ticket_receipts();');
    expect(source).toContain('SELECT public.cleanup_widget_rotate_receipts();');
    expect(source).toContain("username = 'postgres'");
    expect(source).toContain('database = pg_catalog.current_database()');
    expect(source).toContain('WIDGET_RECEIPT_RETENTION_CRON_UNAVAILABLE');
    expect(source).toContain('WIDGET_RECEIPT_RETENTION_TABLE_AUTHORITY_DRIFT');
    expect(source).toContain("35 3 * * *");
    expect(source).toContain('relrowsecurity');
    expect(source).toContain('relforcerowsecurity');
    expect(source).toContain('WHERE database = pg_catalog.current_database()');
    expect(source).toContain('WIDGET_RECEIPT_RETENTION_POST_CRON_DRIFT');
  });

  it('covers boundary batching and SKIP LOCKED in executable SQL behavior', () => {
    const behavior = read('supabase/tests/database/widget-receipt-retention.sql');
    expect(behavior).toContain("INTERVAL '30 days' + INTERVAL '1 minute'");
    expect(behavior).toContain("INTERVAL '30 days' - INTERVAL '1 minute'");
    expect(behavior).toContain('dblink_connect');
    expect(behavior).toContain('FOR UPDATE');
    expect(behavior).toContain('locked receipt was deleted');
    expect(behavior).toContain('wrong cron owner/database accepted');
    expect(behavior).toContain('bootstrap cleanup historical ACL drift');
    expect(behavior).toContain('receipt table RLS/ACL authority drift');
    expect(behavior).toContain("35 3 * * *");
    expect(behavior).toContain('exact 30-day boundary must be eligible');
  });

  it('makes the old rotate migration replay-safe for exactly two or three indexes', () => {
    const source = read(rotateMigration);
    expect(source).toContain('IF v_index_count NOT IN (2, 3)');
    expect(source).toContain('idx_widget_rotate_receipts_retention');
    expect(source).toContain("'binding_expires_at', 'device_id', 'operation_id'");
    expect(source).toContain('WIDGET_ROTATE_RECEIPTS_POST_INDEX_DRIFT');
  });

  it('registers the migration and behavior test with replay metadata', () => {
    const manifest = JSON.parse(read('scripts/migration-dry-run-manifest.json')) as {
      entries: Array<{ path: string }>;
    };
    expect(manifest.entries.some(entry => entry.path === migration)).toBe(true);

    const aliases = JSON.parse(read('scripts/migration-version-alias-manifest.json')) as {
      pendingLocalMigrations: Array<{ version: string; name: string }>;
    };
    expect(aliases.pendingLocalMigrations).toContainEqual(expect.objectContaining({
      version: '20261214090000',
      name: 'widget_receipt_retention',
    }));

    const runner = read('scripts/run-database-behavior-tests.cjs');
    expect(runner).toContain("'widget-receipt-retention.sql'");

    const init = read('scripts/init-supabase.sql');
    const begin = '-- BEGIN 20261214090000_widget_receipt_retention.sql\n';
    const end = '-- END 20261214090000_widget_receipt_retention.sql';
    const beginIndex = init.indexOf(begin);
    const endIndex = init.indexOf(end, beginIndex);
    expect(beginIndex).toBeGreaterThan(init.indexOf('-- BEGIN 20261213050000_widget_bootstrap_tickets.sql\n'));
    expect(endIndex).toBeGreaterThan(beginIndex);
    expect(init.slice(beginIndex + begin.length, endIndex)).toBe(`${read(migration)}\n`);

    const types = read('src/types/supabase.ts');
    expect(types).toContain('cleanup_widget_rotate_receipts:');
  });
});
