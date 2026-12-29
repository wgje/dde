package app.nanoflow.host

import android.content.Context
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import java.util.UUID

internal val widgetInstallationIdKey = stringPreferencesKey("binding.installationId")

private val durableReplayEventsKey = stringPreferencesKey("replay.durableEvents")
private val durableReplayArchiveKey = stringPreferencesKey("replay.durableArchive")

internal const val NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER = "retired-owner"
private const val RETIRED_OWNER_REASON = "owner or binding generation changed before replay"

internal data class NanoflowWidgetReplayEvidenceSnapshot(
  val live: List<NanoflowWidgetReplayEvent>,
  val archive: List<NanoflowWidgetReplayEvent>,
)

internal object NanoflowWidgetReplayRuntime {
  val id: String = UUID.randomUUID().toString()
}

internal class NanoflowWidgetReplayCapacityExceededException : IllegalStateException(
  "Widget replay queue is full; pending actions were preserved",
)

internal data class NanoflowWidgetGateNavigationCommit(
  val pageIndex: Int?,
  val selectedEntryId: String?,
)

internal data class WidgetReplayIdentity(val instanceId: String, val activationId: String? = null) {
  fun matches(event: NanoflowWidgetReplayEvent): Boolean =
    instanceId == event.appWidgetInstanceId && activationId == event.appWidgetActivationId
}

private fun Preferences.widgetReplayIdentity(appWidgetId: Int, deviceId: String): WidgetReplayIdentity? {
  val instanceId = this[instanceIdKey(appWidgetId)]?.takeIf { it.isNotBlank() } ?: return null
  val rawOwner = this[ownerIdentityKey(appWidgetId)] ?: return WidgetReplayIdentity(instanceId)
  val installationId = this[widgetInstallationIdKey] ?: return null
  val scope = NanoflowWidgetOwnerScope(installationId, deviceId, appWidgetId.toString())
  val owner = NanoflowWidgetOwnerIdentity.decode(rawOwner, scope) ?: return null
  if (owner.activeInstanceId != instanceId) return null
  return WidgetReplayIdentity(instanceId, owner.lastCommitted?.activationId)
}

internal suspend fun NanoflowWidgetStore.readWidgetReplayIdentity(appWidgetId: Int, deviceId: String) =
  context.widgetDataStore.data.first().widgetReplayIdentity(appWidgetId, deviceId)

internal suspend fun NanoflowWidgetStore.isReplayInstallationCurrent(event: NanoflowWidgetReplayEvent): Boolean =
  readWidgetReplayIdentity(event.appWidgetId, event.ownerDeviceId)?.matches(event) == true

