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
import android.widget.TextView
import androidx.test.core.app.ApplicationProvider
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.math.roundToInt
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NanoflowWidgetGateLayoutTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  private fun inflateGate(width: Int, height: Int, count: Int = 1, populated: Boolean = false): ViewGroup {
    // Exercise the RemoteViews inflater whitelist, not an ordinary Activity inflater.
    val host = FrameLayout(context)
    val root = RemoteViews(context.packageName, R.layout.nano_widget_large_gate).apply(context, host) as ViewGroup
    root.findViewById<ListView>(R.id.nano_widget_content_list).adapter = object : BaseAdapter() {
      override fun getCount() = count
      override fun getItem(position: Int): Any = position
      override fun getItemId(position: Int) = position.toLong()
      override fun getView(position: Int, recycled: View?, parent: ViewGroup?): View =
        LayoutInflater.from(context).inflate(R.layout.nano_widget_gate_card_item, parent, false).also { item ->
          if (populated) {
            item.findViewById<TextView>(R.id.nano_widget_gate_card_title).text = "A task with a title that wraps in the medium widget"
            item.findViewById<TextView>(R.id.nano_widget_gate_card_created).text = "12-30"
            item.findViewById<TextView>(R.id.nano_widget_gate_card_read_at).text = "5 分钟前"
          }
        }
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
  fun `minimum medium widget fits the Gate card and keeps its actions in bounds`() {
    val density = context.resources.displayMetrics.density
    val root = inflateGate((220 * density).roundToInt(), (120 * density).roundToInt(), populated = true)
    val list = root.findViewById<ListView>(R.id.nano_widget_content_list)
    val card = list.getChildAt(0)
    val actions = root.findViewById<View>(R.id.nano_widget_gate_actions_list)
    val header = root.findViewById<View>(R.id.nano_widget_header)
    val frame = root.findViewById<View>(R.id.nano_widget_gate_content_frame)
    val title = card.findViewById<TextView>(R.id.nano_widget_gate_card_title)
    val meta = card.findViewById<View>(R.id.nano_widget_gate_card_meta_row)
    assertTrue(card.height <= list.height, "Gate card height=${card.height}; viewport=${list.height}; " +
      "density=$density host=${root.width}x${root.height} header=${header.height} frame=${frame.height} " +
      "actions=${actions.height} title=${title.width}x${title.height} lines=${title.lineCount} meta=${meta.height}")
    val actionsRect = Rect(0, 0, actions.width, actions.height)
    root.offsetDescendantRectToMyCoords(actions, actionsRect)
    assertTrue(actions.height >= (30 * density).roundToInt() && actionsRect.bottom <= root.height)
  }

  @Test
  fun `empty content list leaves root fallback available`() {
    val root = inflateGate(600, 400, 0)
    val list = root.findViewById<ListView>(R.id.nano_widget_content_list)
    assertEquals(0, list.height)
  }
}
