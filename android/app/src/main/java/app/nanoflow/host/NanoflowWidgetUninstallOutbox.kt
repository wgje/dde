package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import java.util.UUID
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/** Operational retry queue bound; terminal evidence is stored and bounded separately. */
internal const val MAX_WIDGET_UNINSTALL_INTENTS = 64
internal const val MAX_WIDGET_UNINSTALL_ATTEMPTS = 64
internal const val MAX_WIDGET_UNINSTALL_TERMINAL_EVIDENCE = 32
internal const val WIDGET_UNINSTALL_PROCESSING_LEASE_MS = 5 * 60_000L
internal val WIDGET_UNINSTALL_OPEN_STATUSES = setOf("pending", "failed", "processing")
private const val TERMINAL_STATUS = "needs-review"
private val widgetUninstallOutboxKey = stringPreferencesKey("uninstall.outbox.v1")
private val widgetUninstallTerminalKey = stringPreferencesKey("uninstall.terminal.v1")

@Serializable
internal data class NanoflowWidgetUninstallIntent(
  val operationId: String,
  val appWidgetId: Int,
  val instanceId: String,
  val activationId: String? = null,
  val hostInstanceId: String,
  val sizeBucket: String,
  val deviceId: String,
  val installationId: String,
  val bindingGeneration: Int,
  val apiOrigin: String,
  val createdAtMs: Long,
  val status: String = "pending",
  val attemptCount: Int = 0,
  val processingRuntimeId: String? = null,
  val lastError: String? = null,
  val updatedAtMs: Long = createdAtMs,
)

/** Inspectable, non-retryable settlement outcome. Never counts toward the capture queue bound. */
@Serializable
internal data class NanoflowWidgetUninstallTerminalEvidence(
  val operationId: String,
  val appWidgetId: Int,
  val instanceId: String,
  val activationId: String? = null,
  val hostInstanceId: String,
  val deviceId: String,
  val installationId: String,
  val bindingGeneration: Int,
  val apiOrigin: String,
  val code: String,
  val statusCode: Int? = null,
  val attemptCount: Int,
  val decidedAtMs: Long,
)

internal sealed interface NanoflowWidgetUninstallClaim {
  data class Claimed(val intent: NanoflowWidgetUninstallIntent) : NanoflowWidgetUninstallClaim
  data object Busy : NanoflowWidgetUninstallClaim
  data object Exhausted : NanoflowWidgetUninstallClaim
}

internal object NanoflowWidgetUninstallRuntime {
  val id: String = UUID.randomUUID().toString()
}

