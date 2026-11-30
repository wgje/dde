import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface VersionIdentity { version: string; name: string }
interface AliasEntry {
  sourcePath: string;
  sourceVersion: string;
  sourceName: string;
  sourceSha256: string;
  appliedAliases: VersionIdentity[];
  sourceApplied: boolean;
}
const manifest = JSON.parse(readFileSync('scripts/migration-version-alias-manifest.json', 'utf8')) as {
  expectedProjectRef: string;
  aliases: AliasEntry[];
};
const ledger = JSON.parse(readFileSync('scripts/migration-ledger-snapshot.json', 'utf8')) as {
  projectRef: string;
  rows: VersionIdentity[];
};
const repairs: AliasEntry[] = [
  {
    sourcePath: 'supabase/migrations/20261128090000_atomic_focus_routine_owner_upsert.sql',
    sourceVersion: '20261128090000',
    sourceName: 'atomic_focus_routine_owner_upsert',
    sourceSha256: 'CCCBD1BF1CCAE22ADCA064299F1845A7CDE497D3620127C216E261632D61555D',
    appliedAliases: [{ version: '20261128153245', name: 'atomic_focus_routine_owner_upsert_20261128090000' }],
    sourceApplied: false,
  },
  {
    sourcePath: 'supabase/migrations/20261128100000_offline_command_receipt_identity.sql',
    sourceVersion: '20261128100000',
    sourceName: 'offline_command_receipt_identity',
    sourceSha256: '56D6DFF4C1F837091FD5210CB058DFECBD58AD194FD1A5435BB280844D020EE6',
    appliedAliases: [{ version: '20261128154611', name: 'offline_command_receipt_identity_20261128100000' }],
    sourceApplied: false,
  },
  {
    sourcePath: 'supabase/migrations/20261128170000_sync_upsert_connection_stale_fail_closed.sql',
    sourceVersion: '20261128170000',
    sourceName: 'sync_upsert_connection_stale_fail_closed',
    sourceSha256: 'DCEF54929D67F445BFC5C4F420E0C74404955113EA824539654D4A8994D03BC1',
    appliedAliases: [{ version: '20261128155847', name: 'sync_upsert_connection_stale_fail_closed_20261128170000' }],
    sourceApplied: false,
  },
];

describe('production repair migration version aliases', () => {
  it.each(repairs)('binds $sourceVersion to its immutable source and exact applied ledger row', repair => {
    expect(manifest.expectedProjectRef).toBe(ledger.projectRef);
    expect(manifest.aliases.filter(entry => entry.sourceVersion === repair.sourceVersion)).toEqual([repair]);
    const sourceSha256 = createHash('sha256').update(readFileSync(repair.sourcePath)).digest('hex').toUpperCase();
    expect(sourceSha256).toBe(repair.sourceSha256);
    expect(ledger.rows).toEqual(expect.arrayContaining(repair.appliedAliases));
    expect(ledger.rows.some(row => row.version === repair.sourceVersion)).toBe(false);
  });
});