internal class NanoflowWidgetReplayStore(
  private val context: Context,
) {
  // Shared by every ReplayStore instance in this Android process. All live/archive
  // operations acquire this lock before the ArchiveStore process lock.
  private val mutex: Mutex get() = PROCESS_MUTEX
  private val archiveStore = NanoflowWidgetReplayArchiveStore(context)
  private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }
  // Intentionally per-instance: every new instance rechecks legacy migration under PROCESS_MUTEX.
  @Volatile private var legacyArchiveChecked = false

  suspend fun read(): List<NanoflowWidgetReplayEvent> = mutex.withLock {
    ensureLegacyArchiveMigratedLocked()
    val live = readLocked(context.widgetDataStore.data.first())
    mergeEvidence(live, archiveStore.readAll())
  }

  /**
   * Inspectable live/archive projection. The two sources stay separate: a crash-window duplicate
   * carrying the same eventId is reported on both sides, matching the paged export projection,
   * while [read] keeps its merged business view.
   */
  suspend fun readEvidenceSnapshot(): NanoflowWidgetReplayEvidenceSnapshot = mutex.withLock {
    ensureLegacyArchiveMigratedLocked()
    NanoflowWidgetReplayEvidenceSnapshot(
      live = readLocked(context.widgetDataStore.data.first()),
      archive = archiveStore.readAll(),
    )
  }

  /** Prepare legacy archive bytes without scanning archive pages. */
  internal suspend fun ensureLegacyArchiveReady() = mutex.withLock {
    ensureLegacyArchiveMigratedLocked()
  }

  /**
   * One live-journal read plus one archive snapshot traversal under the same replay-store fence.
   * Every replay-store path (live journal and this store's archive reads/writes) is excluded while
   * the page consumer runs, so a page stream is consistent with one replay-store state.
   * Writing to NanoflowWidgetReplayArchiveStore directly bypasses this fence; the share and
   * exporter paths do not, and they are the only snapshot consumers.
   */
  internal suspend fun readEvidencePagesSnapshot(
    ownerDeviceId: String?,
    bindingGeneration: Int?,
    pageSize: Int,
    consumeLive: (NanoflowWidgetReplayEvent) -> Unit,
    consumePage: suspend (NanoflowWidgetReplayArchiveSnapshotPage) -> Boolean,
  ): NanoflowWidgetReplayArchiveSummary = mutex.withLock {
    ensureLegacyArchiveMigratedLocked()
    readLocked(context.widgetDataStore.data.first())
      .sortedWith(compareBy({ it.createdAtMs }, { it.eventId }))
      .forEach(consumeLive)
    archiveStore.readPagesSnapshot(ownerDeviceId, bindingGeneration, pageSize, null, consumePage)
  }
  suspend fun readArchive(): List<NanoflowWidgetReplayEvent> = mutex.withLock {
    ensureLegacyArchiveMigratedLocked()
    archiveStore.readAll()
  }

  /** Paged archive read; archived events are never replayed. */
  suspend fun readArchivePage(
    ownerDeviceId: String?,
    bindingGeneration: Int?,
    cursor: String? = null,
    limit: Int = 100,
  ): NanoflowWidgetReplayArchivePage = mutex.withLock {
    ensureLegacyArchiveMigratedLocked()
    archiveStore.readPage(ownerDeviceId, bindingGeneration, cursor, limit)
  }

  /** Live journal only; archived evidence is intentionally excluded from replay scheduling. */
  suspend fun readLive(): List<NanoflowWidgetReplayEvent> = mutex.withLock {
    readLocked(context.widgetDataStore.data.first())
  }

  internal fun hasUnsettledFocusAction(snapshot: Preferences, scope: WidgetFocusPickerScope): Boolean {
    val identity = snapshot.widgetReplayIdentity(scope.appWidgetId, scope.binding.deviceId) ?: return true
    return try {
      readLocked(snapshot).any { event ->
        event.kind == "focus-action" && isReplayable(event.status) &&
          event.appWidgetId == scope.appWidgetId && event.ownerDeviceId == scope.binding.deviceId &&
          event.bindingGeneration == scope.binding.bindingGeneration &&
          event.appWidgetActivationId == identity.activationId &&
          (event.appWidgetInstanceId == null || event.appWidgetInstanceId == scope.instanceId)
      }
    } catch (_: IllegalStateException) {
      // A damaged live journal cannot prove that the widget is safe to switch.
      NanoflowWidgetTelemetry.warn("widget_focus_selection_replay_unreadable")
      true
    }
  }

  suspend fun persist(event: NanoflowWidgetReplayEvent) = mutex.withLock {
    ensureLegacyArchiveMigratedLocked()
    archiveInactiveAndNeedsReviewLocked(event.ownerDeviceId, event.bindingGeneration)

    if (isPermanentEvidence(event.status)) {
      // Archive append is idempotent by eventId; a crash-window duplicate stays out
      // of the hot journal and is deduplicated by the archive index.
      archiveStore.appendAll(listOf(event))
      return@withLock
    }

    var capacityExceeded = false
    context.widgetDataStore.edit { prefs ->
      val current = readLocked(prefs)
      if (current.any { it.eventId == event.eventId }) return@edit
      if (isReplayable(event.status) && current.count { isReplayable(it.status) } >= MAX_PENDING_EVENTS) {
        capacityExceeded = true
        return@edit
      }
      write(prefs, retainEvents(current + event))
    }
    if (capacityExceeded) throw NanoflowWidgetReplayCapacityExceededException()
  }
  /** Moves active events from another owner/generation out of the replay hot path without deleting them. */
  suspend fun retireActiveEventsExcept(
    ownerDeviceId: String,
    bindingGeneration: Int,
    reason: String = RETIRED_OWNER_REASON,
  ): Int = mutex.withLock {
    ensureLegacyArchiveMigratedLocked()
    archiveInactiveAndNeedsReviewLocked(ownerDeviceId, bindingGeneration, reason)
  }

  suspend fun claim(event: NanoflowWidgetReplayEvent, runtimeId: String): NanoflowWidgetReplayEvent? = mutex.withLock {
    var claimed: NanoflowWidgetReplayEvent? = null
    context.widgetDataStore.edit { prefs ->
      val current = readLocked(prefs)
      val index = current.indexOfFirst { it.eventId == event.eventId }
      if (index < 0 || !sameIdentity(current[index], event)) return@edit
      val existing = current[index]
      if (existing.status != "pending" && existing.status != "failed") return@edit
      val updated = existing.copy(
        status = "processing",
        attemptCount = existing.attemptCount + 1,
        processingRuntimeId = runtimeId,
        updatedAtMs = System.currentTimeMillis(),
      )
      claimed = updated
      write(prefs, current.mapIndexed { position, value -> if (position == index) updated else value })
    }
    claimed
  }

  suspend fun update(
    eventId: String,
    status: String,
    error: String? = null,
    runtimeId: String,
  ): NanoflowWidgetReplayEvent? = mutex.withLock {
    var updated: NanoflowWidgetReplayEvent? = null
    context.widgetDataStore.edit { prefs ->
      val current = readLocked(prefs)
      val index = current.indexOfFirst { it.eventId == eventId }
      if (index < 0) return@edit
      val existing = current[index]
      if (existing.status != "processing" || existing.processingRuntimeId != runtimeId) return@edit
      val next = existing.copy(
        status = status,
        processingRuntimeId = if (status == "processing") runtimeId else null,
        updatedAtMs = System.currentTimeMillis(),
        lastError = error,
      )
      updated = next
      write(prefs, retainEvents(current.mapIndexed { position, value -> if (position == index) next else value }))
    }
    updated
  }

  suspend fun takeover(
    ownerDeviceId: String,
    bindingGeneration: Int,
    runtimeId: String,
    onlyEventId: String? = null,
  ): List<NanoflowWidgetReplayEvent> = mutex.withLock {
    var takenOver = emptyList<NanoflowWidgetReplayEvent>()
    context.widgetDataStore.edit { prefs ->
      val current = readLocked(prefs)
      val now = System.currentTimeMillis()
      val eligible = current.filter {
        (onlyEventId == null || it.eventId == onlyEventId) &&
          it.ownerDeviceId == ownerDeviceId && it.bindingGeneration == bindingGeneration &&
          (it.kind == "gate-navigation" || it.kind == "gate-action" || it.kind == "focus-action") &&
          (it.status == "pending" || it.status == "failed" ||
            (it.status == "processing" && it.processingRuntimeId != runtimeId))
      }
      if (eligible.isEmpty()) return@edit
      val ids = eligible.mapTo(HashSet()) { it.eventId }
      takenOver = eligible.map { it.copy(status = "pending", processingRuntimeId = null, updatedAtMs = now) }
      write(prefs, current.map { if (it.eventId in ids) it.copy(status = "pending", processingRuntimeId = null, updatedAtMs = now) else it })
    }
    takenOver
  }

  suspend fun applyGateNavigation(
    event: NanoflowWidgetReplayEvent,
    entryIds: List<String>?,
    runtimeId: String,
  ): NanoflowWidgetGateNavigationCommit? = mutex.withLock {
    var committed: NanoflowWidgetGateNavigationCommit? = null
    context.widgetDataStore.edit { prefs ->
      val current = readLocked(prefs)
      val index = current.indexOfFirst { it.eventId == event.eventId }
      if (index < 0) return@edit
      val existing = current[index]
      if (!sameIdentity(existing, event) || existing.kind != "gate-navigation" ||
        existing.status != "processing" || existing.processingRuntimeId != runtimeId) return@edit

      val identity = prefs.widgetReplayIdentity(event.appWidgetId, event.ownerDeviceId)
      if (identity?.matches(event) != true) {
        val stale = existing.copy(
          status = "rejected",
          processingRuntimeId = null,
          updatedAtMs = System.currentTimeMillis(),
          lastError = "gate navigation installation changed before commit",
        )
        write(prefs, retainEvents(current.mapIndexed { position, value -> if (position == index) stale else value }))
        committed = NanoflowWidgetGateNavigationCommit(null, null)
        return@edit
      }
      if (entryIds == null) return@edit

      val pageIndexKey = gatePageIndexKey(event.appWidgetId)
      val selectedEntryKey = gateSelectedEntryIdKey(event.appWidgetId)
      val selectedEntryId = if (entryIds.isEmpty()) null else {
        prefs[selectedEntryKey]?.takeIf { it in entryIds }
          ?: entryIds.getOrNull((prefs[pageIndexKey] ?: 0).coerceAtLeast(0).coerceIn(entryIds.indices))
      }
      val normalizedIndex = selectedEntryId?.let(entryIds::indexOf)?.takeIf { it >= 0 } ?: 0
      val nextIndex = if (entryIds.size <= 1) 0 else (normalizedIndex + event.delta).coerceIn(0, entryIds.lastIndex)
      val nextEntryId = entryIds.getOrNull(nextIndex)
      val nextEvent = existing.copy(
        status = "finished",
        processingRuntimeId = null,
        updatedAtMs = System.currentTimeMillis(),
        lastError = null,
      )
      prefs[pageIndexKey] = nextIndex
      if (nextEntryId == null) prefs.remove(selectedEntryKey) else prefs[selectedEntryKey] = nextEntryId
      write(prefs, current.mapIndexed { position, value -> if (position == index) nextEvent else value })
      committed = NanoflowWidgetGateNavigationCommit(nextIndex, nextEntryId)
    }
    committed
  }

  private fun sameIdentity(left: NanoflowWidgetReplayEvent, right: NanoflowWidgetReplayEvent): Boolean =
    left.operationId == right.operationId && left.kind == right.kind && left.appWidgetId == right.appWidgetId &&
      left.delta == right.delta && left.gateAction == right.gateAction && left.entryId == right.entryId &&
      left.focusAction == right.focusAction && left.taskId == right.taskId && left.waitMinutes == right.waitMinutes && left.targetIndex == right.targetIndex &&
      left.ownerDeviceId == right.ownerDeviceId && left.bindingGeneration == right.bindingGeneration &&
      left.appWidgetInstanceId == right.appWidgetInstanceId && left.focusSessionId == right.focusSessionId &&
      left.appWidgetActivationId == right.appWidgetActivationId

  private fun isReplayable(status: String): Boolean = status == "pending" || status == "processing" || status == "failed"

  private fun needsRetention(status: String): Boolean = isReplayable(status)

  private suspend fun ensureLegacyArchiveMigrated() = mutex.withLock {
    ensureLegacyArchiveMigratedLocked()
  }


  private suspend fun ensureLegacyArchiveMigratedLocked() {
    if (legacyArchiveChecked) return
    val snapshot = context.widgetDataStore.data.first()
    val raw = snapshot[durableReplayArchiveKey]
    if (raw != null) {
      val legacy = runCatching {
        json.decodeFromString(ListSerializer(NanoflowWidgetReplayEvent.serializer()), raw)
      }.getOrElse { error ->
        // Preserve the exact unreadable bytes before removing the DataStore source key.
        archiveStore.quarantineLegacy(raw, "legacy-archive")
        NanoflowWidgetTelemetry.warn(
          "widget_replay_legacy_archive_quarantined",
          mapOf("bytes" to raw.toByteArray(Charsets.UTF_8).size),
          error,
        )
        emptyList()
      }
      if (legacy.isNotEmpty()) archiveStore.appendAll(legacy)
      context.widgetDataStore.edit { prefs ->
        // Only clear the legacy string after every event is durably present in the file ledger.
        prefs.remove(durableReplayArchiveKey)
      }
    }
    legacyArchiveChecked = true
  }

  private suspend fun archiveInactiveAndNeedsReviewLocked(
    ownerDeviceId: String,
    bindingGeneration: Int,
    reason: String = RETIRED_OWNER_REASON,
  ): Int {
    val current = readLocked(context.widgetDataStore.data.first())
    val now = System.currentTimeMillis()
    val retired = current.filter {
      isReplayable(it.status) &&
        (it.ownerDeviceId != ownerDeviceId || it.bindingGeneration != bindingGeneration)
    }.map {
      it.copy(
        status = NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER,
        processingRuntimeId = null,
        updatedAtMs = now,
        lastError = reason,
      )
    }
    val needsReview = current.filter { it.status == "needs-review" }
    val candidates = retired + needsReview
    if (candidates.isEmpty()) return 0
    archiveStore.appendAll(candidates)
    val ids = candidates.mapTo(HashSet()) { it.eventId }
    context.widgetDataStore.edit { prefs ->
      write(prefs, retainEvents(readLocked(prefs).filterNot { it.eventId in ids }))
    }
    return retired.size
  }

  private fun isPermanentEvidence(status: String): Boolean =
    status == "needs-review" || status == NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER

  private fun mergeEvidence(
    live: List<NanoflowWidgetReplayEvent>,
    archive: List<NanoflowWidgetReplayEvent>,
  ): List<NanoflowWidgetReplayEvent> {
    if (archive.isEmpty()) return live
    val liveIds = live.mapTo(HashSet()) { it.eventId }
    return live + archive.filterNot { it.eventId in liveIds }
  }

  private fun retainEvents(events: List<NanoflowWidgetReplayEvent>): List<NanoflowWidgetReplayEvent> {
    val terminalHistoryIds = events.filterNot { needsRetention(it.status) }
      .takeLast(MAX_TERMINAL_HISTORY)
      .mapTo(HashSet()) { it.eventId }
    return events.filter { needsRetention(it.status) || it.eventId in terminalHistoryIds }
  }

  private fun readLocked(snapshot: Preferences): List<NanoflowWidgetReplayEvent> =
    decode(snapshot[durableReplayEventsKey], "Widget durable replay journal cannot be decoded")

  private fun decode(raw: String?, errorMessage: String): List<NanoflowWidgetReplayEvent> =
    raw?.let {
      runCatching { json.decodeFromString(ListSerializer(NanoflowWidgetReplayEvent.serializer()), it) }
        .getOrElse { error -> throw IllegalStateException(errorMessage, error) }
    } ?: emptyList()

  private fun write(prefs: androidx.datastore.preferences.core.MutablePreferences, events: List<NanoflowWidgetReplayEvent>) {
    prefs[durableReplayEventsKey] = json.encodeToString(ListSerializer(NanoflowWidgetReplayEvent.serializer()), events)
  }

  private companion object {
    const val MAX_PENDING_EVENTS = 64
    const val MAX_TERMINAL_HISTORY = 64
    val PROCESS_MUTEX = Mutex()
  }
}

