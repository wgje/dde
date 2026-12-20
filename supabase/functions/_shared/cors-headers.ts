/**
 * CORS headers emitted by the pinned Supabase JavaScript SDK, plus NanoFlow's
 * globally attached connection-identity header.
 *
 * Keep the canonical list aligned with `@supabase/supabase-js/cors` at the
 * repository-pinned version. Do not infer additional headers from future SDK
 * upgrades without a matching runtime contract test.
 */
export const SUPABASE_CANONICAL_CORS_ALLOW_HEADERS = Object.freeze([
  'authorization',
  'x-client-info',
  'apikey',
  'content-type',
  'x-retry-count',
] as const);

export const NANOFLOW_CORS_ALLOW_HEADERS = Object.freeze([
  ...SUPABASE_CANONICAL_CORS_ALLOW_HEADERS,
  'x-nanoflow-connection-identity',
] as const);

/**
 * Builds a deterministic, de-duplicated Access-Control-Allow-Headers value.
 * Extra headers are opt-in per endpoint; this helper never widens origins,
 * methods, or credentials.
 */
export function buildSupabaseCorsAllowHeaders(
  extraHeaders: readonly string[] = [],
): string {
  const seen = new Set<string>();
  for (const header of [...NANOFLOW_CORS_ALLOW_HEADERS, ...extraHeaders]) {
    const normalized = header.trim().toLowerCase();
    if (normalized) seen.add(normalized);
  }
  return [...seen].join(', ');
}
