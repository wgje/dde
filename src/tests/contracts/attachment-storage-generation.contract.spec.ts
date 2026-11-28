import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('attachment object incarnation cleanup contract', () => {
  it('purge receipts retain legacy compatibility and exact immutable generation', () => {
    const sql = fs.readFileSync('supabase/migrations/20261129110000_attachment_storage_generation_paths.sql', 'utf8');
    expect(sql).toContain("object_id := attachment->>'id'");
    expect(sql).toContain(String.raw`SUBSTRING((attachment->>'name') FROM '\.([^.]+)$')`);
    expect(sql).not.toContain(String.raw`SUBSTRING((attachment->>'name') FROM '\\\\.([^.]+)$')`);
    expect(sql).toContain("object_id := object_id || '--' || (attachment->>'storageGeneration')");
    expect(sql).toContain("object_id || '.' || file_ext");
    expect(sql).toContain("object_id || '_thumb.webp'");
    expect(sql).not.toMatch(/GRANT\s+EXECUTE/i);
  });
  it('cloud cleanup and rescan resolve persisted generations instead of attachment ids alone', () => {
    for (const file of ['cleanup-attachments', 'virus-scan']) {
      const source = fs.readFileSync(`supabase/functions/${file}/index.ts`, 'utf8');
      expect(source).toContain('${attachment.id}--${attachment.storageGeneration}');
    }
  });
});
