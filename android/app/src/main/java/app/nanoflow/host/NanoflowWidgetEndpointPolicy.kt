package app.nanoflow.host

import java.net.URI

/**
 * Credential-bearing widget requests (widget token / device secret) may only target the hosted
 * Supabase project pinned at build time. Malformed, foreign, plaintext, ambiguous or unpinned
 * endpoints fail closed instead of silently falling back to another origin.
 */
internal object NanoflowWidgetEndpointPolicy {
  private const val HOSTED_SUPABASE_SUFFIX = ".supabase.co"
  private const val PLACEHOLDER_PROJECT_REF = "your-project"
  private val projectRefPattern = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")

  /**
   * Returns the canonical `https://<project-ref>.supabase.co` origin, or null when [raw] is not
   * an unambiguous hosted Supabase endpoint. User info, paths, query, fragment, explicit ports
   * and the `your-project` placeholder are all rejected.
   */
  fun normalizeHostedOrigin(raw: String?): String? {
    val value = raw?.trim()?.trimEnd('/') ?: return null
    if (value.isEmpty()) return null
    val uri = runCatching { URI(value) }.getOrNull() ?: return null
    val scheme = uri.scheme ?: return null
    if (!scheme.equals("https", ignoreCase = true)) return null
    if (uri.userInfo != null || uri.query != null || uri.fragment != null) return null
    if (uri.port != -1) return null
    val path = uri.path.orEmpty()
    if (path.isNotEmpty() && path != "/") return null
    val host = uri.host?.lowercase()?.takeIf { it.isNotBlank() } ?: return null
    if (!host.endsWith(HOSTED_SUPABASE_SUFFIX)) return null
    val projectRef = host.removeSuffix(HOSTED_SUPABASE_SUFFIX)
    if (projectRef == PLACEHOLDER_PROJECT_REF) return null
    if (!projectRefPattern.matches(projectRef)) return null
    return "https://$host"
  }

  /**
   * A stored or archived credential origin must already be present and exactly equal the valid
   * build-time pin. Absence is not a fallback; callers must fail closed.
   */
  fun resolvePinnedOrigin(storedOrigin: String?, pinnedOrigin: String?): String? {
    val pinned = normalizeHostedOrigin(pinnedOrigin) ?: return null
    val origin = normalizeHostedOrigin(storedOrigin) ?: return null
    return origin.takeIf { it == pinned }
  }

  /**
   * Validates a bootstrap callback endpoint before any secure state is written. Returns the
   * canonical origin, or null when the callback or the build-time pin must be rejected.
   */
  fun validateBootstrapOrigin(raw: String?, pinnedOrigin: String?): String? =
    resolvePinnedOrigin(raw, pinnedOrigin)

  /** Request-time resolution bound to the build-time pin; throws instead of falling back. */
  fun requireRequestOrigin(runtimeOrigin: String?): String =
    requireNotNull(resolvePinnedOrigin(runtimeOrigin, BuildConfig.NANOFLOW_SUPABASE_URL)) {
      "Widget Supabase endpoint rejected"
    }

  /**
   * Bootstrap-time validation bound to the build-time pin. The pin must be valid before any
   * secure write; an absent callback endpoint records the validated pin so a later pin change
   * cannot redirect an existing token.
   */
  fun validatedBootstrapOriginOrNull(raw: String?): String? {
    val pinned = normalizeHostedOrigin(BuildConfig.NANOFLOW_SUPABASE_URL)
      ?: throw IllegalArgumentException("Widget Supabase endpoint pin rejected")
    val value = raw?.trim()?.takeIf { it.isNotBlank() } ?: return pinned
    return validateBootstrapOrigin(value, pinned)
      ?: throw IllegalArgumentException("Bootstrap Supabase endpoint rejected")
  }
}