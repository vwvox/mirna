package app.mirna.dictation

import android.accessibilityservice.AccessibilityService
import android.content.ComponentName
import android.content.Context
import android.content.res.Configuration
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityWindowInfo

/**
 * Watches for a text field with the keyboard open and shows the dictation bubble above it. It
 * reads only which field has focus and, when a dictation starts and ends, that field's text, so
 * the words land in the right place with the right spacing.
 */
class DictationService : AccessibilityService() {
  private val handler = Handler(Looper.getMainLooper())
  private var controller: DictationController? = null
  private val refresher = Runnable { refresh() }
  private var lookAgain = 0
  private val configChanged: () -> Unit = { handler.post { refresh() } }

  override fun onServiceConnected() {
    super.onServiceConnected()
    DictationLog.init(this)
    controller = DictationController(this)
    DictationStore.addListener(configChanged)
    running = true
    DictationLog.event("dictation_service_connected", mapOf("rules" to DictationCore.available))
    refresh()
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    if (
      event != null &&
        (event.eventType == AccessibilityEvent.TYPE_VIEW_FOCUSED ||
          event.eventType == AccessibilityEvent.TYPE_VIEW_TEXT_SELECTION_CHANGED)
    ) {
      event.source?.takeIf { it.isEditable }?.let { FieldWriter.lastFocused = it }
    }
    lookAgain = 0
    handler.removeCallbacks(refresher)
    handler.postDelayed(refresher, 120)
  }

  override fun onInterrupt() {}

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    handler.postDelayed(refresher, 300)
  }

  override fun onDestroy() {
    teardown()
    super.onDestroy()
  }

  override fun onUnbind(intent: android.content.Intent?): Boolean {
    teardown()
    return super.onUnbind(intent)
  }

  private fun teardown() {
    running = false
    handler.removeCallbacksAndMessages(null)
    DictationStore.removeListener(configChanged)
    controller?.release()
    controller = null
  }

  /** Shows the bubble when a text field is focused with the keyboard up, and hides it otherwise. */
  fun refresh() {
    val controller = controller ?: return
    val config = DictationStore.load(this)
    val keyboard = if (config.bubble) keyboardTop() else null
    val field = if (keyboard != null) FieldWriter.focusedEditable(this) else null
    if (android.util.Log.isLoggable("MirnaDictation", android.util.Log.DEBUG)) {
      val focus = try { findFocus(android.view.accessibility.AccessibilityNodeInfo.FOCUS_INPUT) } catch (_: Throwable) { null }
      android.util.Log.d(
        "MirnaDictation",
        "refresh keyboard=$keyboard field=${field != null} focus=${focus?.className}/${focus?.isEditable}/${focus?.isFocused} last=${FieldWriter.lastFocused?.className}",
      )
    }
    // Android's view of a field that just took focus can lag the keyboard by a moment.
    if (keyboard != null && field == null && lookAgain < 4) {
      lookAgain += 1
      handler.postDelayed(refresher, 200L * lookAgain)
    } else if (field != null || keyboard == null) {
      lookAgain = 0
    }
    controller.present(if (field != null) keyboard else null)
  }

  private fun keyboardTop(): Int? {
    val ime =
      try {
        windows.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }
      } catch (_: Throwable) {
        null
      } ?: return null
    val rect = Rect()
    ime.getBoundsInScreen(rect)
    // A keyboard folded down to a thin bar (a hardware keyboard's toolbar) isn't one to sit above.
    if (rect.height() < 80 * resources.displayMetrics.density) return null
    return rect.top
  }

  companion object {
    @Volatile var running = false
      private set

    fun component(context: Context) = ComponentName(context, DictationService::class.java)

    /** Whether the person turned Mirna dictation on in Android's accessibility settings. */
    fun enabled(context: Context): Boolean {
      val enabled =
        Settings.Secure.getString(context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
      val mine = component(context)
      return enabled.split(':').any { ComponentName.unflattenFromString(it) == mine }
    }
  }
}
