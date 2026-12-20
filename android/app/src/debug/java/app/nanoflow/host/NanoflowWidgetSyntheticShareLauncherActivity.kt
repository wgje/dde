package app.nanoflow.host

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

/**
 * Debug-only launcher for the offline synthetic share acceptance (PR #133).
 *
 * `adb shell am start -n <synthetic-package>/app.nanoflow.host.NanoflowWidgetSyntheticShareLauncherActivity`
 * seeds the synthetic binding/evidence and then opens [NanoflowWidgetEvidenceShareActivity].
 * Pass `--ez clear true` to only clear the synthetic binding.
 */
class NanoflowWidgetSyntheticShareLauncherActivity : ComponentActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (packageName != SYNTHETIC_PACKAGE) {
      finish()
      return
    }
    val clearOnly = intent.getBooleanExtra(EXTRA_CLEAR, false)
    lifecycleScope.launch {
      try {
        if (clearOnly) {
          NanoflowWidgetSyntheticFixture.clear(applicationContext)
        } else if (NanoflowWidgetSyntheticFixture.seed(applicationContext)) {
          startActivity(Intent(this@NanoflowWidgetSyntheticShareLauncherActivity, NanoflowWidgetEvidenceShareActivity::class.java))
        }
      } finally {
        finish()
      }
    }
  }

  companion object {
    const val SYNTHETIC_PACKAGE = "app.nanoflow.twa.synthetic"
    const val EXTRA_CLEAR = "clear"
  }
}