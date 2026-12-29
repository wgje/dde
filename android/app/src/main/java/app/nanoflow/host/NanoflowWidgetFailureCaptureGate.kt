package app.nanoflow.host

import android.content.SharedPreferences

/** Persistently suppresses duplicate remote captures for one unchanged failure signature. */
internal class NanoflowWidgetFailureCaptureGate(
  private val preferences: SharedPreferences,
  private val nowMs: () -> Long = System::currentTimeMillis,
  private val cooldownMs: Long = DEFAULT_CAPTURE_COOLDOWN_MS,
) {
  fun tryAcquire(signature: String): Boolean {
    if (signature.isBlank()) return false
    val key = storageKey(signature)
    val now = nowMs()
    val lastCapturedAtMs = preferences.getLong(key, 0L)
    if (lastCapturedAtMs > 0L && now >= lastCapturedAtMs && now - lastCapturedAtMs < cooldownMs) {
      return false
    }
    preferences.edit().putLong(key, now).apply()
    return true
  }

  fun reset(prefix: String) {
    val storagePrefix = storageKey(prefix)
    val editor = preferences.edit()
    preferences.all.keys
      .filter { it.startsWith(storagePrefix) }
      .forEach(editor::remove)
    editor.apply()
  }

  private fun storageKey(signature: String): String = "$KEY_PREFIX$signature"

  private companion object {
    const val KEY_PREFIX = "widget.failure.capture."
    const val DEFAULT_CAPTURE_COOLDOWN_MS = 6 * 60 * 60 * 1000L
  }
}
