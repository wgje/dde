import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

const projectRoot = process.cwd();
const indexPath = path.join(projectRoot, 'supabase/functions/widget-notify/index.ts');
const helperPath = path.join(projectRoot, 'supabase/functions/widget-notify/semantic-event-id.ts');
const migrationsDir = path.join(projectRoot, 'supabase/migrations');
const ownerId = '00000000-0000-4000-8000-000000000001';
const sessionId = '00000000-0000-4000-8000-000000000003';

function read(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8');
}

async function loadHelper() {
  expect(fs.existsSync(helperPath), 'semantic event helper should exist').toBe(true);
  return import(pathToFileURL(helperPath).href) as Promise<{
    buildFocusSemanticEventId: (
      source: 'direct-notify' | 'committed-db-webhook',
      payload: Record<string, unknown>,
    ) => string | null;
  }>;
}

function focusPayload(input: {
  type: 'INSERT' | 'UPDATE' | 'DELETE';
  recordEndedAt: string | null | undefined;
  oldRecordEndedAt?: string | null;
  widgetFocusChanged?: boolean;
}) {
  const record = input.recordEndedAt === undefined
    ? null
    : {
      id: sessionId,
      user_id: ownerId,
      ended_at: input.recordEndedAt,
      updated_at: '2026-12-29T10:00:00.000001Z',
    };
  const old_record = input.oldRecordEndedAt === undefined
    ? null
    : {
      id: sessionId,
      user_id: ownerId,
      ended_at: input.oldRecordEndedAt,
      updated_at: '2026-12-29T09:59:59.000001Z',
    };
  return {
    type: input.type,
    table: 'focus_sessions',
    record,
    old_record,
    ...(input.widgetFocusChanged === undefined ? {} : { widget_focus_changed: input.widgetFocusChanged }),
  };
}

describe('widget notify Focus semantic event dedupe', () => {
  it('derives one lifecycle identity for direct and committed Focus start/end events', async () => {
    const { buildFocusSemanticEventId } = await loadHelper();

    const directStart = buildFocusSemanticEventId('direct-notify', focusPayload({
      type: 'UPDATE',
      recordEndedAt: null,
      oldRecordEndedAt: '2026-12-29T09:59:59.000001Z',
    }));
    const dbStart = buildFocusSemanticEventId('committed-db-webhook', focusPayload({
      type: 'INSERT',
      recordEndedAt: null,
    }));
    const directEnd = buildFocusSemanticEventId('direct-notify', focusPayload({
      type: 'UPDATE',
      recordEndedAt: '2026-12-29T10:01:00.000001Z',
      oldRecordEndedAt: null,
    }));
    const dbEnd = buildFocusSemanticEventId('committed-db-webhook', focusPayload({
      type: 'UPDATE',
      recordEndedAt: '2026-12-29T10:01:00.000001Z',
      oldRecordEndedAt: null,
    }));

    expect(directStart).not.toBeNull();
    expect(directStart).toBe(dbStart);
    expect(directEnd).not.toBeNull();
    expect(directEnd).toBe(dbEnd);
    expect(directStart).not.toBe(directEnd);
  });

  it('does not collapse legitimate active-session semantic revisions', async () => {
    const { buildFocusSemanticEventId } = await loadHelper();

    expect(buildFocusSemanticEventId('committed-db-webhook', focusPayload({
      type: 'UPDATE',
      recordEndedAt: null,
      oldRecordEndedAt: null,
      widgetFocusChanged: true,
    }))).toBeNull();
    expect(buildFocusSemanticEventId('committed-db-webhook', {
      type: 'UPDATE',
      table: 'tasks',
      record: { id: 'task-1', updated_at: '2026-12-29T10:00:00Z' },
      old_record: { id: 'task-1', updated_at: '2026-12-29T09:59:59Z' },
    })).toBeNull();
    expect(buildFocusSemanticEventId('direct-notify', {
      type: 'UPDATE',
      table: 'focus_sessions',
      record: { id: 'not-a-uuid', user_id: ownerId, ended_at: null },
      old_record: null,
    })).toBeNull();
  });

  it('retains the transport id while using the semantic id for server claim and FCM delivery', () => {
    const source = read(indexPath);

    expect(source).toContain("from './semantic-event-id.ts'");
    expect(source).toContain('const semanticEventId = buildFocusSemanticEventId(notifySource, payload);');
    expect(source).toContain('beginNotifyEvent(client, webhookId, semanticEventId, payload, summaryCursor, durableDispatch)');
    expect(source).toContain('deliveryEventId');
    expect(source).toContain('webhookId: deliveryEventId');
    expect(source).toContain('eventId: deliveryEventId');
    expect(source).toContain('semantic_event_id');
  });

  it('ships an additive unique semantic-key migration without rewriting legacy rows', () => {
    const migrationName = fs.readdirSync(migrationsDir)
      .find(name => /^20261229\d{6}_widget_notify_semantic_dedupe\.sql$/.test(name));
    expect(migrationName, 'semantic dedupe migration should exist').toBeDefined();

    const sql = read(path.join(migrationsDir, migrationName as string));
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS semantic_event_id TEXT');
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS');
    expect(sql).toContain('(semantic_event_id)');
    expect(sql).toContain('WHERE semantic_event_id IS NOT NULL');
    expect(sql).not.toMatch(/UPDATE\s+public\.widget_notify_events\s+SET\s+semantic_event_id/i);
    expect(sql).not.toMatch(/DELETE\s+FROM\s+public\.widget_notify_events/i);
  });

  it('settles a losing outbox transport using the scoped receipt identified by the linked response', () => {
    const sql = read(path.join(migrationsDir, '20261229020000_widget_notify_semantic_dedupe.sql'));
    const databaseTest = read(path.join(
      projectRoot,
      'supabase/tests/database/widget-notify-durable-outbox.sql',
    ));

    expect(sql).toContain('SELECT status_code, response_headers.semantic_receipt');
    expect(sql).toContain("IF v_semantic_receipt = 'widget-focus-v1:' || item.owner_id::text");
    expect(sql).toContain("|| ':' || v_focus_lifecycle THEN");
    expect(sql).toContain("WHERE semantic_event_id = v_semantic_receipt AND source_table = 'focus_sessions'");
    expect(sql).toContain("WHEN v_receipt = 'accepted-fanout' THEN 'delivered'");
    expect(sql).not.toMatch(/INSERT\s+INTO\s+public\.widget_notify_events/i);

    expect(databaseTest).toContain('canonical-semantic-focus-start');
    expect(databaseTest).toContain('Accepted canonical receipt did not settle the losing transport');
    expect(databaseTest).toContain('Failed canonical receipt was incorrectly treated as delivered');
    expect(databaseTest).toContain('Canonical quota receipt did not preserve the losing transport backoff');
    expect(databaseTest).toContain('Unrelated canonical receipt was used to settle the transport');
    expect(databaseTest).toContain('Semantic duplicate settlement added an alias receipt row');
    expect(databaseTest).toContain('Missing linked response was incorrectly settled');
    expect(databaseTest).toContain('Malformed duplicate response was incorrectly settled');
    expect(databaseTest).toContain('Valid HTTP 200 without duplicate status was incorrectly settled');
    expect(databaseTest).toContain('Non-200 duplicate response was incorrectly settled');
    expect(databaseTest).toContain('HTTP 409 duplicate response was incorrectly settled');
  });
});
