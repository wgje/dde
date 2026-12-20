import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const ARCHIVE_DIR = 'supabase/migrations/archive/20261213-retired-index-provenance';
const RECEIPT_PATH = 'docs/audits/2026-12-13-retired-index-archive-readback.json';
const SUCCESSOR_PATH =
  'supabase/migrations/20261124030832_legacy_index_redundancy_retirement_apply.sql';
const SUCCESSOR_LEDGER_SHA256 =
  '9759081af013d19d57b8b307ed0d7927109a5c482db3cd241b32686883e86e6c';
const FORBIDDEN_TOP_LEVEL =
  /^\s*(?:grant|revoke|insert|update|delete|create|alter|truncate|comment\s+on)\b/im;

interface ArchivedFile {
  name: string;
  targetIndex: string;
  sha256: string;
}

interface Receipt {
  files: ArchivedFile[];
  currentCatalogReadback: { rowCount: number; indexNames: string[] };
  productionProof: boolean;
  releaseGate: string;
}

const receipt = JSON.parse(
  readFileSync(path.join(process.cwd(), RECEIPT_PATH), 'utf8'),
) as Receipt;

describe('retired index archive', () => {
  it('keeps eight archived sources byte-identical and absent from the active root', () => {
    expect(receipt.files).toHaveLength(8);
    for (const file of receipt.files) {
      const archived = path.join(process.cwd(), ARCHIVE_DIR, file.name);
      const active = path.join(process.cwd(), 'supabase/migrations', file.name);
      expect(existsSync(archived), `${file.name} must be archived`).toBe(true);
      expect(existsSync(active), `${file.name} must not remain active`).toBe(false);
      expect(sha256(readFileSync(archived))).toBe(file.sha256);
    }
  });

  it('retires only its exact index without ACL or data mutation', () => {
    for (const file of receipt.files) {
      const sql = readFileSync(path.join(process.cwd(), ARCHIVE_DIR, file.name), 'utf8');
      const drops = [...sql.matchAll(/DROP\s+INDEX\s+IF\s+EXISTS\s+public\.([a-z0-9_]+)/gi)]
        .map(match => match[1]);
      expect(drops).toEqual([file.targetIndex]);
      expect(sql).not.toMatch(FORBIDDEN_TOP_LEVEL);
    }
  });

  it('proves fresh-init net drop and the exact applied successor', () => {
    const init = readFileSync(path.join(process.cwd(), 'scripts/init-supabase.sql'), 'utf8');
    for (const file of receipt.files) {
      const create = lastMatchIndex(init, `create\\s+index[^;]*\\b${file.targetIndex}\\b`);
      const drop = lastMatchIndex(init, `drop\\s+index[^;]*\\b${file.targetIndex}\\b`);
      expect(create, `${file.targetIndex} must be created in init`).toBeGreaterThanOrEqual(0);
      expect(drop, `${file.targetIndex} must be dropped after creation`).toBeGreaterThan(create);
    }
    const successor = readFileSync(path.join(process.cwd(), SUCCESSOR_PATH), 'utf8');
    expect(sha256(readFileSync(path.join(process.cwd(), SUCCESSOR_PATH)))).toBe(
      SUCCESSOR_LEDGER_SHA256,
    );
    for (const file of receipt.files) {
      expect(successor).toContain(`DROP INDEX IF EXISTS public.${file.targetIndex};`);
    }
  });

  it('keeps the zero-row catalog readback explicit and scoped', () => {
    expect(receipt.currentCatalogReadback.rowCount).toBe(0);
    expect(receipt.currentCatalogReadback.indexNames).toEqual(
      receipt.files.map(file => file.targetIndex),
    );
    expect(receipt.productionProof).toBe(false);
    expect(receipt.releaseGate).toBe('PRODUCTION_GATE_HOLD');
  });
});

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function lastMatchIndex(sql: string, source: string): number {
  const matches = [...sql.matchAll(new RegExp(source, 'gi'))];
  return matches.length === 0 ? -1 : (matches[matches.length - 1].index ?? -1);
}