internal suspend fun NanoflowWidgetStore.readDurableReplayEvents(): List<NanoflowWidgetReplayEvent> =
  NanoflowWidgetReplayStore(context).readLive()

internal suspend fun NanoflowWidgetStore.retireInactiveReplayEvents(
  ownerDeviceId: String,
  bindingGeneration: Int,
  reason: String = "owner or binding generation changed before replay",
): Int = withReplayOwner(ownerDeviceId, bindingGeneration) {
  NanoflowWidgetReplayStore(context).retireActiveEventsExcept(
    ownerDeviceId = ownerDeviceId,
    bindingGeneration = bindingGeneration,
    reason = reason,
  )
} ?: 0

internal suspend fun NanoflowWidgetStore.persistDurableReplayEvent(event: NanoflowWidgetReplayEvent) {
  val persisted = withReplayOwner(event.ownerDeviceId, event.bindingGeneration) {
    NanoflowWidgetReplayStore(context).persist(event)
  }
  check(persisted != null) { "Widget replay owner changed before event persistence" }
}

internal suspend fun NanoflowWidgetStore.updateDurableReplayEvent(
  eventId: String,
  status: String,
  error: String? = null,
): NanoflowWidgetReplayEvent? = NanoflowWidgetReplayStore(context)
  .update(eventId, status, error, NanoflowWidgetReplayRuntime.id)

