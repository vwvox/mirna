package app.mirna.dictation

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.min
import kotlin.math.sin

/** The pill's colours, the same as the Mac's dictation pill. */
private object PillColor {
  val surface = Color.rgb(47, 52, 49)
  val text = Color.rgb(245, 243, 236)
  val sage = Color.rgb(169, 184, 163)
  val muted = Color.rgb(201, 210, 196)
  val cloud = Color.rgb(227, 178, 60)
  val stroke = Color.argb(26, 255, 255, 255)
}

/** What the bubble shows. One at a time. */
sealed class BubbleState {
  object Hidden : BubbleState()

  object Idle : BubbleState()

  /** Shows cancel, the waveform, a clock and Done. */
  data class Listening(val startedAt: Long) : BubbleState()

  /** [label] appears after a moment, so a quick step never changes the pill. [cloud]: words are leaving the phone now. */
  data class Working(val label: String, val cloud: Boolean) : BubbleState()

  object Done : BubbleState()

  data class Notice(val title: String, val body: String?, val action: String?) : BubbleState()
}

interface BubbleActions {
  fun tap()

  /** Touch and hold the idle bubble: open the person's dictations. */
  fun longPress()

  fun cancel()

  fun finish()

  fun noticeAction()

  fun dismissNotice()
}

/**
 * Mirna's dictation bubble: a small round button that sits above the keyboard and turns into a
 * pill while listening. It's an accessibility overlay, so it never takes focus from the field
 * being typed in. Drag it anywhere; it remembers which side and how high.
 */
class Bubble(private val service: AccessibilityService, private val actions: BubbleActions) {
  private val handler = Handler(Looper.getMainLooper())
  private val windowManager = service.getSystemService(WindowManager::class.java)
  private val prefs = service.getSharedPreferences("mirna_dictation_bubble", Context.MODE_PRIVATE)
  private val root = FrameLayout(service)
  private val params =
    WindowManager.LayoutParams(
      WindowManager.LayoutParams.WRAP_CONTENT,
      WindowManager.LayoutParams.WRAP_CONTENT,
      WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
        WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
        WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
      PixelFormat.TRANSLUCENT,
    )
  private var attached = false
  private var waveform: Waveform? = null
  private var clock: TextView? = null
  private var label: TextView? = null
  private val pending = mutableListOf<Runnable>()

  var state: BubbleState = BubbleState.Hidden
    private set

  /** The top of the keyboard in screen pixels; the bubble sits just above it. */
  private var keyboardTop = 0
  private var right = prefs.getBoolean("right", true)
  private var lift = prefs.getInt("lift", 12)

