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
  val pageIndex: Int,
  val selectedEntryId: String?,
)

internal class NanoflowWidgetReplayStore(
  private val context: Context,
) {
  private val mutex = Mutex()
  private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }

  suspend fun read(): List<NanoflowWidgetReplayEvent> = mutex.withLock {
    val snapshot = context.widgetDataStore.data.first()
    // Reads include archived terminal evidence for inspection; takeover only uses the live journal.
    readLocked(snapshot) + readArchiveLocked(snapshot)
  }

  /** Inspectable, bounded archive for permanent needs-review evidence. */
  suspend fun readEvidenceSnapshot(): NanoflowWidgetReplayEvidenceSnapshot = mutex.withLock {
    val snapshot = context.widgetDataStore.data.first()
    NanoflowWidgetReplayEvidenceSnapshot(
      live = readLocked(snapshot),
      archive = readArchiveLocked(snapshot),
    )
  }

  suspend fun readArchive(): List<NanoflowWidgetReplayEvent> = mutex.withLock {
    readArchiveLocked(context.widgetDataStore.data.first())
  }

  /** Live journal only; archived evidence is intentionally excluded from replay scheduling. */
  suspend fun readLive(): List<NanoflowWidgetReplayEvent> = mutex.withLock {
    readLocked(context.widgetDataStore.data.first())
  }

  suspend fun persist(event: NanoflowWidgetReplayEvent) = mutex.withLock {
    var rejected = false
    context.widgetDataStore.edit { prefs ->
      val before = readLocked(prefs)
      if (before.any { it.eventId == event.eventId } || readArchiveLocked(prefs).any { it.eventId == event.eventId }) {
        return@edit
      }
      // A new owner/generation must never inherit or be blocked by another binding's hot journal.
      retireInactiveLocked(prefs, event.ownerDeviceId, event.bindingGeneration, RETIRED_OWNER_REASON)
      val available = readLocked(prefs)
      if (available.any { it.eventId == event.eventId } || readArchiveLocked(prefs).any { it.eventId == event.eventId }) {
        return@edit
      }
      compactNeedsReview(prefs, available)
      val afterCompaction = readLocked(prefs)
      if (afterCompaction.any { it.eventId == event.eventId }) return@edit
      // Permanent needs-review evidence must not consume slots needed for new user actions.
      val activeEvents = afterCompaction.count { isReplayable(it.status) }
      if (isReplayable(event.status) && activeEvents >= MAX_PENDING_EVENTS) {
        rejected = true
        return@edit
      }
      write(prefs, retainEvents(afterCompaction + event))
    }
    if (rejected) throw NanoflowWidgetReplayCapacityExceededException()
  }

  /** Moves active events from another owner/generation out of the replay hot path without deleting them. */
  suspend fun retireActiveEventsExcept(
    ownerDeviceId: String,
    bindingGeneration: Int,
    reason: String = RETIRED_OWNER_REASON,
  ): Int = mutex.withLock {
    var count = 0
    context.widgetDataStore.edit { prefs ->
      count = retireInactiveLocked(prefs, ownerDeviceId, bindingGeneration, reason)
    }
    count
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
    entryIds: List<String>,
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
      left.appWidgetInstanceId == right.appWidgetInstanceId

  private fun isReplayable(status: String): Boolean = status == "pending" || status == "processing" || status == "failed"

  private fun needsRetention(status: String): Boolean =
    isReplayable(status) || status == "needs-review" || status == NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER

  private fun retireInactiveLocked(
    prefs: androidx.datastore.preferences.core.MutablePreferences,
    ownerDeviceId: String,
    bindingGeneration: Int,
    reason: String,
  ): Int {
    val current = readLocked(prefs)
    val retired = current.filter {
      isReplayable(it.status) &&
        (it.ownerDeviceId != ownerDeviceId || it.bindingGeneration != bindingGeneration)
    }
    if (retired.isEmpty()) return 0
    val now = System.currentTimeMillis()
    val ids = retired.mapTo(HashSet()) { it.eventId }
    val retiredEvents = retired.map {
      it.copy(
        status = NANOFLOW_WIDGET_REPLAY_RETIRED_OWNER,
        processingRuntimeId = null,
        updatedAtMs = now,
        lastError = reason,
      )
    }
    val remaining = current.filterNot { it.eventId in ids }
    val archive = readArchiveLocked(prefs)
    val room = (MAX_ARCHIVED_EVENTS - archive.size).coerceAtLeast(0)
    val archived = retiredEvents.take(room)
    val overflow = retiredEvents.drop(room)
    if (archived.isNotEmpty()) {
      prefs[durableReplayArchiveKey] = json.encodeToString(
        ListSerializer(NanoflowWidgetReplayEvent.serializer()),
        (archive + archived).takeLast(MAX_ARCHIVED_EVENTS),
      )
    }
    write(prefs, retainEvents(remaining + overflow))
    return retired.size
  }

  private fun retainEvents(events: List<NanoflowWidgetReplayEvent>): List<NanoflowWidgetReplayEvent> {
    val terminalHistoryIds = events.filterNot { needsRetention(it.status) }
      .takeLast(MAX_TERMINAL_HISTORY)
      .mapTo(HashSet()) { it.eventId }
    return events.filter { needsRetention(it.status) || it.eventId in terminalHistoryIds }
  }

  private fun compactNeedsReview(prefs: androidx.datastore.preferences.core.MutablePreferences, current: List<NanoflowWidgetReplayEvent>) {
    val needsReview = current.filter { it.status == "needs-review" }
    if (needsReview.isEmpty()) return
    val archive = readArchiveLocked(prefs)
    val room = (MAX_ARCHIVED_EVENTS - archive.size).coerceAtLeast(0)
    if (room == 0) return
    val moved = needsReview.take(room)
    val movedIds = moved.mapTo(HashSet()) { it.eventId }
    write(prefs, retainEvents(current.filterNot { it.eventId in movedIds }))
    prefs[durableReplayArchiveKey] = json.encodeToString(
      ListSerializer(NanoflowWidgetReplayEvent.serializer()),
      (archive + moved).takeLast(MAX_ARCHIVED_EVENTS),
    )
  }

  private fun readLocked(snapshot: Preferences): List<NanoflowWidgetReplayEvent> =
    decode(snapshot[durableReplayEventsKey], "Widget durable replay journal cannot be decoded")

  private fun readArchiveLocked(snapshot: Preferences): List<NanoflowWidgetReplayEvent> =
    decode(snapshot[durableReplayArchiveKey], "Widget durable replay archive cannot be decoded")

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
    const val MAX_ARCHIVED_EVENTS = 256
    const val MAX_TERMINAL_HISTORY = 64
  }
}

internal suspend fun NanoflowWidgetStore.readDurableReplayEvents(): List<NanoflowWidgetReplayEvent> =
  NanoflowWidgetReplayStore(context).read()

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
  entryIds: List<String>,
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
