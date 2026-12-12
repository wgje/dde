import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { normalizeSql } from './helpers/sql-normalize';

interface AliasedMigration {
  sourcePath: string;
  sourceVersion: string;
  sourceName: string;
  sourceSha256: string;
  targetPath: string;
  targetVersion: string;
  targetName: string;
  targetBytes: number;
  targetMd5: string;
  normalizedSqlSha256: string;
}

interface AliasEntry {
  sourcePath: string;
  sourceVersion: string;
  sourceName: string;
  sourceSha256: string;
  appliedAliases: Array<{ version: string; name: string }>;
  sourceApplied: boolean;
}

const aliases: AliasedMigration[] = [
  {
    sourcePath: 'supabase/migrations/20260511024000_prevent_project_blackbox_resurrection.sql',
    sourceVersion: '20260511024000',
    sourceName: 'prevent_project_blackbox_resurrection',
    sourceSha256: '923874DA259628167B99C5BC3323B895DBC68BF83C0231F7FAE2556310B4E3C4',
    targetPath: 'supabase/migrations/20260512035436_prevent_project_blackbox_resurrection.sql',
    targetVersion: '20260512035436',
    targetName: 'prevent_project_blackbox_resurrection',
    targetBytes: 1074,
    targetMd5: '60c93d92e1e8d76785ec9a6c9c71c38f',
    normalizedSqlSha256: '29c5339d9450cc527575b0caf1d59b75b9ca38c35ed60e6b0612ca6d2dc1983e',
  },
  {
    sourcePath: 'supabase/migrations/20260511030000_fix_sync_rpc_non_task_apply_typos.sql',
    sourceVersion: '20260511030000',
    sourceName: 'fix_sync_rpc_non_task_apply_typos',
    sourceSha256: '6A2DFBE613B625AC583291C4989C512B19BFC4FFD4296D557B4C23F50AF58614',
    targetPath: 'supabase/migrations/20260512035416_fix_sync_rpc_non_task_apply_typos.sql',
    targetVersion: '20260512035416',
    targetName: 'fix_sync_rpc_non_task_apply_typos',
    targetBytes: 13843,
    targetMd5: '461db4e51c19a1ddc4c3112bafd9e7c6',
    normalizedSqlSha256: '5cdae991e431f28339c0100f81e6cb1674c0242e87008257189419fac915b790',
  },
  {
    sourcePath: 'supabase/migrations/20260531063500_sync_upsert_task_missing_timestamp_guard.sql',
    sourceVersion: '20260531063500',
    sourceName: 'sync_upsert_task_missing_timestamp_guard',
    sourceSha256: '6DBF446FB95D51EF3DEA7DB9E22B0608649618C5987DA23AFB30754BAF519B8B',
    targetPath: 'supabase/migrations/20260531064621_sync_upsert_task_missing_timestamp_guard.sql',
    targetVersion: '20260531064621',
    targetName: 'sync_upsert_task_missing_timestamp_guard',
    targetBytes: 6019,
    targetMd5: '5baad245c87946d0daa4fcda95898908',
    normalizedSqlSha256: 'ce5eb659a2e4a03552156abf971b0fc3bf7af3f1031153a6086ce61e5e3eb8fa',
  },
  {
    sourcePath: 'supabase/migrations/20260531070000_task_change_audit_forensics.sql',
    sourceVersion: '20260531070000',
    sourceName: 'task_change_audit_forensics',
    sourceSha256: 'AAE890E7403AA99DFB68179FB3648E28E5CFA34923A62EEE5ABCAE0263744044',
    targetPath: 'supabase/migrations/20260531065823_task_change_audit_forensics.sql',
    targetVersion: '20260531065823',
    targetName: 'task_change_audit_forensics',
    targetBytes: 2966,
    targetMd5: 'f8ebcc08014e9aa2b7e70a025390fd2a',
    normalizedSqlSha256: '9a7e994bf2dbe1f378c26ca8505b830c8d6345b68f4f4d0e063830ab46e61382',
  },
];

const negativeControls: Array<[string, string]> = [
  [
    'supabase/migrations/20260511021000_sync_rpc_server_timestamps_for_non_task_entities.sql',
    'supabase/migrations/20260512035145_sync_rpc_server_timestamps_for_non_task_entities.sql',
  ],
  [
    'supabase/migrations/20260512050000_batch_upsert_tasks_stale_write_protection.sql',
    'supabase/migrations/20260518153447_batch_upsert_tasks_stale_write_protection.sql',
  ],
  [
    'supabase/migrations/20260515100000_sync_rpc_stale_write_protection.sql',
    'supabase/migrations/20260518153620_sync_rpc_stale_write_protection.sql',
  ],
];

const manifest = JSON.parse(readFileSync('scripts/migration-version-alias-manifest.json', 'utf8')) as {
  expectedProjectRef: string;
  aliases: AliasEntry[];
};
const ledger = JSON.parse(readFileSync('scripts/migration-ledger-snapshot.json', 'utf8')) as {
  projectRef: string;
  rows: Array<{ version: string; name: string }>;
};

const sha256Hex = (value: string | Buffer): string =>
  createHash('sha256').update(value).digest('hex');
const md5Hex = (value: Buffer): string => createHash('md5').update(value).digest('hex');

describe('four historical migration alias identities', () => {
  it('keeps the alias manifest bound to the same ledger project', () => {
    expect(manifest.expectedProjectRef).toBe(ledger.projectRef);
  });

  it.each(aliases)('binds $sourceVersion to $targetVersion with exact bytes and normalized SQL', alias => {
    const sourceBytes = readFileSync(alias.sourcePath);
    expect(sha256Hex(sourceBytes)).toBe(alias.sourceSha256.toLowerCase());

    const targetBytes = readFileSync(alias.targetPath);
    expect(targetBytes.length).toBe(alias.targetBytes);
    expect(md5Hex(targetBytes)).toBe(alias.targetMd5);

    expect(ledger.rows).toContainEqual({ version: alias.targetVersion, name: alias.targetName });
    expect(ledger.rows.some(row => row.version === alias.sourceVersion)).toBe(false);

    const entries = manifest.aliases.filter(entry => entry.sourceVersion === alias.sourceVersion);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      sourcePath: alias.sourcePath,
      sourceVersion: alias.sourceVersion,
      sourceName: alias.sourceName,
      sourceSha256: alias.sourceSha256,
      appliedAliases: [{ version: alias.targetVersion, name: alias.targetName }],
      sourceApplied: false,
    });

    const applied = manifest.aliases.flatMap(entry =>
      entry.appliedAliases.map(target => ({
        ...target,
        sourceVersion: entry.sourceVersion,
      })),
    );
    expect(applied.filter(target => target.version === alias.targetVersion)).toEqual([
      { version: alias.targetVersion, name: alias.targetName, sourceVersion: alias.sourceVersion },
    ]);
    expect(applied.filter(target => target.name === alias.targetName)).toHaveLength(1);

    const normalizedSource = normalizeSql(sourceBytes.toString('utf8'));
    const normalizedTarget = normalizeSql(targetBytes.toString('utf8'));
    expect(normalizedSource).toBe(normalizedTarget);
    expect(sha256Hex(normalizedSource)).toBe(alias.normalizedSqlSha256);
  });

  it('does not treat same-name later revisions as aliases (negative control)', () => {
    for (const [sourcePath, targetPath] of negativeControls) {
      const normalizedSource = normalizeSql(readFileSync(sourcePath, 'utf8'));
      const normalizedTarget = normalizeSql(readFileSync(targetPath, 'utf8'));
      expect(normalizedSource).not.toBe(normalizedTarget);
    }
  });
});