  init {
    params.gravity = Gravity.TOP or Gravity.START
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
    }
    params.title = "Mirna dictation"
    root.setOnTouchListener(Touch())
    root.clipChildren = false
    root.clipToPadding = false
    // Room for the shadow inside the overlay window.
    val pad = dpi(6f)
    root.setPadding(pad, pad, pad, pad)
  }

  fun setKeyboardTop(top: Int) {
    if (top <= 0 || top == keyboardTop) return
    keyboardTop = top
    place()
  }

  fun show(next: BubbleState) {
    if (next == state && next !is BubbleState.Listening) return
    state = next
    pending.forEach(handler::removeCallbacks)
    pending.clear()
    if (next is BubbleState.Hidden) {
      detach()
      return
    }
    build(next)
    attach()
    place()
  }

  fun level(value: Float) {
    waveform?.level = value
  }

  fun release() {
    pending.forEach(handler::removeCallbacks)
    detach()
  }

  private fun later(ms: Long, block: () -> Unit) {
    val runnable = Runnable(block)
    pending.add(runnable)
    handler.postDelayed(runnable, ms)
  }

  private fun dp(value: Float) =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, service.resources.displayMetrics)

  private fun dpi(value: Float) = dp(value).toInt()

  private fun pillBackground(radius: Float) =
    GradientDrawable().apply {
      setColor(PillColor.surface)
      cornerRadius = radius
      setStroke(maxOf(1, dpi(0.5f)), PillColor.stroke)
    }

  private fun icon(res: Int, tint: Int, size: Float): ImageView =
    ImageView(service).apply {
      setImageResource(res)
      setColorFilter(tint)
      layoutParams = LinearLayout.LayoutParams(dpi(size), dpi(size))
    }

  private fun circleButton(res: Int, description: String, onClick: () -> Unit): FrameLayout =
    FrameLayout(service).apply {
      layoutParams = LinearLayout.LayoutParams(dpi(36f), dpi(36f))
      background =
        GradientDrawable().apply {
          shape = GradientDrawable.OVAL
          setColor(Color.argb(26, 255, 255, 255))
        }
      contentDescription = description
      isClickable = true
      setOnClickListener { onClick() }
      addView(
        ImageView(service).apply {
          setImageResource(res)
          setColorFilter(PillColor.text)
        },
        FrameLayout.LayoutParams(dpi(16f), dpi(16f), Gravity.CENTER),
      )
    }

  private fun text(value: String, size: Float, color: Int, bold: Boolean = false) =
    TextView(service).apply {
      text = value
      setTextColor(color)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
      if (bold) typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
    }

  private fun build(next: BubbleState) {
    root.removeAllViews()
    waveform = null
    clock = null
    label = null
    when (next) {
      BubbleState.Hidden -> {}
      BubbleState.Idle -> {
        val size = dpi(44f)
        val bubble =
          FrameLayout(service).apply {
            background =
              GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(PillColor.surface)
                setStroke(maxOf(1, dpi(0.5f)), PillColor.stroke)
              }
            alpha = 0.94f
            contentDescription = "Dictate. Tap to start; touch and hold to see your dictations."
            // The same bars that move while listening, at rest: the bubble is the recorder.
            addView(Waveform(service, resting = true), FrameLayout.LayoutParams(dpi(28f), dpi(24f), Gravity.CENTER))
          }
        root.addView(bubble, FrameLayout.LayoutParams(size, size))
      }
      is BubbleState.Listening -> {
        val row = pillRow(4f)
        row.addView(circleButton(R.drawable.mirna_dictation_close, "Cancel dictation") { actions.cancel() })
        val wave = Waveform(service)
        waveform = wave
        row.addView(wave, gap(row, LinearLayout.LayoutParams(dpi(44f), dpi(24f))))
        val time = text("0:00", 13f, PillColor.sage)
        clock = time
        row.addView(time, gap(row))
        tick(next.startedAt)
        val done =
          text("Done", 13f, PillColor.surface, bold = true).apply {
            gravity = Gravity.CENTER
            setPadding(dpi(14f), 0, dpi(14f), 0)
            background =
              GradientDrawable().apply {
                setColor(PillColor.text)
                cornerRadius = dp(18f)
              }
            isClickable = true
            contentDescription = "Finish dictation"
            setOnClickListener { actions.finish() }
          }
        row.addView(done, gap(row, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dpi(36f))))
        root.addView(row)
      }
      is BubbleState.Working -> {
        val row = pillRow(16f)
        if (next.cloud) row.addView(icon(R.drawable.mirna_dictation_cloud, PillColor.cloud, 15f))
        val words = text(next.label, 13f, PillColor.text).apply { visibility = View.GONE }
        label = words
        row.addView(words, gap(row))
        row.addView(Dots(service), gap(row, LinearLayout.LayoutParams(dpi(26f), dpi(12f))))
        root.addView(row)
        // A quick step never changes the pill; a slow one says who has the words.
        later(400) {
          label?.visibility = View.VISIBLE
          place()
        }
      }
      BubbleState.Done -> {
        val row = pillRow(12f)
        row.minimumWidth = dpi(44f)
        row.addView(icon(R.drawable.mirna_dictation_check, PillColor.sage, 20f))
        root.addView(row)
      }
      is BubbleState.Notice -> {
        val card =
          LinearLayout(service).apply {
            orientation = LinearLayout.VERTICAL
            background = pillBackground(dp(16f))
            setPadding(dpi(14f), dpi(10f), dpi(8f), dpi(12f))
            isClickable = true
            setOnClickListener { if (next.action != null) actions.noticeAction() else actions.dismissNotice() }
          }
        val head = LinearLayout(service).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        val title = text(next.title, 14f, PillColor.text, bold = true).apply { maxLines = 2 }
        head.addView(title, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        head.addView(circleButton(R.drawable.mirna_dictation_close, "Dismiss") { actions.dismissNotice() }.apply {
          layoutParams = LinearLayout.LayoutParams(dpi(30f), dpi(30f)).apply { marginStart = dpi(8f) }
        })
        card.addView(head)
        next.body?.let {
          card.addView(text(it, 13f, PillColor.muted).apply { maxLines = 3; setPadding(0, dpi(2f), dpi(6f), 0) })
        }
        next.action?.let {
          val button =
            text(it, 13f, PillColor.surface, bold = true).apply {
              gravity = Gravity.CENTER
              setPadding(dpi(14f), 0, dpi(14f), 0)
              background = GradientDrawable().apply { setColor(PillColor.text); cornerRadius = dp(16f) }
              isClickable = true
              setOnClickListener { actions.noticeAction() }
            }
          card.addView(
            button,
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dpi(32f)).apply { topMargin = dpi(8f) },
          )
        }
        val width = min(dpi(320f), service.resources.displayMetrics.widthPixels - dpi(24f))
        root.addView(card, FrameLayout.LayoutParams(width, FrameLayout.LayoutParams.WRAP_CONTENT))
      }
    }
  }

  private fun raise(view: View) {
    view.elevation = dp(4f)
  }

  private fun pillRow(paddingDp: Float) =
    LinearLayout(service).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      background = pillBackground(dp(22f))
      setPadding(dpi(paddingDp), 0, dpi(paddingDp), 0)
      minimumHeight = dpi(44f)
      layoutParams = FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, dpi(44f))
    }

  private fun gap(
    row: LinearLayout,
    lp: LinearLayout.LayoutParams? = null,
  ): LinearLayout.LayoutParams {
    val params = lp ?: LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
    if (row.childCount > 0) params.marginStart = dpi(9f)
    return params
  }

  private fun tick(startedAt: Long) {
    val seconds = ((SystemClock.elapsedRealtime() - startedAt) / 1000).coerceAtLeast(0)
    clock?.text = String.format("%d:%02d", seconds / 60, seconds % 60)
    if (clock != null) later(1000) { tick(startedAt) }
  }

  private fun attach() {
    if (attached) return
    try {
      windowManager.addView(root, params)
      attached = true
    } catch (error: Throwable) {
      android.util.Log.w("MirnaDictation", "bubble could not be shown", error)
    }
  }

  private fun detach() {
    if (!attached) return
    try {
      windowManager.removeViewImmediate(root)
    } catch (_: Throwable) {}
    attached = false
  }

  /** Sits on its side, [lift] dp above the keyboard; a wide pill or card stays on screen. */
  private fun place() {
    if (!attached) return
    val metrics = service.resources.displayMetrics
    root.measure(
      View.MeasureSpec.makeMeasureSpec(metrics.widthPixels, View.MeasureSpec.AT_MOST),
      View.MeasureSpec.makeMeasureSpec(metrics.heightPixels, View.MeasureSpec.AT_MOST),
    )
    val width = root.measuredWidth
    val height = root.measuredHeight
    for (i in 0 until root.childCount) raise(root.getChildAt(i))
    val margin = dpi(4f)
    val top = if (keyboardTop > 0) keyboardTop else metrics.heightPixels - dpi(320f)
    params.x = if (right) metrics.widthPixels - width - margin else margin
    params.x = params.x.coerceIn(0, maxOf(0, metrics.widthPixels - width))
    params.y = (top - height - dpi(lift.toFloat())).coerceIn(dpi(24f), maxOf(dpi(24f), metrics.heightPixels - height))
    try {
      windowManager.updateViewLayout(root, params)
    } catch (_: Throwable) {}
  }

  private fun haptic(kind: Int) {
    if (DictationStore.load(service).haptics) root.performHapticFeedback(kind)
  }

  fun hapticStart() = haptic(HapticFeedbackConstants.VIRTUAL_KEY)

  fun hapticStop() =
    haptic(if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.VIRTUAL_KEY)

  /** Tap to start or stop; touch and hold for the dictations; drag to move (only while idle). */
  private inner class Touch : View.OnTouchListener {
    private val slop = ViewConfiguration.get(service).scaledTouchSlop
    private var downX = 0f
    private var downY = 0f
    private var startX = 0
    private var startY = 0
    private var dragging = false
    private var pressed = false
    private var press: Runnable? = null

    override fun onTouch(view: View, event: MotionEvent): Boolean {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          downX = event.rawX
          downY = event.rawY
          startX = params.x
          startY = params.y
          dragging = false
          pressed = false
          if (state == BubbleState.Idle) {
            val runnable = Runnable {
              pressed = true
              haptic(HapticFeedbackConstants.LONG_PRESS)
              actions.longPress()
            }
            press = runnable
            handler.postDelayed(runnable, ViewConfiguration.getLongPressTimeout().toLong())
          }
          return true
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = event.rawX - downX
          val dy = event.rawY - downY
          if (!dragging && !pressed && state == BubbleState.Idle && hypot(dx, dy) > slop) {
            dragging = true
            press?.let(handler::removeCallbacks)
          }
          if (dragging) {
            params.x = (startX + dx).toInt()
            params.y = (startY + dy).toInt()
            try {
              windowManager.updateViewLayout(root, params)
            } catch (_: Throwable) {}
          }
          return true
        }
        MotionEvent.ACTION_UP,
        MotionEvent.ACTION_CANCEL -> {
          press?.let(handler::removeCallbacks)
          press = null
          when {
            pressed -> {}
            dragging -> settle()
            event.actionMasked == MotionEvent.ACTION_UP &&
              abs(event.rawX - downX) <= slop &&
              abs(event.rawY - downY) <= slop -> actions.tap()
          }
          pressed = false
          dragging = false
          return true
        }
      }
      return false
    }

    private fun settle() {
      val metrics = service.resources.displayMetrics
      right = params.x + root.width / 2 > metrics.widthPixels / 2
      val top = if (keyboardTop > 0) keyboardTop else metrics.heightPixels - dpi(320f)
      val above = top - (params.y + root.height)
      lift = (above / metrics.density).toInt().coerceIn(0, 400)
      prefs.edit().putBoolean("right", right).putInt("lift", lift).apply()
      place()
    }
  }
}

