import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = 'supabase/migrations';
const GENERATION = '20261128185509_attachment_storage_generation_paths_20261129.sql';
const REGEX_REPAIR = '20261128210231_attachment_purge_extension_regex_fix_20261129.sql';
const extensionPattern = (slashCount: number): string =>
  `SUBSTRING((attachment->>'name') FROM '${String.fromCharCode(92).repeat(slashCount)}.([^.]+)$')`;

describe('attachment object incarnation cleanup contract', () => {
  it('replays generation before the production regex repair and matches the recorded ledger versions', () => {
    const migrations = fs.readdirSync(MIGRATIONS).filter(name => /^\d{14}_.*\.sql$/.test(name)).sort();
    const generationIndex = migrations.indexOf(GENERATION);
    const repairIndex = migrations.indexOf(REGEX_REPAIR);
    expect(generationIndex).toBeGreaterThanOrEqual(0);
    expect(repairIndex).toBeGreaterThan(generationIndex);

    const generationSql = fs.readFileSync(`${MIGRATIONS}/${GENERATION}`, 'utf8');
    const repairSql = fs.readFileSync(`${MIGRATIONS}/${REGEX_REPAIR}`, 'utf8');
    expect(generationSql).toContain("object_id := attachment->>'id'");
    expect(generationSql).toContain(extensionPattern(2));
    expect(generationSql).toContain("object_id := object_id || '--' || (attachment->>'storageGeneration')");
    expect(generationSql).toContain("object_id || '.' || file_ext");
    expect(generationSql).toContain("object_id || '_thumb.webp'");
    expect(repairSql).toContain("md5(v_definition) <> '16a7613700b09414a54a2d2683f3bec0'");
    expect(repairSql).toContain(extensionPattern(1));
    expect(repairSql).not.toMatch(/GRANT\s+EXECUTE/i);

    const initSql = fs.readFileSync('scripts/init-supabase.sql', 'utf8');
    expect(initSql).toContain(extensionPattern(1));
  });

  it('cloud cleanup and rescan resolve persisted generations instead of attachment ids alone', () => {
    for (const file of ['cleanup-attachments', 'virus-scan']) {
      const source = fs.readFileSync(`supabase/functions/${file}/index.ts`, 'utf8');
      expect(source).toContain('${attachment.id}--${attachment.storageGeneration}');
    }
  });
});