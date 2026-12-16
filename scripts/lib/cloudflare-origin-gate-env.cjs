'use strict';

const ORIGIN_GATE_MODES = Object.freeze(['off', 'redirect', 'read-only', 'export-only']);
const RESTRICTIVE_PREVIEW_MODES = new Set(['read-only', 'export-only']);
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

function normalizedInput(value) {
  if (value === undefined || value === null) return null;
  const normalized = String(value).trim();
  return normalized === '' ? null : normalized;
}

function normalizeOriginGateMode(value) {
  const normalized = String(value || '').trim();
  return ORIGIN_GATE_MODES.includes(normalized) ? normalized : 'off';
}

function parseBooleanEnv(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  return fallback;
}

function isPreviewDeploymentTarget(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'preview' || normalized.startsWith('preview-');
}

function parseRawBooleanEnv(value) {
  if (value === undefined || value === null || value === '') return false;
  return TRUE_VALUES.has(String(value).toLowerCase());
}

function createPreviewOriginGateError(code, message) {
  const error = new Error(message);
  error.name = 'CloudflarePreviewOriginGateError';
  error.code = code;
  return error;
}

function resolveCloudflareOriginGateEnv({
  deploymentTarget,
  originGateMode,
  readOnlyPreview,
  normalizeNonPreviewMode = true,
  nonPreviewReadOnlyParser = 'trimmed',
} = {}) {
  const rawOriginGateMode = originGateMode === undefined || originGateMode === null || originGateMode === ''
    ? null
    : originGateMode;
  const resolvedDeploymentTarget = normalizedInput(deploymentTarget) || 'local';
  const gateInput = normalizedInput(originGateMode);
  const readOnlyInput = normalizedInput(readOnlyPreview);

  if (!isPreviewDeploymentTarget(resolvedDeploymentTarget)) {
    if (nonPreviewReadOnlyParser !== 'trimmed' && nonPreviewReadOnlyParser !== 'raw') {
      throw new TypeError('nonPreviewReadOnlyParser must be "trimmed" or "raw".');
    }
    // Preserve each legacy entry point outside the preview security policy:
    // set-env trims and normalizes legacy values, while ensure-env-files preserves raw parsing.
    return {
      deploymentTarget: resolvedDeploymentTarget,
      originGateMode: normalizeNonPreviewMode
        ? normalizeOriginGateMode(rawOriginGateMode ?? 'off')
        : (rawOriginGateMode ?? 'off'),
      readOnlyPreview: nonPreviewReadOnlyParser === 'raw'
        ? parseRawBooleanEnv(readOnlyPreview)
        : parseBooleanEnv(readOnlyInput, false),
    };
  }

  let resolvedOriginGateMode = 'read-only';
  if (gateInput !== null) {
    if (!ORIGIN_GATE_MODES.includes(gateInput)) {
      throw createPreviewOriginGateError(
        'cloudflare-preview-origin-gate-mode-invalid',
        `NG_APP_ORIGIN_GATE_MODE for preview target "${resolvedDeploymentTarget}" must be one of ${ORIGIN_GATE_MODES.join(', ')}.`,
      );
    }
    resolvedOriginGateMode = gateInput;
  }

  let resolvedReadOnlyPreview = true;
  if (readOnlyInput !== null) {
    const normalizedReadOnly = readOnlyInput.toLowerCase();
    if (TRUE_VALUES.has(normalizedReadOnly)) {
      resolvedReadOnlyPreview = true;
    } else if (FALSE_VALUES.has(normalizedReadOnly)) {
      resolvedReadOnlyPreview = false;
    } else {
      throw createPreviewOriginGateError(
        'cloudflare-preview-origin-gate-bool-invalid',
        `NG_APP_READ_ONLY_PREVIEW for preview target "${resolvedDeploymentTarget}" must be a boolean value.`,
      );
    }
  }

  if (resolvedOriginGateMode === 'off'
    && !(readOnlyInput !== null && resolvedReadOnlyPreview === true)) {
    throw createPreviewOriginGateError(
      'cloudflare-preview-origin-gate-unsafe',
      `Preview target "${resolvedDeploymentTarget}" cannot use NG_APP_ORIGIN_GATE_MODE=off without explicitly setting NG_APP_READ_ONLY_PREVIEW=true.`,
    );
  }

  const effectivePreviewGuard = resolvedReadOnlyPreview === true
    || RESTRICTIVE_PREVIEW_MODES.has(resolvedOriginGateMode);
  if (!effectivePreviewGuard) {
    throw createPreviewOriginGateError(
      'cloudflare-preview-origin-gate-unsafe',
      `Preview target "${resolvedDeploymentTarget}" requires NG_APP_READ_ONLY_PREVIEW=true or NG_APP_ORIGIN_GATE_MODE=read-only/export-only.`,
    );
  }

  return {
    deploymentTarget: resolvedDeploymentTarget,
    originGateMode: resolvedOriginGateMode,
    readOnlyPreview: resolvedReadOnlyPreview,
  };
}

module.exports = {
  ORIGIN_GATE_MODES,
  isPreviewDeploymentTarget,
  normalizeOriginGateMode,
  parseBooleanEnv,
  resolveCloudflareOriginGateEnv,
};