/**
 * Nine bars that follow the voice; flat when nothing is heard. Same shape as the Mac's. [resting]
 * draws five still bars in the shape of a voice instead: the idle bubble.
 */
private class Waveform(context: Context, private val resting: Boolean = false) : View(context) {
  private val weights =
    if (resting) floatArrayOf(0.4f, 0.75f, 1f, 0.6f, 0.35f)
    else floatArrayOf(0.35f, 0.6f, 0.85f, 0.7f, 1f, 0.75f, 0.9f, 0.55f, 0.3f)
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = PillColor.text }
  private val rect = RectF()
  @Volatile var level = 0f
  private var smoothed = 0f

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    smoothed += (level - smoothed) * 0.35f
    val density = resources.displayMetrics.density
    val bar = 3 * density
    val space = (if (resting) 2.5f else 2f) * density
    val total = weights.size * bar + (weights.size - 1) * space
    var x = (width - total) / 2
    val time = SystemClock.elapsedRealtime() / 1000.0
    for (i in weights.indices) {
      val h =
        if (resting) {
          (5 + 13 * weights[i]) * density
        } else {
          val wobble = 0.65 + 0.35 * sin(time * 9 + i * 1.7)
          val value = min(1f, smoothed * 1.6f) * weights[i] * wobble.toFloat()
          (4 + 15 * value) * density
        }
      val top = (height - h) / 2
      rect.set(x, top, x + bar, top + h)
      canvas.drawRoundRect(rect, bar / 2, bar / 2, paint)
      x += bar + space
    }
    if (!resting) postInvalidateOnAnimation()
  }
}

/** Three dots breathing while the words are on their way. */
private class Dots(context: Context) : View(context) {
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = PillColor.text }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val density = resources.displayMetrics.density
    val size = 5 * density
    val total = size * 3 + size * 2
    var x = (width - total) / 2 + size / 2
    val time = SystemClock.elapsedRealtime() / 1000.0
    for (i in 0 until 3) {
      paint.alpha = ((0.25 + 0.75 * (0.5 + 0.5 * sin(time * 7 - i * 1.1))) * 255).toInt()
      canvas.drawCircle(x, height / 2f, size / 2, paint)
      x += size * 2
    }
    postInvalidateOnAnimation()
  }
}
