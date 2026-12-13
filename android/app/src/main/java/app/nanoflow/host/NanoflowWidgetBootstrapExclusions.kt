package app.nanoflow.host

import android.content.Context
import android.content.SharedPreferences
import java.util.UUID

/** One near-term claim that the exact [targetedWorkId] refreshes this widget after a bootstrap. */
internal data class NanoflowWidgetBootstrapExclusion(
  val appWidgetId: Int,
  val targetedWorkId: UUID,
  val recordedAtMs: Long,
)

/** Immutable view of the exclusion file; [version] changes on every persisted mutation. */
internal data class NanoflowWidgetBootstrapExclusionSnapshot(
  val version: Long,
  val entries: List<NanoflowWidgetBootstrapExclusion>,
  val fallbackGeneration: Long,
  val fallbackPending: Boolean,
)

/** Exclusive ownership of one observed batch, held by the worker that is sweeping it. */
internal class NanoflowWidgetBootstrapBatchClaim internal constructor(
  internal val ownerToken: UUID,
  internal val snapshot: NanoflowWidgetBootstrapExclusionSnapshot,
  private val exclusions: NanoflowWidgetBootstrapExclusions,
) {
  /** Releases the batch and clears the claim only after a successful sweep. */
  fun settle() = exclusions.settle(this)

  /** Releases the claim after a failed attempt so a retry or follower can sweep immediately. */
  fun release() = exclusions.release(this)
}

internal sealed interface NanoflowWidgetBootstrapClaimResult {
  data class Claimed(val claim: NanoflowWidgetBootstrapBatchClaim) : NanoflowWidgetBootstrapClaimResult
  data object NothingPending : NanoflowWidgetBootstrapClaimResult
  data object HeldByAnother : NanoflowWidgetBootstrapClaimResult

  /** The ownership write did not commit: no owner exists, so the caller must retry. */
  data object ClaimNotPersisted : NanoflowWidgetBootstrapClaimResult
}

/**
 * Durable near-term exclusion evidence shared by bootstrap follow-up sweeps.
 *
 * Overlapping callbacks accumulate into one set keyed by `appWidgetId` + exact work request id,
 * so a single sweep excludes the union instead of refetching the other just-bound widget.
 * A separate fallback generation marks batches that must sweep globally (no target, failed
 * enqueue, or unreadable evidence) instead of becoming a no-op after a prior batch settled.
 *
 * One sweep owns the batch through a lease claim, so simultaneous follow-ups cannot both run the
 * network pass; a follower retries until the owner settles or its lease expires. The whole state
 * is one versioned value written through [SharedPreferences.commit]; entries are pruned by age and
 * count. Only widget ids and work ids are stored, never credentials. Writes are serialized
 * in-process. Settlement is compare-and-set on the observed entries and fallback generation, so a
 * stale run can never clear evidence recorded by a newer callback.
 */
