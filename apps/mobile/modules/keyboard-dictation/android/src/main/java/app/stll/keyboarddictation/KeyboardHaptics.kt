package app.stll.keyboarddictation

import android.content.Context
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager

internal data class HapticPreference(
  val strength: String,
  val remembered: String?,
) {
  fun change(request: String): HapticPreference? =
    when {
      request == "on" && strength != "off" -> this
      request == "on" -> copy(strength = remembered?.takeIf { it != "off" && it in supported } ?: "light")
      request == "off" && strength != "off" -> HapticPreference("off", strength)
      request in supported -> copy(strength = request)
      else -> null
    }

  companion object {
    val supported = setOf("off", "light", "medium", "strong")
  }
}

internal enum class HapticKind { KEY, ACTION, SUCCESS, ERROR }

// A table of duration and amplitude by strength and kind. Early returns mean no vibration.
@Suppress("CyclomaticComplexMethod", "MagicNumber", "ReturnCount")
internal fun Context.performHaptic(kind: HapticKind) {
  val strength = KeyboardDictationSession.getHaptics(this)
  if (strength == "off") return
  val (durationMs, amplitude) =
    when (strength) {
      "light" -> {
        when (kind) {
          HapticKind.KEY -> 6L to 36
          HapticKind.ACTION -> 10L to 60
          HapticKind.SUCCESS -> 14L to 72
          HapticKind.ERROR -> 22L to 96
        }
      }

      "medium" -> {
        when (kind) {
          HapticKind.KEY -> 10L to 80
          HapticKind.ACTION -> 14L to 120
          HapticKind.SUCCESS -> 18L to 140
          HapticKind.ERROR -> 28L to 170
        }
      }

      "strong" -> {
        when (kind) {
          HapticKind.KEY -> 14L to 140
          HapticKind.ACTION -> 20L to 200
          HapticKind.SUCCESS -> 24L to 220
          HapticKind.ERROR -> 36L to 255
        }
      }

      else -> {
        return
      }
    }
  try {
    val vibrator =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val manager = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
        manager?.defaultVibrator
      } else {
        @Suppress("DEPRECATION")
        getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
      } ?: return
    if (!vibrator.hasVibrator()) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      vibrator.vibrate(VibrationEffect.createOneShot(durationMs, amplitude))
    } else {
      @Suppress("DEPRECATION")
      vibrator.vibrate(durationMs)
    }
  } catch (_: Exception) {
    // Ignore if device lacks vibrate permission or hardware support.
  }
}
