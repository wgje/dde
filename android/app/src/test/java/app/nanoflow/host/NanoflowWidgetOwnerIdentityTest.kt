package app.nanoflow.host

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class NanoflowWidgetOwnerIdentityTest {
  private val scope = NanoflowWidgetOwnerScope(id(1), id(2), "42")
  private val a = id(10)
  private val b = id(11)
  private val ia = id(20)
  private val ib = id(21)
  private val initial = NanoflowWidgetOwnerIdentity.initial(scope, "legacy-bytes-preserved")
  private fun id(n: Int) = "00000000-0000-4000-8000-" + n.toString().padStart(12, '0')
  private fun accepted(t: NanoflowWidgetOwnerTransition): NanoflowWidgetOwnerIdentityState {
    assertTrue(t.accepted, t.reason)
    return t.state
  }
  private fun selected(s: NanoflowWidgetOwnerIdentityState, owner: String, instance: String, n: Int, time: Long = 100): NanoflowWidgetOwnerIdentityState {
    val started = accepted(NanoflowWidgetOwnerIdentity.begin(s, id(n), time))
    return accepted(NanoflowWidgetOwnerIdentity.selectOwner(started, id(n), owner, null, id(n + 1), time + 1) { instance })
  }
  private fun committed(s: NanoflowWidgetOwnerIdentityState, time: Long = 103): NanoflowWidgetOwnerIdentityState {
    val pending = assertNotNull(s.pending)
    return accepted(NanoflowWidgetOwnerIdentity.commit(s, scope, pending.nonce, pending.ownerUserId!!, pending.instanceId!!, time))
  }

  @Test fun `A to B to A restores IA without generating a third instance`() {
    val boundA = committed(selected(initial, a, ia, 100))
    val pendingB = selected(boundA, b, ib, 110)
    assertEquals(a, pendingB.activeOwnerUserId)
    assertEquals(ia, pendingB.activeInstanceId)
    val boundB = committed(pendingB)
    val startA = accepted(NanoflowWidgetOwnerIdentity.begin(boundB, id(120), 200))
    val returnA = accepted(NanoflowWidgetOwnerIdentity.selectOwner(startA, id(120), a, ia, id(121), 201) { error("must reuse IA") })
    assertEquals(ia, returnA.pending!!.instanceId)
    assertEquals(b, returnA.activeOwnerUserId)
    val finalA = committed(returnA, 202)
    assertEquals(ia, finalA.activeInstanceId)
    assertEquals(listOf(ia, ib), finalA.instances.map { it.instanceId })
  }

  @Test fun `commit persists an activation id only when it matches the final nonce`() {
    val pending = selected(initial, a, ia, 100)
    val nonce = assertNotNull(pending.pending).nonce
    val mismatch = NanoflowWidgetOwnerIdentity.commit(pending, scope, nonce, a, ia, 103, id(999))
    assertFalse(mismatch.accepted)
    assertSame(pending, mismatch.state)

    val committed = accepted(NanoflowWidgetOwnerIdentity.commit(pending, scope, nonce, a, ia, 103, nonce))
    assertEquals(nonce, committed.lastCommitted?.activationId)
    assertNull(committed.pending?.activationId)
    val restored = assertNotNull(NanoflowWidgetOwnerIdentity.decode(NanoflowWidgetOwnerIdentity.encode(committed), scope))
    assertEquals(nonce, restored.lastCommitted?.activationId)
    assertNull(committed(selected(initial, a, ia, 110)).lastCommitted?.activationId)
  }

  @Test fun `selecting an owner does not commit active binding`() {
    val state = selected(initial, a, ia, 100)
    assertNull(state.activeOwnerUserId)
    assertFalse(state.instances.single().confirmed)
    assertEquals("legacy-bytes-preserved", state.legacyInstanceId)
  }

  @Test fun `process round trip retains pending UUID and all owner records`() {
    val state = selected(committed(selected(initial, a, ia, 100)), b, ib, 110)
    val restored = assertNotNull(NanoflowWidgetOwnerIdentity.decode(NanoflowWidgetOwnerIdentity.encode(state), scope))
    assertEquals(state, restored)
    val reused = accepted(NanoflowWidgetOwnerIdentity.begin(restored, restored.pending!!.nonce, 104))
    assertEquals(restored, reused)
    assertEquals(ib, reused.pending!!.instanceId)
  }

  @Test fun `expired attempt retry reuses candidate instead of generating new UUID`() {
    val state = selected(initial, a, ia, 100)
    val restarted = accepted(NanoflowWidgetOwnerIdentity.begin(state, id(110), 700_000))
    val retry = accepted(NanoflowWidgetOwnerIdentity.selectOwner(restarted, id(110), a, null, id(111), 700_001) { error("must reuse candidate") })
    assertEquals(ia, retry.pending!!.instanceId)
    assertEquals(state.pending, restarted.lastSuperseded)
  }

  @Test fun `owner context recovers historical client UUID but never guesses legacy ownership`() {
    val started = accepted(NanoflowWidgetOwnerIdentity.begin(initial, id(100), 100))
    val result = accepted(NanoflowWidgetOwnerIdentity.selectOwner(started, id(100), a, ia, id(101), 101) { error("history exists") })
    assertEquals(ia, result.pending!!.instanceId)
    assertEquals("legacy-bytes-preserved", result.legacyInstanceId)
    assertNull(result.activeOwnerUserId)
  }

  @Test fun `conflicting local and server instance IDs preserve original state`() {
    val known = committed(selected(initial, a, ia, 100))
    val started = accepted(NanoflowWidgetOwnerIdentity.begin(known, id(110), 200))
    val result = NanoflowWidgetOwnerIdentity.selectOwner(started, id(110), a, ib, id(111), 201)
    assertFalse(result.accepted)
    assertSame(started, result.state)
    assertEquals("owner-instance-conflict", result.reason)
  }

  @Test fun `different owners may not share the same instance UUID`() {
    val known = committed(selected(initial, a, ia, 100))
    val started = accepted(NanoflowWidgetOwnerIdentity.begin(known, id(110), 200))
    val result = NanoflowWidgetOwnerIdentity.selectOwner(started, id(110), b, ia, id(111), 201)
    assertFalse(result.accepted)
    assertEquals("cross-owner-instance-conflict", result.reason)
    assertSame(started, result.state)
  }

  @Test fun `wrong callback nonce owner instance or scope never replaces active binding`() {
    val boundA = committed(selected(initial, a, ia, 100))
    val pendingB = selected(boundA, b, ib, 110)
    val attempts = listOf(
      NanoflowWidgetOwnerIdentity.commit(pendingB, scope, id(999), b, ib, 103),
      NanoflowWidgetOwnerIdentity.commit(pendingB, scope, id(111), a, ib, 103),
      NanoflowWidgetOwnerIdentity.commit(pendingB, scope, id(111), b, ia, 103),
      NanoflowWidgetOwnerIdentity.commit(pendingB, scope.copy(hostInstanceId = "43"), id(111), b, ib, 103),
      NanoflowWidgetOwnerIdentity.commit(pendingB, scope.copy(deviceId = id(9)), id(111), b, ib, 103),
    )
    for (result in attempts) { assertFalse(result.accepted); assertSame(pendingB, result.state) }
  }

  @Test fun `callback at expiry or before issuance is rejected but one millisecond before expiry commits`() {
    val state = selected(initial, a, ia, 100)
    val attempt = state.pending!!
    for (now in listOf(attempt.issuedAtMs - 1, attempt.expiresAtMs, attempt.expiresAtMs + 1)) {
      val result = NanoflowWidgetOwnerIdentity.commit(state, scope, attempt.nonce, a, ia, now)
      assertFalse(result.accepted)
      assertSame(state, result.state)
    }
    assertTrue(NanoflowWidgetOwnerIdentity.commit(state, scope, attempt.nonce, a, ia, attempt.expiresAtMs - 1).accepted)
  }

  @Test fun `superseded owner context and prior successful callback cannot activate old owner`() {
    val boundA = committed(selected(initial, a, ia, 100))
    val pendingB = selected(boundA, b, ib, 110)
    val oldCallback = NanoflowWidgetOwnerIdentity.commit(pendingB, scope, id(101), a, ia, 103)
    assertFalse(oldCallback.accepted)
    assertSame(pendingB, oldCallback.state)
    val staleContext = NanoflowWidgetOwnerIdentity.selectOwner(pendingB, id(100), a, ia, id(200), 103)
    assertFalse(staleContext.accepted)
    assertSame(pendingB, staleContext.state)
  }

  @Test fun `context nonce cannot be reused as final nonce or committed again`() {
    val started = accepted(NanoflowWidgetOwnerIdentity.begin(initial, id(100), 100))
    assertFalse(NanoflowWidgetOwnerIdentity.selectOwner(started, id(100), a, ia, id(100), 101).accepted)
    val bound = committed(selected(initial, a, ia, 110))
    assertFalse(NanoflowWidgetOwnerIdentity.begin(bound, id(111), 200).accepted)
    assertFalse(NanoflowWidgetOwnerIdentity.commit(bound, scope, id(111), a, ia, 200).accepted)
  }

  @Test fun `malformed unsupported wrong scope and duplicate identity states fail closed without changing raw bytes`() {
    val state = committed(selected(initial, a, ia, 100))
    val raw = NanoflowWidgetOwnerIdentity.encode(state)
    val inputs = listOf(
      "{broken", raw.replace("\"version\":1", "\"version\":2"),
      raw.replace("\"instances\":[", "\"unrecognized\":true,\"instances\":["),
      NanoflowWidgetOwnerIdentity.encode(state).replace("\"confirmed\":true", "\"confirmed\":false"),
    )
    for (input in inputs) { val original = input; assertNull(NanoflowWidgetOwnerIdentity.decode(input, scope)); assertEquals(original, input) }
    assertNull(NanoflowWidgetOwnerIdentity.decode(raw, scope.copy(hostInstanceId = "43")))
    val duplicate = state.copy(instances = state.instances + state.instances.single())
    var failed = false
    try { NanoflowWidgetOwnerIdentity.encode(duplicate) } catch (_: IllegalArgumentException) { failed = true }
    assertTrue(failed)
  }

  @Test fun `invalid generated UUID and invalid owner hints never alter state`() {
    val started = accepted(NanoflowWidgetOwnerIdentity.begin(initial, id(100), 100))
    for (owner in listOf("", "owner-from-query", "../owner")) {
      val result = NanoflowWidgetOwnerIdentity.selectOwner(started, id(100), owner, null, id(101), 101) { ia }
      assertFalse(result.accepted); assertSame(started, result.state)
    }
    val invalidId = NanoflowWidgetOwnerIdentity.selectOwner(started, id(100), a, null, id(101), 101) { "not-a-uuid" }
    assertFalse(invalidId.accepted); assertSame(started, invalidId.state)
  }

  @Test fun `invalid time and future issuance do not normalize into live attempts`() {
    assertFalse(NanoflowWidgetOwnerIdentity.begin(initial, id(100), -1).accepted)
    assertFalse(NanoflowWidgetOwnerIdentity.begin(initial, id(100), Long.MAX_VALUE).accepted)
    val started = accepted(NanoflowWidgetOwnerIdentity.begin(initial, id(100), 100))
    assertFalse(NanoflowWidgetOwnerIdentity.selectOwner(started, id(100), a, ia, id(101), 99).accepted)
  }
}
