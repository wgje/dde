package app.nanoflow.host

import android.appwidget.AppWidgetManager
import android.content.Context
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.work.Data
import java.util.UUID
import kotlinx.coroutines.flow.first

/** Durable proof that a committed bootstrap binding still needs its first authoritative targeted refresh. */
internal data class NanoflowWidgetPendingBootstrapRefresh(
  val appWidgetId: Int,
  val bindingGeneration: Int,
  val requestedAtMs: Long,
)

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
  ) {
    appContext.widgetDataStore.edit { prefs ->
      val activeGeneration = prefs[internalBindingMirrorGenerationKey]
      val activePhase = prefs[internalBindingMirrorPhaseKey]
      if (activeGeneration != bindingGeneration || activePhase != NanoflowWidgetBindingMirrorPhase.ACTIVE.name) {
        return@edit
      }
      prefs[targetSettlementKey(appWidgetId)] =
        "$bindingGeneration:$targetedWorkId:${System.currentTimeMillis()}:${quality.name}"
    }
  }

  suspend fun isSettled(appWidgetId: Int, targetedWorkId: UUID): Boolean =
    read(appWidgetId)?.targetedWorkId == targetedWorkId

  suspend fun isAuthoritativeSettled(appWidgetId: Int, targetedWorkId: UUID): Boolean =
    read(appWidgetId)?.let {
      it.targetedWorkId == targetedWorkId && it.quality == NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE
    } == true

  suspend fun isAuthoritativeSettled(appWidgetId: Int, bindingGeneration: Int, targetedWorkId: UUID): Boolean =
    read(appWidgetId)?.let {
      it.bindingGeneration == bindingGeneration && it.targetedWorkId == targetedWorkId &&
        it.quality == NanoflowWidgetTargetSettlementQuality.AUTHORITATIVE
    } == true

  suspend fun read(appWidgetId: Int): NanoflowWidgetTargetSettlement? =
    decode(appWidgetId, appContext.widgetDataStore.data.first()[targetSettlementKey(appWidgetId)])

  private fun decode(appWidgetId: Int, raw: String?): NanoflowWidgetTargetSettlement? {
    val fields = raw?.split(':', limit = 4) ?: return null
    if (fields.size < 3) return null
    val generation = fields[0].toIntOrNull()?.takeIf { it > 0 } ?: return null
    val workId = runCatching { UUID.fromString(fields[1]) }.getOrNull() ?: return null
    val settledAtMs = fields[2].toLongOrNull()?.takeIf { it > 0 } ?: return null
    val quality = fields.getOrNull(3)
      ?.let { value -> runCatching { NanoflowWidgetTargetSettlementQuality.valueOf(value) }.getOrNull() }
      ?: NanoflowWidgetTargetSettlementQuality.DEGRADED
    return NanoflowWidgetTargetSettlement(appWidgetId, generation, workId, settledAtMs, quality)
  }
}

internal fun writePendingBootstrapRefresh(prefs: MutablePreferences, id: Int, generation: Int) {
  prefs[pendingBootstrapRefreshKey(id)] = "$generation:${System.currentTimeMillis()}"
}

internal fun clearPendingBootstrapRefreshMarkers(prefs: MutablePreferences) {
  prefs.asMap().keys
    .filter { it.name.startsWith(PENDING_BOOTSTRAP_REFRESH_PREFIX) }
    .forEach { prefs.remove(it) }
}

/** Reads and clears only non-secret refresh markers; binding ownership is checked by the caller. */
internal class NanoflowWidgetPendingBootstrapRefreshStore(private val context: Context) {
  private val appContext = context.applicationContext

  suspend fun readAll(): List<NanoflowWidgetPendingBootstrapRefresh> {
    val snapshot = appContext.widgetDataStore.data.first()
    val activeGeneration = snapshot[internalBindingMirrorGenerationKey]
      ?.takeIf { snapshot[internalBindingMirrorPhaseKey] == NanoflowWidgetBindingMirrorPhase.ACTIVE.name }
    return snapshot.asMap().keys
      .filter { it.name.startsWith(PENDING_BOOTSTRAP_REFRESH_PREFIX) }
      .mapNotNull { key ->
        val id = key.name.removePrefix(PENDING_BOOTSTRAP_REFRESH_PREFIX).toIntOrNull()
        id?.let { decode(it, snapshot[pendingBootstrapRefreshKey(it)]) }
      }
      .filter { marker -> activeGeneration == marker.bindingGeneration }
  }

  suspend fun clear(appWidgetId: Int, bindingGeneration: Int) {
    appContext.widgetDataStore.edit { prefs ->
      val key = pendingBootstrapRefreshKey(appWidgetId)
      if (decode(appWidgetId, prefs[key])?.bindingGeneration == bindingGeneration) {
        prefs.remove(key)
      }
    }
  }

  private fun decode(appWidgetId: Int, raw: String?): NanoflowWidgetPendingBootstrapRefresh? {
    val fields = raw?.split(':', limit = 2) ?: return null
    if (fields.size != 2) return null
    val generation = fields[0].toIntOrNull()?.takeIf { it > 0 } ?: return null
    val requestedAtMs = fields[1].toLongOrNull()?.takeIf { it > 0 } ?: return null
    return NanoflowWidgetPendingBootstrapRefresh(appWidgetId, generation, requestedAtMs)
  }
}

/** Clears a marker only after the exact targeted work has durable render-settlement evidence. */
internal suspend fun clearCompletedPendingBootstrapRefresh(context: Context, inputData: Data) {
  val generation = inputData.getInt(NanoflowWidgetTargetedRefresh.PENDING_REFRESH_GENERATION_KEY, 0)
  if (generation <= 0) return
  val appWidgetId = inputData.getInt(
    NanoflowWidgetTargetedRefresh.TARGET_APP_WIDGET_ID_KEY,
    AppWidgetManager.INVALID_APPWIDGET_ID,
  )
  if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) return
  val targetedWorkId = inputData.getString(NanoflowWidgetTargetedRefresh.TARGET_WORK_ID_KEY)
    ?.let { runCatching { UUID.fromString(it) }.getOrNull() }
    ?: return
  val settled = try {
    NanoflowWidgetTargetSettlementStore(context).isAuthoritativeSettled(appWidgetId, generation, targetedWorkId)
  } catch (error: Throwable) {
    false
  }
  if (!settled) return
  runCatching {
    NanoflowWidgetPendingBootstrapRefreshStore(context).clear(appWidgetId, generation)
  }.onFailure { error ->
    NanoflowWidgetTelemetry.warn(
      "widget_bootstrap_pending_clear_failed",
      mapOf("appWidgetId" to appWidgetId, "bindingGeneration" to generation),
      error,
    )
  }
}
