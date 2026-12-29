package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.Context
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.work.Data
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first

/** Durable proof that a committed bootstrap binding still needs its first authoritative targeted refresh. */
internal data class NanoflowWidgetPendingBootstrapRefresh(
  val appWidgetId: Int,
  val bindingGeneration: Int,
  val requestedAtMs: Long,
  val bindingEpoch: Long? = null,
  val rawMarker: String? = null,
)

internal val internalBindingMirrorEpochKey = longPreferencesKey("binding.mirror.epoch")

internal const val PENDING_BOOTSTRAP_REFRESH_PREFIX = "binding.refreshPending."
internal fun pendingBootstrapRefreshKey(id: Int) = stringPreferencesKey("$PENDING_BOOTSTRAP_REFRESH_PREFIX$id")

internal const val TARGET_SETTLEMENT_PREFIX = "binding.refreshSettled."
internal fun targetSettlementKey(id: Int) = stringPreferencesKey("$TARGET_SETTLEMENT_PREFIX$id")

internal data class NanoflowWidgetTargetSettlement(
  val appWidgetId: Int,
  val bindingGeneration: Int,
  val targetedWorkId: UUID,
  val settledAtMs: Long,
  val quality: NanoflowWidgetTargetSettlementQuality,
  val bindingEpoch: Long,
  val rawMarker: String,
)

internal enum class NanoflowWidgetTargetSettlementQuality {
  AUTHORITATIVE,
  DEGRADED,
}

/** Durable proof that a targeted render actually applied, not merely that its WorkInfo finished. */
internal class NanoflowWidgetTargetSettlementStore(private val context: Context) {
  private val appContext = context.applicationContext

  suspend fun record(
    appWidgetId: Int,
    bindingGeneration: Int,
    targetedWorkId: UUID,
    quality: NanoflowWidgetTargetSettlementQuality,
    bindingEpoch: Long,
    expectedMarker: String,
  ) {
    appContext.widgetDataStore.edit { prefs ->
      if (prefs.activeBootstrapEpoch(bindingGeneration) != bindingEpoch ||
        prefs[pendingBootstrapRefreshKey(appWidgetId)] != expectedMarker
      ) return@edit
      prefs[targetSettlementKey(appWidgetId)] =
        "$bindingGeneration:$targetedWorkId:${System.currentTimeMillis()}:${quality.name}:$bindingEpoch:$expectedMarker"
    }
  }

  suspend fun isAuthoritativeSettled(appWidgetId: Int, targetedWorkId: UUID): Boolean =
    read(appWidgetId)?.let {
      it.targetedWorkId == targetedWorkId && it.quality == NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE
    } == true

  suspend fun authoritativeWorkFor(marker: NanoflowWidgetPendingBootstrapRefresh): UUID? =
    read(marker.appWidgetId)?.takeIf {
      it.bindingGeneration == marker.bindingGeneration && it.bindingEpoch == marker.bindingEpoch &&
        it.rawMarker == marker.rawMarker && it.quality == NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE
    }?.targetedWorkId

  /** Settle and clear in the same edit, leaving a reusable receipt for WorkManager retries. */
  suspend fun clearIfAuthoritative(appWidgetId: Int, bindingGeneration: Int, targetedWorkId: UUID): Boolean {
    var settled = false
    appContext.widgetDataStore.edit { prefs ->
      val receipt = readCurrent(prefs, appWidgetId) ?: return@edit
      if (receipt.bindingGeneration != bindingGeneration || receipt.targetedWorkId != targetedWorkId ||
        receipt.quality != NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE
      ) return@edit

      val key = pendingBootstrapRefreshKey(appWidgetId)
      if (prefs[key]?.let { it != receipt.rawMarker } == true) return@edit
      prefs.remove(key)
      settled = true
    }
    return settled
  }

  private suspend fun read(appWidgetId: Int): NanoflowWidgetTargetSettlement? =
    readCurrent(appContext.widgetDataStore.data.first(), appWidgetId)

  private fun readCurrent(prefs: Preferences, appWidgetId: Int): NanoflowWidgetTargetSettlement? {
    val fields = prefs[targetSettlementKey(appWidgetId)]?.split(':', limit = 6) ?: return null
    // Earlier receipts did not prove which pending marker the render observed.
    if (fields.size != 6) return null
    val generation = fields[0].toIntOrNull()?.takeIf { it > 0 } ?: return null
    val workId = runCatching { UUID.fromString(fields[1]) }.getOrNull() ?: return null
    val settledAtMs = fields[2].toLongOrNull()?.takeIf { it > 0 } ?: return null
    val quality = runCatching { NanoflowWidgetTargetSettlementQuality.valueOf(fields[3]) }.getOrNull() ?: return null
    val epoch = fields[4].toLongOrNull() ?: return null
    val rawMarker = fields[5]
    val marker = decodePendingMarker(appWidgetId, rawMarker, epoch) ?: return null
    if (prefs.activeBootstrapEpoch(generation) != epoch || marker.bindingGeneration != generation ||
      prefs[pendingBootstrapRefreshKey(appWidgetId)]?.let { it != rawMarker } == true
    ) return null
    return NanoflowWidgetTargetSettlement(appWidgetId, generation, workId, settledAtMs, quality, epoch, rawMarker)
  }
}

