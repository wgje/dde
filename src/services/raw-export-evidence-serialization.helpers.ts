import {
  RawEvidenceSerializationError,
  serializeRawEvidence,
  serializeRawValue,
  type RawEvidenceAnomaly,
  type RawEvidenceEncoding,
} from './data-safety-evidence-json';
import type { RawEvidencePackage } from './data-safety-export-evidence';

const PRIMARY_STORE_EVIDENCE_FIELD = 'primaryStoreEvidence';
const OMITTED_FIELD_ENCODING = 'raw-export-field-omitted';
const NON_FALLBACK_ERROR_KINDS = new Set([
  'empty-output',
  'invalid-max-depth',
  'invalid-package',
  'reserved-key',
]);

export interface RawExportEvidenceSerializationResult {
  readonly text: string;
  readonly partial: boolean;
  readonly omittedFieldPaths: string[];
}

type PrimarySerialization = { readonly kind: 'raw'; readonly value: unknown };

interface FieldEncodingResult {
  readonly value: unknown;
  readonly omitted: boolean;
}

/**
 * Raw primary evidence is already codec-encoded and bounded per row. The generic
 * serializer remains the companion evidence codec, but its global node budget
 * must not make an otherwise valid primary raw download impossible. On budget
 * or unsupported-value failure, serialize the primary JSON-safe graph directly
 * and isolate any unencodable companion field behind an explicit partial marker.
 */
export function serializeRawExportEvidencePackage(
  packageValue: RawEvidencePackage,
): RawExportEvidenceSerializationResult {
  try {
    const serialized = serializeRawEvidence(packageValue);
    return { text: serialized.text, partial: false, omittedFieldPaths: [] };
  } catch (error) {
    if (!isRecoverableSerializationError(error)) throw error;
    return serializeWithPrimarySplit(packageValue);
  }
}

function isRecoverableSerializationError(error: unknown): error is RawEvidenceSerializationError {
  return error instanceof RawEvidenceSerializationError
    && !NON_FALLBACK_ERROR_KINDS.has(error.kind);
}

function serializeWithPrimarySplit(
  packageValue: RawEvidencePackage,
): RawExportEvidenceSerializationResult {
  const primary = serializePrimaryEvidence(packageValue.localState.primaryStoreEvidence);
  const {
    [PRIMARY_STORE_EVIDENCE_FIELD]: _primaryStoreEvidence,
    ...localStateWithoutPrimary
  } = packageValue.localState;
  const packageWithoutPrimary = {
    ...packageValue,
    localState: localStateWithoutPrimary,
  } as RawEvidencePackage;

  try {
    const { value, encoding } = serializeRawValue(packageWithoutPrimary);
    return assembleRawExportText({
      value: value as Record<string, unknown>,
      encoding,
      primary,
      partialReasons: [],
      omittedFieldPaths: [],
    });
  } catch (error) {
    if (!isRecoverableSerializationError(error)) throw error;
    return serializeBySection(packageValue, primary);
  }
}

function serializePrimaryEvidence(value: unknown): PrimarySerialization | null {
  return value === undefined ? null : { kind: 'raw', value };
}

