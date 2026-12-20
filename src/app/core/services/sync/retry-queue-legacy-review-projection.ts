import type {
  LegacyRetryReviewEntry,
  LegacyRetryReviewItem,
} from './retry-queue.types';

export type LegacyRetryReviewStorageRead =
  | { ok: true; raw: string | null }
  | { ok: false; error: string };

export type LegacyRetryReviewArchiveRead =
  | { ok: true; digests: ReadonlySet<string> }
  | { ok: false; error: string };

export interface LegacyRetryReviewProjection {
  status: 'ready' | 'degraded' | 'malformed' | 'unavailable';
  entries: LegacyRetryReviewEntry[];
  /** null means the active count is unknown; callers must not present it as clean zero. */
  count: number | null;
  /** Number of raw envelopes when the storage payload could be parsed. */
  recordCount: number | null;
  errors: string[];
}

export function createEmptyLegacyRetryReviewProjection(): LegacyRetryReviewProjection {
  return { status: 'ready', entries: [], count: 0, recordCount: 0, errors: [] };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function malformedProjection(
  errors: string[],
  recordCount: number | null,
): LegacyRetryReviewProjection {
  return { status: 'malformed', entries: [], count: null, recordCount, errors };
}

type ParsedRecords =
  | { ok: true; records: LegacyRetryReviewItem[] }
  | { ok: false; projection: LegacyRetryReviewProjection };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function collectProjectionRecordErrors(records: unknown[], ownerUserId: string): string[] {
  const errors: string[] = [];
  records.forEach((candidate, index) => {
    const prefix = `legacyRetryReview[${index}]`;
    if (!isRecord(candidate)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    if (candidate['ownerUserId'] !== undefined
      && (!nonEmptyString(candidate['ownerUserId']) || candidate['ownerUserId'] !== ownerUserId)) {
      errors.push(`${prefix}.ownerUserId must match the owner bucket`);
    }
    for (const field of ['reason', 'quarantinedAt'] as const) {
      if (candidate[field] !== undefined && !nonEmptyString(candidate[field])) {
        errors.push(`${prefix}.${field} must be a non-empty string`);
      }
    }
    const item = candidate['item'];
    if (!isRecord(item) || !nonEmptyString(item['id'])) {
      errors.push(`${prefix}.item is required with a non-empty id`);
      return;
    }
    if (item['operationId'] !== undefined && !nonEmptyString(item['operationId'])) {
      errors.push(`${prefix}.item.operationId must be a non-empty string when present`);
    }
    const retained = candidate['retainedVersions'];
    if (retained === undefined) return;
    if (!Array.isArray(retained)) {
      errors.push(`${prefix}.retainedVersions must be an array`);
      return;
    }
    retained.forEach((version, versionIndex) => {
      const versionItem = isRecord(version) ? version['item'] : null;
      if (!isRecord(versionItem) || versionItem['id'] !== item['id']) {
        errors.push(`${prefix}.retainedVersions[${versionIndex}].item must preserve the envelope id`);
      }
    });
  });
  return errors;
}

function parseLegacyRetryReviewRecords(
  raw: string,
  ownerUserId: string,
): ParsedRecords {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      projection: malformedProjection(
        [`legacy retry review storage is not JSON: ${formatError(error)}`],
        null,
      ),
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      projection: malformedProjection(['legacy retry review storage must be an array'], null),
    };
  }
  const validationErrors = collectProjectionRecordErrors(parsed, ownerUserId);
  return validationErrors.length > 0
    ? { ok: false, projection: malformedProjection(validationErrors, parsed.length) }
    : { ok: true, records: parsed as LegacyRetryReviewItem[] };
}

function projectLegacyRetryReviewEntries(
  records: LegacyRetryReviewItem[],
  archiveRead: LegacyRetryReviewArchiveRead,
  computeEvidenceDigest: (record: LegacyRetryReviewItem) => string,
): { entries: LegacyRetryReviewEntry[]; errors: string[] } {
  const errors = archiveRead.ok ? [] : [archiveRead.error];
  const archived = archiveRead.ok ? archiveRead.digests : null;
  const entries: LegacyRetryReviewEntry[] = [];
  for (const record of records) {
    let evidenceDigest = '';
    try {
      evidenceDigest = computeEvidenceDigest(record);
    } catch (error) {
      errors.push(`legacy retry review digest failed: ${formatError(error)}`);
    }
    if (archived && evidenceDigest && archived.has(evidenceDigest)) continue;
    entries.push({ ...record, evidenceDigest });
  }
  return { entries, errors };
}

/**
 * Single count/list projection for legacy retry review storage.
 *
 * Malformed bytes and unreadable storage fail closed with count=null. If only
 * the non-destructive archive overlay is unreadable, every structurally valid
 * record stays active (degraded) so no evidence is hidden by a failed filter.
 */
export function projectLegacyRetryReview(
  input: {
    ownerUserId: string;
    recordsRead: LegacyRetryReviewStorageRead;
    archiveRead: LegacyRetryReviewArchiveRead;
    computeEvidenceDigest: (record: LegacyRetryReviewItem) => string;
  },
): LegacyRetryReviewProjection {
  if (!input.recordsRead.ok) {
    return {
      status: 'unavailable',
      entries: [],
      count: null,
      recordCount: null,
      errors: [input.recordsRead.error],
    };
  }
  if (input.recordsRead.raw === null) {
    return input.archiveRead.ok
      ? createEmptyLegacyRetryReviewProjection()
      : { status: 'degraded', entries: [], count: 0, recordCount: 0, errors: [input.archiveRead.error] };
  }
  const parsed = parseLegacyRetryReviewRecords(input.recordsRead.raw, input.ownerUserId);
  if (!parsed.ok) return parsed.projection;
  const { entries, errors } = projectLegacyRetryReviewEntries(
    parsed.records,
    input.archiveRead,
    input.computeEvidenceDigest,
  );
  return {
    status: errors.length > 0 ? 'degraded' : 'ready',
    entries,
    count: entries.length,
    recordCount: parsed.records.length,
    errors,
  };
}