internal class NanoflowWidgetBootstrapExclusions(
  private val preferences: SharedPreferences,
  private val clock: () -> Long = System::currentTimeMillis,
) {
  constructor(context: Context, clock: () -> Long = System::currentTimeMillis) : this(
    context.applicationContext.getSharedPreferences(PREFERENCES_NAME, Context.MODE_PRIVATE),
    clock,
  )

  /** Replaces this widget's evidence with the exact work about to be scheduled. */
  fun record(appWidgetId: Int, targetedWorkId: UUID): Boolean = synchronized(processLock) {
    val now = clock()
    val current = prune(read(), now)
    val entries = current.entries.filterNot { it.appWidgetId == appWidgetId } +
      NanoflowWidgetBootstrapExclusion(appWidgetId, targetedWorkId, now)
    write(current.copy(version = current.version + 1, entries = entries))
  }

  /** Marks that the next bootstrap sweep must run globally even without a usable exclusion. */
  fun requestFallback(): Boolean = synchronized(processLock) {
    val current = prune(read(), clock())
    write(current.copy(version = current.version + 1, fallbackLatest = current.fallbackLatest + 1))
  }

  /** Fresh set for one sweep; expired and excess entries are dropped first. */
  fun snapshot(): NanoflowWidgetBootstrapExclusionSnapshot = synchronized(processLock) {
    view(read(), clock())
  }

  /**
   * Takes exclusive ownership of the pending batch. A live claim held by another worker yields
   * [NanoflowWidgetBootstrapClaimResult.HeldByAnother] so callers retry instead of double-sweeping.
   */
  fun claim(ownerToken: UUID): NanoflowWidgetBootstrapClaimResult = synchronized(processLock) {
    val now = clock()
    val state = prune(read(), now)
    if (state.entries.isEmpty() && state.fallbackLatest <= state.fallbackSettled) {
      return NanoflowWidgetBootstrapClaimResult.NothingPending
    }
    val owner = ownerToken.toString()
    val live = state.claimOwner.isNotEmpty() && state.claimAtMs > 0L && now - state.claimAtMs <= CLAIM_TTL_MS
    if (live && state.claimOwner != owner) {
      return NanoflowWidgetBootstrapClaimResult.HeldByAnother
    }
    val claimed = state.copy(version = state.version + 1, claimOwner = owner, claimAtMs = now)
    if (!write(claimed)) return NanoflowWidgetBootstrapClaimResult.ClaimNotPersisted
    NanoflowWidgetBootstrapClaimResult.Claimed(
      NanoflowWidgetBootstrapBatchClaim(ownerToken, view(claimed, now), this),
    )
  }

  /**
   * Settles only the batch this owner observed, and releases the claim only if it is still ours.
   * Evidence recorded meanwhile and newer fallback generations survive untouched.
   */
  fun settle(claim: NanoflowWidgetBootstrapBatchClaim) {
    synchronized(processLock) {
      val current = read()
      // An expired or foreign owner must not clear entries the current holder is sweeping.
      if (current.claimOwner != claim.ownerToken.toString()) return
      val observed = claim.snapshot.entries.map { it.key() }.toSet()
      val kept = current.entries.filterNot { it.key() in observed }
      val settled = if (current.fallbackLatest == claim.snapshot.fallbackGeneration) {
        current.fallbackLatest
      } else {
        current.fallbackSettled
      }
      if (kept.size == current.entries.size && settled == current.fallbackSettled) return
      write(
        current.copy(
          version = current.version + 1,
          entries = kept,
          fallbackSettled = settled,
          claimOwner = "",
          claimAtMs = 0L,
        ),
      )
    }
  }

  /** Releases the claim after a failed attempt so a retry or follower can sweep without waiting. */
  fun release(claim: NanoflowWidgetBootstrapBatchClaim) {
    synchronized(processLock) {
      val current = read()
      if (current.claimOwner != claim.ownerToken.toString()) return
      write(current.copy(version = current.version + 1, claimOwner = "", claimAtMs = 0L))
    }
  }

  /** Drops evidence for one exact work whose asynchronous enqueue never landed. */
  fun removeWork(appWidgetId: Int, targetedWorkId: UUID) {
    synchronized(processLock) {
      val current = read()
      val kept = current.entries.filterNot {
        it.appWidgetId == appWidgetId && it.targetedWorkId == targetedWorkId
      }
      if (kept.size == current.entries.size) return
      write(current.copy(version = current.version + 1, entries = kept))
    }
  }

  private data class State(
    val version: Long,
    val fallbackLatest: Long,
    val fallbackSettled: Long,
    val claimOwner: String,
    val claimAtMs: Long,
    val entries: List<NanoflowWidgetBootstrapExclusion>,
  )

  private fun NanoflowWidgetBootstrapExclusion.key(): String =
    "$appWidgetId,$targetedWorkId,$recordedAtMs"

  private fun view(state: State, now: Long): NanoflowWidgetBootstrapExclusionSnapshot {
    val pruned = prune(state, now)
    return NanoflowWidgetBootstrapExclusionSnapshot(
      version = pruned.version,
      entries = pruned.entries,
      fallbackGeneration = pruned.fallbackLatest,
      fallbackPending = pruned.fallbackLatest > pruned.fallbackSettled,
    )
  }
  private fun read(): State {
    val raw = preferences.getString(STATE_KEY, null) ?: return emptyState()
    val sections = raw.split(SECTION_SEPARATOR, limit = 7)
    if (sections.size != 7 || sections[0] != SCHEMA) return emptyState()
    val version = sections[1].toLongOrNull() ?: return emptyState()
    val fallbackLatest = sections[2].toLongOrNull() ?: return emptyState()
    val fallbackSettled = sections[3].toLongOrNull() ?: return emptyState()
    val claimAtMs = sections[5].toLongOrNull() ?: return emptyState()
    val entries = sections[6].split(ENTRY_SEPARATOR).mapNotNull(::decode)
    return State(version, fallbackLatest, fallbackSettled, sections[4], claimAtMs, entries)
  }

  private fun emptyState() = State(0L, 0L, 0L, "", 0L, emptyList())

  private fun decode(raw: String): NanoflowWidgetBootstrapExclusion? {
    val fields = raw.split(FIELD_SEPARATOR)
    if (fields.size != 3) return null
    val appWidgetId = fields[0].toIntOrNull() ?: return null
    val targetedWorkId = runCatching { UUID.fromString(fields[1]) }.getOrNull() ?: return null
    val recordedAtMs = fields[2].toLongOrNull() ?: return null
    return NanoflowWidgetBootstrapExclusion(appWidgetId, targetedWorkId, recordedAtMs)
  }

  private fun write(state: State): Boolean {
    val entries = state.entries.joinToString(ENTRY_SEPARATOR) {
      "${it.appWidgetId}${FIELD_SEPARATOR}${it.targetedWorkId}${FIELD_SEPARATOR}${it.recordedAtMs}"
    }
    val value = listOf(
      SCHEMA,
      state.version.toString(),
      state.fallbackLatest.toString(),
      state.fallbackSettled.toString(),
      state.claimOwner,
      state.claimAtMs.toString(),
      entries,
    ).joinToString(SECTION_SEPARATOR)
    return preferences.edit().putString(STATE_KEY, value).commit()
  }

  private fun prune(state: State, now: Long): State {
    val fresh = state.entries
      .filter { now - it.recordedAtMs <= MAX_AGE_MS }
      .sortedBy { it.recordedAtMs }
      .takeLast(MAX_ENTRIES)
    if (fresh.size == state.entries.size) return state
    val pruned = state.copy(version = state.version + 1, entries = fresh)
    write(pruned)
    return pruned
  }

  companion object {
    private const val PREFERENCES_NAME = "nanoflow-widget-bootstrap-exclusions"
    private const val STATE_KEY = "state"
    private const val SCHEMA = "v3"
    private const val SECTION_SEPARATOR = "|"
    private const val ENTRY_SEPARATOR = ";"
    private const val FIELD_SEPARATOR = ","
    internal const val MAX_AGE_MS = 10 * 60 * 1000L
    internal const val MAX_ENTRIES = 32
    internal const val CLAIM_TTL_MS = 3 * 60 * 1000L
    private val processLock = Any()
  }
}