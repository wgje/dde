package app.nanoflow.host

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class NanoflowWidgetFocusScopeTest {
  @Test
  fun `focus session pages require ordered rows and a verified continuation`() {
    val first = "11111111-1111-4111-8111-111111111111"
    val second = "22222222-2222-4222-8222-222222222222"
    fun row(id: String) =
      """{"id":"$id","startedAt":"2026-12-25T00:00:00Z","updatedAt":"2026-12-25T01:00:00Z"}"""
    fun page(vararg rows: String, cursor: String = "null") =
      """{"focusSessionList":{"sessions":[${rows.joinToString(",")}],"nextAfter":$cursor}}"""

    assertEquals(second, decodeFocusSessionPage(Json, page(row(second)), first)?.sessions?.single()?.id)
    assertNull(decodeFocusSessionPage(Json, page(row(first), row(second)), first))
    assertNull(decodeFocusSessionPage(Json, page(row(second), row(second)), first))
    assertNull(decodeFocusSessionPage(Json, page(row(second), row(first)), null))
    assertNull(decodeFocusSessionPage(Json, page(row(second), cursor = "\"$second\""), first))
    assertNull(decodeFocusSessionPage(Json, """{"trustState":"verified"}""", null))
    assertNull(buildFocusSessionPageRequest(first, 7, "not-a-cursor"))
  }

  @Test
  fun `cloud session selection supersedes old and legacy cached scopes`() {
    val summary = WidgetSummaryResponse(
      sourceState = "cloud-confirmed",
      focus = WidgetFocusSummary(focusSessionId = "new-session"),
    )

    assertTrue(summary.supersedesFocusScope("old-session"))
    assertTrue(summary.supersedesFocusScope(null))
    assertFalse(summary.supersedesFocusScope("new-session"))
  }

  @Test
  fun `authoritative no selection supersedes cached focus while transient errors do not`() {
    val summary = WidgetSummaryResponse(sourceState = "cloud-confirmed")

    assertTrue(summary.copy(warnings = listOf("no-focus-session")).supersedesFocusScope("old-session"))
    assertTrue(summary.copy(degradedReasons = listOf("ambiguous-active-session")).supersedesFocusScope("old-session"))
    assertTrue(summary.copy(degradedReasons = listOf("selected-focus-session-unavailable")).supersedesFocusScope("old-session"))
    assertFalse(summary.supersedesFocusScope("old-session"))
    assertFalse(summary.copy(code = "RATE_LIMITED", warnings = listOf("no-focus-session")).supersedesFocusScope("old-session"))
    assertFalse(summary.copy(sourceState = "cache-only", warnings = listOf("no-focus-session")).supersedesFocusScope("old-session"))
  }

  @Test
  fun `fresh Focus hints select a canonical session and only confirmed scopes outlive the hint`() {
    val before = "11111111-1111-4111-8111-111111111111"
    val after = "22222222-2222-4222-8222-222222222222"
    val summary = WidgetSummaryResponse(focus = WidgetFocusSummary(active = true, focusSessionId = before))
    val hint = NanoflowWidgetFocusHint(true, after, 1, "event", "device", 1)
    val pending = NanoflowStoredFocusHint(hint, projectable = true, ambiguous = false, issuedAtMs = 1_000)
    assertEquals(after, requestedWidgetFocusSession(summary, pending, 1_001))
    assertNull(requestedWidgetFocusSession(summary, pending, 31_001))
    assertNull(requestedWidgetFocusSession(summary, pending.copy(ambiguous = true), 1_001))
    assertNull(requestedWidgetFocusSession(summary, pending.copy(hint = hint.copy(sessionId = "1-1-1-1-1")), 1_001))
    assertNull(requestedWidgetFocusSession(summary, pending.copy(projectable = false), 1_001))

    val confirmed = summary.copy(focus = summary.focus.copy(focusSessionId = after))
    assertEquals(after, requestedWidgetFocusSession(confirmed, pending.copy(projectable = false), 31_001))
    val closing = pending.copy(hint = hint.copy(active = false))
    assertEquals(before, requestedWidgetFocusSession(summary, closing, 1_001))
    assertNull(requestedWidgetFocusSession(null, closing, 1_001))
    assertNull(requestedWidgetFocusSession(summary, closing.copy(projectable = false), 1_001))
  }

  @Test
  fun `a scoped request accepts its own summary or an attributable absence`() {
    val target = "11111111-1111-4111-8111-111111111111"
    val other = "22222222-2222-4222-8222-222222222222"
    val summary = WidgetSummaryResponse(sourceState = "cloud-confirmed", focus = WidgetFocusSummary(focusSessionId = target))
    assertTrue(summary.matchesWidgetFocusRequest(target))
    assertFalse(summary.matchesWidgetFocusRequest(other))
    assertFalse(summary.copy(degradedReasons = listOf("summary-version-regressed")).matchesWidgetFocusRequest(target))
    val missing = WidgetSummaryResponse(
      sourceState = "cloud-confirmed",
      degradedReasons = listOf("selected-focus-session-unavailable"),
    )
    assertTrue(missing.matchesWidgetFocusRequest(target))
    val legacyMissing = missing.copy(degradedReasons = emptyList(), warnings = listOf("no-focus-session"))
    assertTrue(legacyMissing.matchesWidgetFocusRequest(target))
    assertFalse(legacyMissing.copy(degradedReasons = listOf("focus-lifecycle-mismatch")).matchesWidgetFocusRequest(target))
    assertFalse(missing.copy(sourceState = "cache-only").matchesWidgetFocusRequest(target))
    assertFalse(missing.copy(degradedReasons = listOf("ambiguous-active-session")).matchesWidgetFocusRequest(target))
  }


  @Test
  fun `summary wire format omits an old scope cursor and preserves an unscoped request`() {
    val previous = "11111111-1111-4111-8111-111111111111"
    val next = "22222222-2222-4222-8222-222222222222"
    val cached = WidgetSummaryResponse(summaryVersion = "last-version", focus = WidgetFocusSummary(focusSessionId = previous))
    fun request(session: String?) = Json.parseToJsonElement(
      buildSummaryRequestBody(Json, cached, "instance-id", "7", session),
    ).jsonObject

    assertFalse("focusSessionId" in request(null))
    assertEquals("last-version", request(null)["lastKnownSummaryVersion"]?.jsonPrimitive?.content)
    assertEquals(next, request(next)["focusSessionId"]?.jsonPrimitive?.content)
    assertFalse("lastKnownSummaryVersion" in request(next))
    assertEquals("last-version", request(previous)["lastKnownSummaryVersion"]?.jsonPrimitive?.content)
  }

  @Test
  fun `summary wire format carries a pending push token without emitting blanks`() {
    fun request(pushToken: String?) = Json.parseToJsonElement(
      buildSummaryRequestBody(
        Json,
        cachedSummary = null,
        instanceId = "instance-id",
        hostInstanceId = "7",
        focusSessionId = null,
        pushToken = pushToken,
      ),
    ).jsonObject

    assertFalse("pushToken" in request(null))
    assertFalse("pushToken" in request("   "))
    assertEquals("synthetic-push-token", request(" synthetic-push-token ")["pushToken"]?.jsonPrimitive?.content)
  }

}
