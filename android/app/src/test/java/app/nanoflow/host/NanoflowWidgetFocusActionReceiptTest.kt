package app.nanoflow.host

import kotlin.test.Test
import kotlin.test.assertEquals

class NanoflowWidgetFocusActionReceiptTest {
  @Test
  fun `current edge success receipt confirms without operation id`() {
    val body = """
      {"ok":true,"action":"complete-front","taskId":"task-1","mainTaskId":"task-2",
       "comboSelectIds":[],"backupIds":[],"updatedAt":"2026-12-17T00:00:00Z"}
    """.trimIndent()

    assertEquals(
      NanoflowWidgetFocusReplayDisposition.CONFIRMED,
      classifyWidgetFocusActionReceipt(
        statusCode = 200,
        body = body,
        expectedAction = "complete-front",
        expectedTaskId = "task-1",
        expectedOperationId = "op-1",
      ),
    )
  }

  @Test
  fun `malformed or mismatched 2xx receipt remains retryable`() {
    fun classify(body: String, action: String = "complete-front", taskId: String = "task-1") =
      classifyWidgetFocusActionReceipt(
        statusCode = 202,
        body = body,
        expectedAction = action,
        expectedTaskId = taskId,
        expectedOperationId = "op-1",
      )

    assertEquals(NanoflowWidgetFocusReplayDisposition.RETRY, classify(""))
    assertEquals(NanoflowWidgetFocusReplayDisposition.RETRY, classify("<html>ok</html>"))
    assertEquals(NanoflowWidgetFocusReplayDisposition.RETRY, classify("{}"))
    assertEquals(
      NanoflowWidgetFocusReplayDisposition.RETRY,
      classify("""{"ok":true,"action":"wait-front","taskId":"task-1"}"""),
    )
    assertEquals(
      NanoflowWidgetFocusReplayDisposition.RETRY,
      classify("""{"ok":true,"action":"complete-front","taskId":"task-2"}"""),
    )
  }

  @Test
  fun `optional operation id must match when supplied`() {
    val base = """{"ok":true,"action":"promote-secondary","taskId":"task-1","operationId":"%s"}"""
    assertEquals(
      NanoflowWidgetFocusReplayDisposition.CONFIRMED,
      classifyWidgetFocusActionReceipt(
        statusCode = 200,
        body = base.format("op-1"),
        expectedAction = "promote-secondary",
        expectedTaskId = "task-1",
        expectedOperationId = "op-1",
      ),
    )
    assertEquals(
      NanoflowWidgetFocusReplayDisposition.RETRY,
      classifyWidgetFocusActionReceipt(
        statusCode = 200,
        body = base.format("op-other"),
        expectedAction = "promote-secondary",
        expectedTaskId = "task-1",
        expectedOperationId = "op-1",
      ),
    )
  }

  @Test
  fun `wait receipt requires matching wait window and timestamp`() {
    fun classify(waitEndAt: String?, expectedWaitMinutes: Int = 15) {
      val waitField = if (waitEndAt == null) "" else ",\"waitEndAt\":\"$waitEndAt\""
      assertEquals(
        if (waitEndAt == "2026-12-17T00:15:00Z" && expectedWaitMinutes == 15) {
          NanoflowWidgetFocusReplayDisposition.CONFIRMED
        } else {
          NanoflowWidgetFocusReplayDisposition.RETRY
        },
        classifyWidgetFocusActionReceipt(
          statusCode = 200,
          body = """{"ok":true,"action":"wait-front","taskId":"task-1","updatedAt":"2026-12-17T00:00:00Z"$waitField}""",
          expectedAction = "wait-front",
          expectedTaskId = "task-1",
          expectedOperationId = "op-1",
          expectedWaitMinutes = expectedWaitMinutes,
        ),
      )
    }

    classify(null)
    classify("not-an-instant")
    classify("2026-12-17T00:15:00Z")
    classify("2026-12-17T00:15:00Z", expectedWaitMinutes = 30)
  }
  @Test
  fun `transient statuses retry and terminal client errors reject`() {
    listOf(408, 425, 429, 500, 503).forEach { status ->
      assertEquals(
        NanoflowWidgetFocusReplayDisposition.RETRY,
        classifyWidgetFocusActionReceipt(status, "{}", "complete-front", "task-1", "op-1"),
      )
    }
    listOf(400, 401, 403, 404, 409).forEach { status ->
      assertEquals(
        NanoflowWidgetFocusReplayDisposition.REJECTED,
        classifyWidgetFocusActionReceipt(
          status,
          """{"ok":false,"code":"REJECTED","operationId":"op-1"}""",
          "complete-front",
          "task-1",
          "op-1",
        ),
      )
    }
    assertEquals(
      NanoflowWidgetFocusReplayDisposition.RETRY,
      classifyWidgetFocusActionReceipt(
        409,
        """{"ok":false,"code":"REJECTED","operationId":"op-other"}""",
        "complete-front",
        "task-1",
        "op-1",
      ),
    )
  }
}