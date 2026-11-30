import fs from 'node:fs';

export const blackboxOwnerFenceMarker = '\n\n-- FINAL CONVERGENCE: 20261129120000 blackbox owner conflict fence\n';
export const initBlackboxPreimageMd5 = 'fea9a5136a4324a9eeaa3ed0d86b8627';
const blackboxStaleNoopMarker = '\n\n-- FINAL CONVERGENCE: 20261129150000 Black Box stale upsert no-op\n';
const projectStaleNoopMarker = '\n\n-- FINAL CONVERGENCE: 20261129160000 Project stale upsert no-op\n';

export function approvedInitBlackboxOwnerFence(): string {
  return blackboxOwnerFenceMarker
    + fs.readFileSync('supabase/migrations/20261129120000_sync_upsert_blackbox_entry_owner_conflict_fence.sql', 'utf8')
      .replace("to_regprocedure('public.sync_upsert_blackbox_entry(jsonb)')",
        "to_regprocedure('public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb)')")
      .replaceAll('fad6d03279d5cee3943f28527c16e192', initBlackboxPreimageMd5);
}

function approvedInitDoAppend(marker: string, relativePath: string): string {
  const migration = fs.readFileSync(relativePath, 'utf8').replace(/\r\n/g, '\n');
  const sourceMarker = marker.trimStart();
  if (migration.startsWith(sourceMarker)) {
    return marker + migration.slice(migration.indexOf('\n') + 1).trimEnd();
  }
  const start = migration.indexOf('DO $migration$');
  const end = migration.indexOf('$migration$;', start);
  if (start < 0 || end < 0 || migration.indexOf('$migration$;', end + 1) >= 0) {
    throw new Error(`Expected one reviewed DO migration in ${relativePath}`);
  }
  return marker + migration.slice(start, end + '$migration$;'.length);
}

function stripExactAppend(input: Buffer, markerText: string, approved: string, label: string): Buffer {
  const marker = Buffer.from(markerText);
  const start = input.indexOf(marker);
  if (start < 0) return input;
  if (input.indexOf(marker, start + 1) >= 0
    || !input.subarray(start).equals(Buffer.from(approved))) {
    throw new Error(`Fresh-init ${label} differs from its reviewed migration`);
  }
  return input.subarray(0, start);
}

/** Exclude only exact reviewed convergence suffixes in reverse append order. */
export function stripApprovedInitBlackboxOwnerFence(input: Buffer): Buffer {
  let result = stripExactAppend(input, projectStaleNoopMarker,
    approvedInitDoAppend(projectStaleNoopMarker,
      'supabase/migrations/20261129160000_sync_upsert_project_stale_noop.sql'), 'Project stale no-op');
  result = stripExactAppend(result, blackboxStaleNoopMarker,
    approvedInitDoAppend(blackboxStaleNoopMarker,
      'supabase/migrations/20261129150000_sync_upsert_blackbox_stale_noop.sql'), 'Black Box stale no-op');
  const marker = Buffer.from(blackboxOwnerFenceMarker);
  const start = result.indexOf(marker);
  if (start < 0) return result;
  if (result.indexOf(marker, start + 1) >= 0
    || !result.subarray(start).equals(Buffer.from(approvedInitBlackboxOwnerFence()))) {
    throw new Error('Fresh-init blackbox owner fence differs from the approved migration');
  }
  return result.subarray(0, start);
}