/** Durable, non-secret metadata for one widget-instance remote uninstall. */
internal class NanoflowWidgetUninstallOutbox(private val context: Context) {
  private val mutex = Mutex()
  private val json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
  }

  /** Operational intents only; legacy needs-review rows stay stored but never retried. */
  suspend fun read(): List<NanoflowWidgetUninstallIntent> = mutex.withLock {
    readIntents(context.widgetDataStore.data.first()[widgetUninstallOutboxKey])
      .filter { it.status in WIDGET_UNINSTALL_OPEN_STATUSES }
  }

  suspend fun readTerminalEvidence(): List<NanoflowWidgetUninstallTerminalEvidence> = mutex.withLock {
    val snapshot = context.widgetDataStore.data.first()
    val legacy = readIntents(snapshot[widgetUninstallOutboxKey])
      .filter { it.status == TERMINAL_STATUS }
      .map { it.toTerminalEvidence(it.lastError ?: "legacy-needs-review", statusCode = null) }
    (readTerminal(snapshot[widgetUninstallTerminalKey]) + legacy).distinctBy { it.operationId }
  }

  /** @return true only when this call committed a newly captured intent. */
  suspend fun put(intent: NanoflowWidgetUninstallIntent): Boolean = mutex.withLock {
    var inserted = false
    context.widgetDataStore.edit { prefs ->
      val current = readIntents(prefs[widgetUninstallOutboxKey])
      if (current.any { it.operationId == intent.operationId }) return@edit
      if (current.any { sameOpenIncarnation(it, intent) }) return@edit
      if (current.count { it.status in WIDGET_UNINSTALL_OPEN_STATUSES } >= MAX_WIDGET_UNINSTALL_INTENTS) {
        throw IllegalStateException("Widget uninstall outbox is full")
      }
      writeIntents(prefs, current + intent)
      inserted = true
    }
    inserted
  }

  /** Claims one intent; a stale claim from a dead process is recoverable. */
  suspend fun claim(operationId: String): NanoflowWidgetUninstallClaim = mutex.withLock {
    var result: NanoflowWidgetUninstallClaim = NanoflowWidgetUninstallClaim.Busy
    var evicted = 0
    context.widgetDataStore.edit { prefs ->
      val current = readIntents(prefs[widgetUninstallOutboxKey])
      val index = current.indexOfFirst { it.operationId == operationId }
      if (index < 0) return@edit
      val existing = current[index]
      if (existing.status !in WIDGET_UNINSTALL_OPEN_STATUSES) return@edit
      if (existing.status == "processing" &&
        existing.processingRuntimeId == NanoflowWidgetUninstallRuntime.id &&
        System.currentTimeMillis() - existing.updatedAtMs < WIDGET_UNINSTALL_PROCESSING_LEASE_MS
      ) {
        return@edit
      }
      if (existing.attemptCount >= MAX_WIDGET_UNINSTALL_ATTEMPTS) {
        evicted = appendTerminal(
          prefs,
          existing.toTerminalEvidence(
            code = "RETRY_EXHAUSTED:${existing.lastError ?: "unknown"}",
            statusCode = null,
          ),
        )
        writeIntents(prefs, current.filterIndexed { position, _ -> position != index })
        result = NanoflowWidgetUninstallClaim.Exhausted
        return@edit
      }
      val next = existing.copy(
        status = "processing",
        attemptCount = existing.attemptCount + 1,
        processingRuntimeId = NanoflowWidgetUninstallRuntime.id,
        updatedAtMs = System.currentTimeMillis(),
      )
      writeIntents(prefs, current.mapIndexed { position, value -> if (position == index) next else value })
      result = NanoflowWidgetUninstallClaim.Claimed(next)
    }
    reportEvictions(evicted, "attempt-budget")
    result
  }

  suspend fun markFailed(operationId: String, reason: String) = update(operationId) { existing ->
    existing.copy(
      status = "failed",
      processingRuntimeId = null,
      lastError = reason,
      updatedAtMs = System.currentTimeMillis(),
    )
  }

  /** Releases an admission/preflight attempt that never reached the remote transport. */
  suspend fun releaseAttempt(operationId: String, reason: String) = update(operationId) { existing ->
    existing.copy(
      status = "failed",
      attemptCount = (existing.attemptCount - 1).coerceAtLeast(0),
      processingRuntimeId = null,
      lastError = reason,
      updatedAtMs = System.currentTimeMillis(),
    )
  }

  /**
   * Moves a processed intent to bounded terminal evidence. Terminal rows are never retried and
   * never count toward the capture bound, so they cannot block future deletions.
   */
  suspend fun markTerminal(operationId: String, code: String, statusCode: Int? = null) = mutex.withLock {
    var evicted = 0
    context.widgetDataStore.edit { prefs ->
      val current = readIntents(prefs[widgetUninstallOutboxKey])
      val index = current.indexOfFirst { it.operationId == operationId }
      if (index < 0) return@edit
      val existing = current[index]
      if (existing.status != "processing" || existing.processingRuntimeId != NanoflowWidgetUninstallRuntime.id) {
        return@edit
      }
      evicted = appendTerminal(prefs, existing.toTerminalEvidence(code, statusCode))
      writeIntents(prefs, current.filterIndexed { position, _ -> position != index })
    }
    reportEvictions(evicted, "capacity")
  }

  suspend fun remove(operationId: String): Boolean = mutex.withLock {
    var removed = false
    context.widgetDataStore.edit { prefs ->
      val current = readIntents(prefs[widgetUninstallOutboxKey])
      val next = current.filterNot { it.operationId == operationId }
      if (next.size != current.size) {
        writeIntents(prefs, next)
        removed = true
      }
    }
    removed
  }

  suspend fun hasOpen(): Boolean = read().isNotEmpty()

  private suspend fun update(
    operationId: String,
    transform: (NanoflowWidgetUninstallIntent) -> NanoflowWidgetUninstallIntent,
  ) = mutex.withLock {
    context.widgetDataStore.edit { prefs ->
      val current = readIntents(prefs[widgetUninstallOutboxKey])
      val index = current.indexOfFirst { it.operationId == operationId }
      if (index < 0) return@edit
      val existing = current[index]
      if (existing.status != "processing" || existing.processingRuntimeId != NanoflowWidgetUninstallRuntime.id) {
        return@edit
      }
      writeIntents(prefs, current.mapIndexed { position, value -> if (position == index) transform(value) else value })
    }
  }

  private fun appendTerminal(prefs: MutablePreferences, evidence: NanoflowWidgetUninstallTerminalEvidence): Int {
    val combined = readTerminal(prefs[widgetUninstallTerminalKey])
      .filterNot { it.operationId == evidence.operationId } + evidence
    val kept = combined.takeLast(MAX_WIDGET_UNINSTALL_TERMINAL_EVIDENCE)
    prefs[widgetUninstallTerminalKey] =
      json.encodeToString(ListSerializer(NanoflowWidgetUninstallTerminalEvidence.serializer()), kept)
    return combined.size - kept.size
  }

  private fun reportEvictions(evicted: Int, reason: String) {
    if (evicted <= 0) return
    NanoflowWidgetTelemetry.warn(
      "widget_uninstall_terminal_evidence_evicted",
      mapOf("count" to evicted, "reason" to reason, "limit" to MAX_WIDGET_UNINSTALL_TERMINAL_EVIDENCE),
    )
  }

  private fun sameOpenIncarnation(
    left: NanoflowWidgetUninstallIntent,
    right: NanoflowWidgetUninstallIntent,
  ): Boolean =
    left.status in WIDGET_UNINSTALL_OPEN_STATUSES &&
      left.appWidgetId == right.appWidgetId && left.instanceId == right.instanceId &&
      left.activationId == right.activationId &&
      left.bindingGeneration == right.bindingGeneration

  private fun NanoflowWidgetUninstallIntent.toTerminalEvidence(
    code: String,
    statusCode: Int?,
  ) = NanoflowWidgetUninstallTerminalEvidence(
    operationId = operationId,
    appWidgetId = appWidgetId,
    instanceId = instanceId,
    activationId = activationId,
    hostInstanceId = hostInstanceId,
    deviceId = deviceId,
    installationId = installationId,
    bindingGeneration = bindingGeneration,
    apiOrigin = apiOrigin,
    code = code,
    statusCode = statusCode,
    attemptCount = attemptCount,
    decidedAtMs = System.currentTimeMillis(),
  )

  private fun readIntents(raw: String?): List<NanoflowWidgetUninstallIntent> {
    if (raw == null) return emptyList()
    return runCatching {
      json.decodeFromString(ListSerializer(NanoflowWidgetUninstallIntent.serializer()), raw)
    }.getOrElse { error ->
      throw IllegalStateException("Widget uninstall outbox is malformed", error)
    }
  }

  private fun readTerminal(raw: String?): List<NanoflowWidgetUninstallTerminalEvidence> {
    if (raw == null) return emptyList()
    return runCatching {
      json.decodeFromString(ListSerializer(NanoflowWidgetUninstallTerminalEvidence.serializer()), raw)
    }.getOrElse { error ->
      throw IllegalStateException("Widget uninstall terminal evidence is malformed", error)
    }
  }

  private fun writeIntents(prefs: MutablePreferences, intents: List<NanoflowWidgetUninstallIntent>) {
    prefs[widgetUninstallOutboxKey] =
      json.encodeToString(ListSerializer(NanoflowWidgetUninstallIntent.serializer()), intents)
  }
}
