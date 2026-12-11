import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const migrationPath =
  'supabase/migrations/20260716001800_soft_delete_cleanup_batched.sql';
const initPath = 'scripts/init-supabase.sql';

function read(relativePath: string): string {
  const absolutePath = path.join(process.cwd(), relativePath);
  expect(fs.existsSync(absolutePath), `${relativePath} should exist`).toBe(true);
  return fs.existsSync(absolutePath) ? fs.readFileSync(absolutePath, 'utf8') : '';
}

function normalize(sql: string): string {
  return sql.replace(/--[^\r\n]*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function functionDefinition(sql: string, signature: string): string {
  const normalized = normalize(sql);
  const start = normalized.lastIndexOf(signature);
  expect(start, `${signature} should exist`).toBeGreaterThanOrEqual(0);
  if (start < 0) return '';
  const end = normalized.indexOf('$$;', start);
  expect(end, `${signature} should terminate`).toBeGreaterThan(start);
  return end > start ? normalized.slice(start, end + 3) : '';
}

function expectTombstoneBeforeDelete(section: string, tombstoneTable: string, sourceTable: string): void {
  const tombstoneIndex = section.indexOf(`insert into public.${tombstoneTable}`);
  const deleteIndex = section.indexOf(`delete from public.${sourceTable}`);
  expect(tombstoneIndex).toBeGreaterThanOrEqual(0);
  expect(deleteIndex).toBeGreaterThan(tombstoneIndex);
  expect(section).toContain('on conflict');
  expect(section).toContain('do update set');
}

function expectAttachmentAwareSoftDeleteCleanup(taskCleanup: string): void {
  expect(taskCleanup).toContain("security definer set search_path = ''");
  expect(taskCleanup).toContain('v_batch_size constant integer := 5000;');
  expect(taskCleanup).toContain(
    'from public.tasks as tasks join public.projects as projects on projects.id = tasks.project_id',
  );
  const candidateLimit = taskCleanup.indexOf('limit v_batch_size');
  const candidateSql = taskCleanup.slice(0, candidateLimit);
  expect(candidateSql).toContain("where tasks.deleted_at is not null and tasks.deleted_at < now() - interval '30 days'");
  expect(candidateSql).toContain('order by tasks.deleted_at asc, tasks.id asc');
  expect(candidateLimit).toBeGreaterThan(0);
  expect(taskCleanup).toContain('for update of tasks skip locked');
  if (taskCleanup.includes('public.attachment_object_restore_holds')) {
    const tryLock = taskCleanup.indexOf('pg_try_advisory_xact_lock(');
    const rowLock = taskCleanup.indexOf('for update of tasks skip locked');
    const attachmentMutation = taskCleanup.indexOf('set attachments = null');
    expect(candidateSql).toContain('and not exists ( select 1 from public.attachment_object_restore_holds');
    expect(tryLock).toBeGreaterThan(candidateLimit);
    expect(rowLock).toBeGreaterThan(tryLock);
    expect(taskCleanup.slice(rowLock, attachmentMutation)).toContain('if v_has_hold then continue;');
  } else {
    expect(taskCleanup).toContain('limit v_batch_size for update of tasks skip locked');
  }
  expect(taskCleanup).toContain('public.attachment_object_paths(');
  expect(taskCleanup).toContain('pg_advisory_xact_lock(');
  expect(taskCleanup).toContain("'nanoflow:attachment:attachments:' || attachment_path");
  expect(taskCleanup).toContain('set attachments = null');
  expect(taskCleanup).toContain('insert into public.attachment_cleanup_jobs');
  expect(taskCleanup).toContain('v_attachment_job_count := v_attachment_job_count + cardinality(attachment_paths)');
  expectTombstoneBeforeDelete(taskCleanup, 'task_tombstones', 'tasks');
  expectTombstoneBeforeDelete(taskCleanup, 'connection_tombstones', 'connections');
  expect(taskCleanup.indexOf('set attachments = null')).toBeLessThan(
    taskCleanup.indexOf('insert into public.attachment_cleanup_jobs'),
  );
  expect(taskCleanup.indexOf('insert into public.attachment_cleanup_jobs')).toBeLessThan(
    taskCleanup.indexOf('insert into public.task_tombstones'),
  );
  expect(taskCleanup.indexOf('delete from public.connections')).toBeLessThan(
    taskCleanup.indexOf('delete from public.tasks'),
  );
  expect(taskCleanup).toContain('bounded_retire_attachment_jobs_then_delete');
}

function expectBoundedSoftDeleteCleanup(sql: string): void {
  const normalized = normalize(sql);
  const taskCleanup = functionDefinition(
    sql,
    'create or replace function public.cleanup_old_deleted_tasks()',
  );
  const connectionCleanup = functionDefinition(
    sql,
    'create or replace function public.cleanup_old_deleted_connections()',
  );

  if (taskCleanup.includes('public.attachment_object_paths')) {
    expectAttachmentAwareSoftDeleteCleanup(taskCleanup);
  } else {
    expect(taskCleanup).toContain("security definer set search_path = ''");
    expect(taskCleanup).toContain('v_batch_size constant integer := 5000;');
    expect(taskCleanup).toContain(
      "from public.tasks as tasks where tasks.deleted_at is not null and tasks.deleted_at < now() - interval '30 days' order by tasks.deleted_at asc, tasks.id asc limit v_batch_size for update of tasks skip locked",
    );
    expect(taskCleanup).toContain(
      'select candidates.task_id, candidates.project_id, now(), null from expired_tasks as candidates',
    );
    expect(taskCleanup).toContain(
      'join task_tombstone_rows as tombstones on tombstones.project_id = connections.project_id where connections.source_id = tombstones.task_id or connections.target_id = tombstones.task_id',
    );
    expectTombstoneBeforeDelete(taskCleanup, 'task_tombstones', 'tasks');
    expectTombstoneBeforeDelete(taskCleanup, 'connection_tombstones', 'connections');
    expect(taskCleanup.indexOf('delete from public.connections')).toBeLessThan(
      taskCleanup.indexOf('delete from public.tasks'),
    );
  }

  expect(connectionCleanup).toContain("security definer set search_path = ''");
  expect(connectionCleanup).toContain('v_batch_size constant integer := 5000;');
  expect(connectionCleanup).toContain(
    "from public.connections as connections where connections.deleted_at is not null and connections.deleted_at < now() - interval '30 days'",
  );
  expect(connectionCleanup).toContain(
    'order by connections.deleted_at asc, connections.id asc limit v_batch_size for update of connections skip locked',
  );
  expectTombstoneBeforeDelete(connectionCleanup, 'connection_tombstones', 'connections');

  expect(normalized).toContain(
    'revoke all on function public.cleanup_old_deleted_tasks() from public, anon, authenticated, service_role;',
  );
  expect(normalized).toContain(
    'grant execute on function public.cleanup_old_deleted_tasks() to service_role;',
  );
  expect(normalized).toContain(
    'revoke all on function public.cleanup_old_deleted_connections() from public, anon, authenticated, service_role;',
  );
  expect(normalized).toContain(
    'grant execute on function public.cleanup_old_deleted_connections() to service_role;',
  );
}

describe('soft-delete physical cleanup batching', () => {
  it('ships bounded tombstone-first task and connection cleanup functions', () => {
    expectBoundedSoftDeleteCleanup(read(migrationPath));
  });
  it.each([initPath, 'supabase/migrations/20261211160000_task_structure_lifecycle_claims.sql'])(
    'rechecks connection retention after acquiring the project lock in %s',
    (file) => {
      const sql = read(file);
      const cleanup = functionDefinition(sql, 'create or replace function public.cleanup_old_deleted_connections()');
      expect(cleanup).toContain('locked_connections as materialized ( select connection_id, project_id from expired_connections where nanoflow_internal.try_task_structure_project_shared_lock(project_id) ), eligible_connections as materialized ( select connection_id, project_id from locked_connections where not nanoflow_internal.has_connection_retention_claim(project_id, connection_id) )');
      const normalized = normalize(sql);
      expect(normalized).toContain('returns boolean language plpgsql volatile security invoker set search_path = pg_catalog as $claim$');
      expect(normalized).toContain('revoke all on function nanoflow_internal.has_connection_retention_claim(uuid, uuid) from public, anon, authenticated, service_role;');
    },
  );

  it('keeps fresh-init aligned with the stable retention indexes', () => {
    const sql = read(initPath);
    expectBoundedSoftDeleteCleanup(sql);

    const taskCleanup = functionDefinition(sql, 'create or replace function public.cleanup_old_deleted_tasks()');
    const admission = 'not public.task_structure_has_retention_claim(tasks.project_id, tasks.id)';
    expect(taskCleanup.indexOf(admission)).toBeGreaterThan(0);
    expect(taskCleanup.indexOf(admission)).toBeLessThan(taskCleanup.indexOf('limit v_batch_size'));
    expect(taskCleanup).toContain('if not found or public.task_structure_has_retention_claim(task_record.project_id, task_record.task_id) then continue;');

    const connectionCleanup = functionDefinition(sql, 'create or replace function public.cleanup_old_deleted_connections()');
    const filter = "and not exists ( select 1 from public.task_structure_lifecycle_claims c where c.entity_type = 'connection' and c.entity_id = connections.id and c.project_id = connections.project_id )";
    expect(connectionCleanup.indexOf(filter)).toBeGreaterThan(0);
    expect(connectionCleanup.indexOf(filter)).toBeLessThan(connectionCleanup.indexOf('limit v_batch_size'));

    const normalized = normalize(sql);
    expect(normalized).toContain(
      'create index if not exists idx_tasks_deleted_cleanup on public.tasks (deleted_at) where deleted_at is not null;',
    );
    expect(normalized).toContain(
      'create index if not exists idx_connections_deleted_at_cleanup on public.connections (deleted_at) where deleted_at is not null;',
    );
  });
});
