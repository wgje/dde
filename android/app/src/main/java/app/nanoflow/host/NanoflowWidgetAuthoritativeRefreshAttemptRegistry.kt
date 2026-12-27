package app.nanoflow.host

import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.locks.ReentrantLock
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.read
import kotlin.concurrent.withLock
import kotlin.concurrent.write

internal open class NanoflowWidgetAuthoritativeRefreshAttemptRegistryCore {
  private class WidgetState(var attempt: Long = 0L) {
    val publication = ReentrantLock(true)
  }
  private val bindingFence = ReentrantReadWriteLock(true)
  private val widgets = ConcurrentHashMap<Int, WidgetState>()
  private val processEpoch = UUID.randomUUID().toString()
  @Volatile private var bindingEpoch = Long.MIN_VALUE
  @Volatile private var bindingSerial = 0L
  @Volatile private var owner: NanoflowWidgetBindingIdentity? = null

  fun issue(owner: NanoflowWidgetBindingIdentity?, bindingEpoch: Long, appWidgetId: Int):
    NanoflowWidgetAuthoritativeRefreshTicket {
    ensureBinding(owner, bindingEpoch)
    return bindingFence.read {
      val state = widgets.computeIfAbsent(appWidgetId) { WidgetState() }
      synchronized(state) {
        state.attempt += 1L
        NanoflowWidgetAuthoritativeRefreshTicket(
          processEpoch, bindingEpoch, owner, appWidgetId, state.attempt, bindingSerial, this,
        )
      }
    }
  }

  fun invalidateBinding() = bindingFence.write {
    bindingSerial += 1L
    bindingEpoch = Long.MIN_VALUE
    owner = null
    widgets.clear()
  }

  fun invalidateWidget(appWidgetId: Int) = bindingFence.read {
    widgets[appWidgetId]?.let { state -> synchronized(state) { state.attempt += 1L } }
  }

  fun isCurrent(ticket: NanoflowWidgetAuthoritativeRefreshTicket): Boolean = bindingFence.read {
    val state = widgets[ticket.appWidgetId] ?: return@read false
    synchronized(state) { matches(ticket, state) }
  }

  fun commitIfCurrent(ticket: NanoflowWidgetAuthoritativeRefreshTicket, block: () -> Unit): Boolean =
    bindingFence.read {
      val state = widgets[ticket.appWidgetId] ?: return@read false
      state.publication.withLock {
        val current = synchronized(state) { matches(ticket, state) }
        if (current) {
          // Keep only the binding read fence and the per-widget publication lock. Never hold the
          // per-widget attempt monitor across launcher IPC: issue() must stay responsive so a
          // BroadcastReceiver can persist and finish its durable event without a background ANR.
          block()
          true
        } else {
          false
        }
      }
    }

  private fun ensureBinding(nextOwner: NanoflowWidgetBindingIdentity?, nextEpoch: Long) {
    if (owner == nextOwner && bindingEpoch == nextEpoch) return
    bindingFence.write {
      if (owner != nextOwner || bindingEpoch != nextEpoch) {
        bindingSerial += 1L
        owner = nextOwner
        bindingEpoch = nextEpoch
        widgets.clear()
      }
    }
  }

  private fun matches(ticket: NanoflowWidgetAuthoritativeRefreshTicket, state: WidgetState): Boolean =
    ticket.processEpoch == processEpoch && ticket.bindingSerial == bindingSerial &&
      ticket.bindingEpoch == bindingEpoch && ticket.owner == owner && ticket.attempt == state.attempt
}