internal fun writePendingBootstrapRefresh(prefs: MutablePreferences, id: Int, generation: Int) {
  prefs.remove(targetSettlementKey(id))
  prefs[pendingBootstrapRefreshKey(id)] = "$generation:${System.currentTimeMillis()}:${UUID.randomUUID()}"
}

internal fun clearPendingBootstrapRefreshMarkers(prefs: MutablePreferences) {
  prefs.asMap().keys
    .filter { it.name.startsWith(PENDING_BOOTSTRAP_REFRESH_PREFIX) }
    .forEach { prefs.remove(it) }
}

/** Reads and clears only non-secret refresh markers; binding ownership is checked by the caller. */
internal class NanoflowWidgetPendingBootstrapRefreshStore(private val context: Context) {
  private val appContext = context.applicationContext

  suspend fun readCurrent(appWidgetId: Int, generation: Int? = null): NanoflowWidgetPendingBootstrapRefresh? {
    val snapshot = appContext.widgetDataStore.data.first()
    val currentGeneration = generation ?: snapshot[internalBindingMirrorGenerationKey] ?: return null
    val epoch = snapshot.activeBootstrapEpoch(currentGeneration) ?: return null
    return decodePendingMarker(appWidgetId, snapshot[pendingBootstrapRefreshKey(appWidgetId)], epoch)
      ?.takeIf { it.bindingGeneration == currentGeneration }
  }

  suspend fun readAll(): List<NanoflowWidgetPendingBootstrapRefresh> {
    val snapshot = appContext.widgetDataStore.data.first()
    val activeGeneration = snapshot[internalBindingMirrorGenerationKey]
      ?.takeIf { snapshot[internalBindingMirrorPhaseKey] == NanoflowWidgetBindingMirrorPhase.ACTIVE.name }
    return snapshot.asMap().keys
      .filter { it.name.startsWith(PENDING_BOOTSTRAP_REFRESH_PREFIX) }
      .mapNotNull { key ->
        val id = key.name.removePrefix(PENDING_BOOTSTRAP_REFRESH_PREFIX).toIntOrNull()
        id?.let { decodePendingMarker(it, snapshot[pendingBootstrapRefreshKey(it)], snapshot[internalBindingMirrorEpochKey] ?: 0L) }
      }
      .filter { marker -> activeGeneration == marker.bindingGeneration }
  }

  suspend fun clear(marker: NanoflowWidgetPendingBootstrapRefresh): Boolean {
    var cleared = false
    appContext.widgetDataStore.edit { prefs ->
      val key = pendingBootstrapRefreshKey(marker.appWidgetId)
      val epoch = prefs.activeBootstrapEpoch(marker.bindingGeneration) ?: return@edit
      val current = decodePendingMarker(marker.appWidgetId, prefs[key], epoch)
      if (current == marker) {
        prefs.remove(key)
        cleared = true
      }
    }
    return cleared
  }
}

private fun Preferences.activeBootstrapEpoch(generation: Int): Long? =
  (this[internalBindingMirrorEpochKey] ?: 0L).takeIf {
    this[internalBindingMirrorGenerationKey] == generation &&
      this[internalBindingMirrorPhaseKey] == NanoflowWidgetBindingMirrorPhase.ACTIVE.name
  }

private fun decodePendingMarker(appWidgetId: Int, raw: String?, epoch: Long?): NanoflowWidgetPendingBootstrapRefresh? {
  val fields = raw?.split(':', limit = 3) ?: return null
  if (fields.size !in 2..3) return null
  if (fields.size == 3 && runCatching { UUID.fromString(fields[2]) }.isFailure) return null
  val generation = fields[0].toIntOrNull()?.takeIf { it > 0 } ?: return null
  val requestedAtMs = fields[1].toLongOrNull()?.takeIf { it > 0 } ?: return null
  return NanoflowWidgetPendingBootstrapRefresh(appWidgetId, generation, requestedAtMs, epoch, raw)
}

/** Clears a marker only after the exact targeted work has durable render-settlement evidence. */
internal suspend fun clearCompletedPendingBootstrapRefresh(context: Context, inputData: Data): Boolean {
  val generation = inputData.getInt(NanoflowWidgetTargetedRefresh.PENDING_REFRESH_GENERATION_KEY, 0)
  if (generation <= 0) return false
  val appWidgetId = inputData.getInt(
    NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY,
    AppWidgetManager.INVALID_APPWIDGET_ID,
  )
  if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) return false
  val targetedWorkId = inputData.getString(NanoflowWidgetTargetedRefresh.TARGET_WORK_ID_KEY)
    ?.let { runCatching { UUID.fromString(it) }.getOrNull() }
    ?: return false
  return try {
    NanoflowWidgetTargetSettlementStore(context).clearIfAuthoritative(appWidgetId, generation, targetedWorkId)
  } catch (error: CancellationException) {
    throw error
  } catch (error: Exception) {
    NanoflowWidgetTelemetry.warn(
      "widget_bootstrap_pending_clear_failed",
      mapOf("appWidgetId" to appWidgetId, "bindingGeneration" to generation),
      error,
    )
    false
  }
}
