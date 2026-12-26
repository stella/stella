package app.stll.keyboarddictation

import android.animation.ValueAnimator
import android.content.Context
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin

class DictationMeterModule : Module() {
  override fun definition() =
    ModuleDefinition {
      Name("DictationMeter")
      View(DictationMeterView::class) {
        Prop("level") { view: DictationMeterView, level: Double ->
          view.update(level)
        }
      }
    }
}

// The numbers are the proportions and timing of the drawing.
@Suppress("MagicNumber")
class DictationMeterView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val history = FloatArray(16)
  private val sampleMs = 32L

  // Allow for one unchanged reading from the app's 250 ms recorder poll.
  private val holdMs = 500L
  private var lastSample = 0L
  private var lastUpdate = 0L
  private var level = 0f

  init {
    setWillNotDraw(false)
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  fun update(value: Double) {
    val next = if (value.isFinite()) value.coerceIn(0.0, 1.0).toFloat() else 0f
    if (next == 0f && level == 0f) return
    level = next
    lastUpdate = SystemClock.uptimeMillis()
    invalidate()
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    history.fill(0f)
    lastSample = 0L
    level = 0f
  }

  private fun motionEnabled(): Boolean =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      ValueAnimator.areAnimatorsEnabled()
    } else {
      Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) > 0f
    }

  // One frame is drawn in one pass.
  @Suppress("CyclomaticComplexMethod")
  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    if (width == 0 || height == 0) return
    val now = SystemClock.uptimeMillis()
    val motion = motionEnabled()
    // Sample by elapsed time so a high-refresh display doesn't shorten the trails.
    if (!motion || now - lastSample >= history.size * sampleMs) {
      history.fill(0f)
      lastSample = now
    }
    if (motion) {
      while (now - lastSample >= sampleMs) {
        history.copyInto(history, 1, 0, history.lastIndex)
        lastSample += sampleMs
      }
      history[0] = if (now - lastUpdate < holdMs) level else 0f
    }
    val active = motion && history.any { it > 0f }
    val density = resources.displayMetrics.density
    val pitch = 2.7f * density
    val radius = 0.825f * density
    val mid = height * 0.5f
    val extent = minOf(5f * pitch, mid * 0.85f)
    val edge = minOf(width * 0.45f, 24f * density)
    val dark =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    paint.color = if (dark) Color.WHITE else Color.BLACK
    val glow = if (motion) history[0] else level
    val phase = (now % 1000L) * 2.0 * PI / 1000.0
    var x = radius
    while (x <= width - radius) {
      val fade = minOf(x, width - x, edge) / edge
      paint.alpha = ((102f + 153f * glow) * fade).toInt()
      if (active) {
        val fraction = x / width
        val delay = abs(2f * fraction - 1f) * (history.size - 2)
        val index = delay.toInt()
        val strength = history[index] + (history[index + 1] - history[index]) * (delay - index)
        val amplitude = extent * strength
        val angle = 6.0 * PI * fraction
        val first = amplitude * sin(angle - phase * 2).toFloat()
        val second = amplitude * sin(angle * 0.75 + phase * 3).toFloat()
        canvas.drawCircle(x, mid + first, radius, paint)
        if (abs(first - second) > radius) canvas.drawCircle(x, mid + second, radius, paint)
      } else {
        canvas.drawCircle(x, mid, radius, paint)
      }
      x += pitch
    }
    if (active && isShown) postInvalidateOnAnimation()
  }
}
