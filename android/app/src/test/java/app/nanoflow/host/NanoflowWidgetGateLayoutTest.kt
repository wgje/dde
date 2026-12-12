package app.nanoflow.host

import android.content.Context
import android.graphics.Rect
import android.view.LayoutInflater
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.BaseAdapter
import android.widget.FrameLayout
import android.widget.ListView
import android.widget.RemoteViews
import androidx.test.core.app.ApplicationProvider
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetGateLayoutTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  private fun inflateGate(width: Int, height: Int, count: Int = 1): ViewGroup {
    // Exercise the RemoteViews inflater whitelist, not an ordinary Activity inflater.
    val host = FrameLayout(context)
    val root = RemoteViews(context.packageName, R.layout.nano_widget_large_gate).apply(context, host) as ViewGroup
    root.findViewById<ListView>(R.id.nano_widget_content_list).adapter = object : BaseAdapter() {
      override fun getCount() = count
      override fun getItem(position: Int): Any = position
      override fun getItemId(position: Int) = position.toLong()
      override fun getView(position: Int, recycled: View?, parent: ViewGroup?): View =
        LayoutInflater.from(context).inflate(R.layout.nano_widget_gate_card_item, parent, false)
    }
    root.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
    root.layout(0, 0, width, height)
    return root
  }

  @Test
  fun `remote views supported gate layout leaves unused body outside collection`() {
    val root = inflateGate(600, 400)
    val list = root.findViewById<ListView>(R.id.nano_widget_content_list)
    val frame = root.findViewById<FrameLayout>(R.id.nano_widget_gate_content_frame)
    assertTrue(list.height > 0)
    assertEquals(list.getChildAt(0).height, list.height)
    assertTrue(frame.height > list.height)
  }

  @Test
  fun `blank body touch reaches explicitly bound body in root coordinates`() {
    val root = inflateGate(600, 400)
    val list = root.findViewById<ListView>(R.id.nano_widget_content_list)
    val frame = root.findViewById<FrameLayout>(R.id.nano_widget_gate_content_frame)
    val listRect = Rect(0, 0, list.width, list.height)
    val frameRect = Rect(0, 0, frame.width, frame.height)
    root.offsetDescendantRectToMyCoords(list, listRect)
    root.offsetDescendantRectToMyCoords(frame, frameRect)
    assertTrue(frameRect.bottom > listRect.bottom)
    var rootUps = 0
    frame.setOnTouchListener { _, event ->
      if (event.action == MotionEvent.ACTION_UP) rootUps++
      true
    }
    val x = frameRect.centerX().toFloat()
    val y = (listRect.bottom + frameRect.bottom) / 2f
    val down = MotionEvent.obtain(0, 0, MotionEvent.ACTION_DOWN, x, y, 0)
    val up = MotionEvent.obtain(0, 30, MotionEvent.ACTION_UP, x, y, 0)
    root.dispatchTouchEvent(down)
    root.dispatchTouchEvent(up)
    down.recycle(); up.recycle()
    org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
    assertEquals(1, rootUps)
  }

  @Test
  fun `short and tall widgets keep collections bounded and actions visible`() {
    for (height in listOf(140, 400)) {
      val root = inflateGate(400, height)
      val list = root.findViewById<ListView>(R.id.nano_widget_content_list)
      val frame = root.findViewById<FrameLayout>(R.id.nano_widget_gate_content_frame)
      val actions = root.findViewById<View>(R.id.nano_widget_gate_actions_list)
      assertTrue(list.height <= frame.height)
      assertTrue(actions.height > 0)
      assertTrue(actions.bottom <= root.height)
    }
  }

  @Test
  fun `empty content list leaves root fallback available`() {
    val root = inflateGate(600, 400, 0)
    val list = root.findViewById<ListView>(R.id.nano_widget_content_list)
    assertEquals(0, list.height)
  }
}