function serializeBySection(
  packageValue: RawEvidencePackage,
  primary: PrimarySerialization | null,
): RawExportEvidenceSerializationResult {
  const anomalies: RawEvidenceAnomaly[] = [];
  const omittedFieldPaths: string[] = [];
  const partialReasons = existingPartialReasons(packageValue.localState.partialEvidence);

  const encodeField = (path: string[], value: unknown): FieldEncodingResult => {
    try {
      const encoded = serializeRawValue(value);
      anomalies.push(...encoded.encoding.anomalies.map(anomaly => ({
        ...anomaly,
        path: [...path, ...anomaly.path],
      })));
      return { value: encoded.value, omitted: false };
    } catch (error) {
      if (!isRecoverableSerializationError(error)) throw error;
      const fieldPath = path.join('.');
      const reasonCode = `${OMITTED_FIELD_ENCODING}:${fieldPath}:${error.kind}`;
      omittedFieldPaths.push(fieldPath);
      partialReasons.push(reasonCode);
      return {
        value: omittedFieldMarker(fieldPath, error.kind),
        omitted: true,
      };
    }
  };

  const raw = encodeField(['raw'], packageValue.raw).value;
  const localState: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(packageValue.localState)) {
    if (key === PRIMARY_STORE_EVIDENCE_FIELD || key === 'partialEvidence') continue;
    localState[key] = encodeField(['localState', key], value).value;
  }
  if (partialReasons.length > 0) {
    localState.partialEvidence = { reasonCodes: [...new Set(partialReasons)] };
  }

  const { encoding: encodingTemplate } = serializeRawValue({});
  const encoding: RawEvidenceEncoding = {
    ...encodingTemplate,
    anomalyCount: anomalies.length,
    anomalies,
  };
  return assembleRawExportText({
    value: {
      schemaVersion: packageValue.schemaVersion,
      exportKind: packageValue.exportKind,
      restorable: packageValue.restorable,
      ownerUserId: packageValue.ownerUserId,
      exportedAt: packageValue.exportedAt,
      reason: packageValue.reason,
      raw,
      localState,
    },
    encoding,
    primary,
    partialReasons,
    omittedFieldPaths,
  });
}

function assembleRawExportText(input: {
  value: Record<string, unknown>;
  encoding: RawEvidenceEncoding;
  primary: PrimarySerialization | null;
  partialReasons: string[];
  omittedFieldPaths: string[];
}): RawExportEvidenceSerializationResult {
  const localState = isRecord(input.value.localState)
    ? { ...input.value.localState }
    : {};
  const partialReasons = [...input.partialReasons];
  const omittedFieldPaths = [...input.omittedFieldPaths];
  if (input.primary !== null) {
    localState[PRIMARY_STORE_EVIDENCE_FIELD] = input.primary.value;
  }
  if (partialReasons.length > 0) {
    localState.partialEvidence = {
      reasonCodes: [...new Set([
        ...existingPartialReasons(localState.partialEvidence),
        ...partialReasons,
      ])],
    };
  }

  let text: string;
  try {
    text = JSON.stringify({ ...input.value, localState, encoding: input.encoding }, null, 2);
  } catch {
    if (input.primary === null) throw new Error('Raw export evidence could not be serialized');
    const fieldPath = `localState.${PRIMARY_STORE_EVIDENCE_FIELD}`;
    const reasonCode = `${OMITTED_FIELD_ENCODING}:${fieldPath}:json-stringify-failed`;
    localState[PRIMARY_STORE_EVIDENCE_FIELD] = omittedFieldMarker(
      fieldPath,
      'json-stringify-failed',
    );
    localState.partialEvidence = {
      reasonCodes: [...new Set([
        ...existingPartialReasons(localState.partialEvidence),
        reasonCode,
      ])],
    };
    partialReasons.push(reasonCode);
    omittedFieldPaths.push(fieldPath);
    text = JSON.stringify({ ...input.value, localState, encoding: input.encoding }, null, 2);
  }
  return {
    text,
    partial: omittedFieldPaths.length > 0 || partialReasons.length > 0,
    omittedFieldPaths: [...new Set(omittedFieldPaths)],
  };
}

function omittedFieldMarker(fieldPath: string, reason: string): Record<string, unknown> {
  return {
    encoding: OMITTED_FIELD_ENCODING,
    encodingVersion: 1,
    field: fieldPath,
    reason,
  };
}

function existingPartialReasons(partialEvidence: unknown): string[] {
  if (!isRecord(partialEvidence) || !Array.isArray(partialEvidence['reasonCodes'])) return [];
  return partialEvidence['reasonCodes'].filter(
    (reason): reason is string => typeof reason === 'string',
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
