package app.nanoflow.host

import android.content.Context
import android.content.SharedPreferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * Offline synthetic state for the PR #133 share acceptance.
 *
 * It writes one synthetic binding plus one `needs-review` event into this app's private
 * storage only. It never calls the network, never touches a real account and never writes
 * server-side business rows. Use it only from a debug build with an isolated applicationId.
 *
 * The fixture writes the same secure-preference keys and binding-mirror keys the production
 * store reads; it intentionally does not add a seeding API to NanoflowWidgetStore (the store
 * has an approved size cap and this code must not ship in release).
 */
internal object NanoflowWidgetSyntheticFixture {
  const val OWNER_DEVICE_ID = "synthetic-owner-pr133"
  const val BINDING_GENERATION = 2
  const val OPERATION_ID = "synthetic-operation-pr133"
  const val WIDGET_TOKEN = "synthetic-widget-token-not-a-secret"
  const val APP_WIDGET_ID = 9_999
  private const val SECURE_PREFS_FILE = "nanoflow_widget_secure"
  private val mirrorPhaseKey = internalBindingMirrorPhaseKey
  private val mirrorGenerationKey = internalBindingMirrorGenerationKey
  private val mirrorEpochKey = longPreferencesKey("binding.mirror.epoch")
  private val mirrorDeviceIdKey = stringPreferencesKey("binding.mirror.deviceId")
  private val bootstrapCommitKey = stringPreferencesKey("binding.mirror.bootstrapCommit")
  private val bootstrapHostKey = intPreferencesKey("binding.mirror.bootstrapHost")
  private val bootstrapInstanceKey = stringPreferencesKey("binding.mirror.bootstrapInstance")
  private val bootstrapNonceKey = stringPreferencesKey("binding.mirror.bootstrapNonce")

  suspend fun seed(context: Context, secureOverride: SharedPreferences? = null): Boolean {
    val appContext = context.applicationContext
    val secure = secureOverride ?: encryptedSecurePreferences(appContext)
    val committed = secure.edit()
      .putString("binding.installationId", "synthetic-installation-pr133")
      .putString("binding.deviceId", OWNER_DEVICE_ID)
      .putString("binding.widgetToken", WIDGET_TOKEN)
      .putInt("binding.bindingGeneration", BINDING_GENERATION)
      .putString("binding.expiresAt", "2099-01-01T00:00:00Z")
      .remove("binding.supabaseUrl")
      .remove("binding.pendingPushToken")
      .remove("binding.registeredPushToken")
      .commit()
    if (!committed) return false
    appContext.widgetDataStore.edit { prefs ->
      prefs.remove(bootstrapCommitKey)
      prefs.remove(bootstrapHostKey)
      prefs.remove(bootstrapInstanceKey)
      prefs.remove(bootstrapNonceKey)
      prefs[mirrorPhaseKey] = NanoflowWidgetBindingMirrorPhase.ACTIVE.name
      prefs[mirrorEpochKey] = (prefs[mirrorEpochKey] ?: 0L) + 1L
      prefs[mirrorDeviceIdKey] = OWNER_DEVICE_ID
      prefs[mirrorGenerationKey] = BINDING_GENERATION
    }
    NanoflowWidgetReplayStore(appContext).persist(
      NanoflowWidgetReplayEvent(
        eventId = "synthetic-event-pr133",
        operationId = OPERATION_ID,
        kind = "focus-action",
        appWidgetId = APP_WIDGET_ID,
        focusAction = NanoflowWidgetActionFactory.FOCUS_ACTION_COMPLETE,
        taskId = "synthetic-task-pr133",
        ownerDeviceId = OWNER_DEVICE_ID,
        bindingGeneration = BINDING_GENERATION,
        status = "needs-review",
        createdAtMs = 1_700_000_000_000,
        updatedAtMs = 1_700_000_060_000,
        lastError = "synthetic fixture for offline share acceptance",
      ),
    )
    return true
  }

  /** Clears the synthetic binding; the isolated package is uninstalled after acceptance. */
  suspend fun clear(context: Context, secureOverride: SharedPreferences? = null) {
    val appContext = context.applicationContext
    val secure = secureOverride ?: encryptedSecurePreferences(appContext)
    secure.edit()
      .remove("binding.installationId")
      .remove("binding.deviceId")
      .remove("binding.widgetToken")
      .remove("binding.bindingGeneration")
      .remove("binding.expiresAt")
      .remove("binding.supabaseUrl")
      .remove("binding.pendingPushToken")
      .remove("binding.registeredPushToken")
      .commit()
    appContext.widgetDataStore.edit { prefs ->
      prefs[mirrorPhaseKey] = NanoflowWidgetBindingMirrorPhase.EMPTY.name
      prefs[mirrorEpochKey] = (prefs[mirrorEpochKey] ?: 0L) + 1L
      prefs.remove(mirrorDeviceIdKey)
      prefs.remove(mirrorGenerationKey)
    }
  }

  private fun encryptedSecurePreferences(context: Context): SharedPreferences {
    val masterKey = MasterKey.Builder(context)
      .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
      .build()
    return EncryptedSharedPreferences.create(
      context,
      SECURE_PREFS_FILE,
      masterKey,
      EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
      EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )
  }
}