internal suspend fun NanoflowWidgetStore.takeoverDurableReplayEvents(
  ownerDeviceId: String,
  bindingGeneration: Int,
  onlyEventId: String? = null,
): List<NanoflowWidgetReplayEvent> = withReplayOwner(ownerDeviceId, bindingGeneration) {
  NanoflowWidgetReplayStore(context).takeover(ownerDeviceId, bindingGeneration, NanoflowWidgetReplayRuntime.id, onlyEventId)
} ?: emptyList()

internal suspend fun NanoflowWidgetStore.claimDurableReplayEvent(
  event: NanoflowWidgetReplayEvent,
): NanoflowWidgetReplayEvent? = withReplayOwner(event.ownerDeviceId, event.bindingGeneration) {
  NanoflowWidgetReplayStore(context).claim(event, NanoflowWidgetReplayRuntime.id)
}

internal suspend fun NanoflowWidgetStore.commitDurableGateNavigation(
  event: NanoflowWidgetReplayEvent,
  entryIds: List<String>?,
): NanoflowWidgetGateNavigationCommit? = withReplayOwner(event.ownerDeviceId, event.bindingGeneration) {
  NanoflowWidgetReplayStore(context).applyGateNavigation(event, entryIds, NanoflowWidgetReplayRuntime.id)
}

internal suspend fun NanoflowWidgetStore.persistGatePageIndex(appWidgetId: Int, pageIndex: Int) =
  context.widgetDataStore.edit { it[gatePageIndexKey(appWidgetId)] = pageIndex.coerceAtLeast(0) }

internal suspend fun NanoflowWidgetStore.readGatePageIndex(appWidgetId: Int): Int =
  context.widgetDataStore.data.first()[gatePageIndexKey(appWidgetId)] ?: 0

internal suspend fun NanoflowWidgetStore.persistGateSelectedEntryId(appWidgetId: Int, entryId: String?) {
  context.widgetDataStore.edit { prefs ->
    val key = gateSelectedEntryIdKey(appWidgetId)
    if (entryId.isNullOrBlank()) prefs.remove(key) else prefs[key] = entryId
  }
}

internal suspend fun NanoflowWidgetStore.readGateSelectedEntryId(appWidgetId: Int): String? =
  context.widgetDataStore.data.first()[gateSelectedEntryIdKey(appWidgetId)]
