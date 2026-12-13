package app.nanoflow.host

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import kotlinx.serialization.json.Json

/**
 * Encrypted per-operation credential vault. The uninstall intent stays in the non-secret
 * DataStore outbox; the widget token and device secret live only here.
 */
internal class NanoflowWidgetUninstallVault(
  context: Context,
  private val preferencesOverride: SharedPreferences? = null,
) {
  private val json = Json { ignoreUnknownKeys = false }
  private val preferences: SharedPreferences by lazy {
    preferencesOverride ?: EncryptedSharedPreferences.create(
      context.applicationContext,
      SECURE_PREFERENCES_NAME,
      MasterKey.Builder(context.applicationContext).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
      EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
      EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )
  }

  fun put(operationId: String, credential: NanoflowWidgetUninstallCredential) {
    check(preferences.edit().putString(key(operationId), encode(credential)).commit()) {
      "Widget uninstall credential commit failed"
    }
  }

  fun read(operationId: String): NanoflowWidgetUninstallCredential? {
    val raw = preferences.getString(key(operationId), null) ?: return null
    return runCatching {
      json.decodeFromString(NanoflowWidgetUninstallCredential.serializer(), raw)
    }.getOrNull()
  }

  /** Installation id from the same secure store the widget binding uses. */
  fun readInstallationId(): String? =
    preferences.getString("binding.installationId", null)?.trim()?.takeIf(String::isNotEmpty)

  fun clear(operationId: String) {
    check(preferences.edit().remove(key(operationId)).commit()) {
      "Widget uninstall credential clear failed"
    }
  }

  fun prune(keep: Set<String>) {
    val stale = preferences.all.keys.filter { it.startsWith(PREFIX) && it.removePrefix(PREFIX) !in keep }
    if (stale.isEmpty()) return
    val editor = preferences.edit()
    stale.forEach(editor::remove)
    check(editor.commit()) { "Widget uninstall credential prune failed" }
  }

  private fun encode(credential: NanoflowWidgetUninstallCredential): String =
    json.encodeToString(NanoflowWidgetUninstallCredential.serializer(), credential)

  private fun key(operationId: String) = PREFIX + operationId

  internal companion object {
    /** Same encrypted file the widget store uses, so binding identity and vault agree. */
    private const val SECURE_PREFERENCES_NAME = "nanoflow_widget_secure"
    private const val PREFIX = "uninstall.credential."

    internal var factoryForTest: ((Context) -> NanoflowWidgetUninstallVault)? = null

    fun forContext(context: Context): NanoflowWidgetUninstallVault =
      factoryForTest?.invoke(context.applicationContext)
        ?: NanoflowWidgetUninstallVault(context.applicationContext)
  }
}
