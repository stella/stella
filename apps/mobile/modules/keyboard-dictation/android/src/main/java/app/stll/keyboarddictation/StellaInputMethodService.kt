package app.stll.keyboarddictation

import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.inputmethodservice.InputMethodService
import android.os.Build
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import java.util.Locale

/**
 * Android system keyboard (IME) for stella dictation.
 *
 * Records directly in-process via `KeyboardDictationSession` and streams chunks
 * to the shared React Native `KeyboardDictationHost` transcription & cleanup
 * pipeline, committing the resulting text into the active input connection.
 */
class StellaInputMethodService : InputMethodService(), KeyboardDeliveryListener {
  private var dictateButton: Button? = null
  private var languageButton: Button? = null
  private var cancelButton: Button? = null
  private var pasteButton: Button? = null
  private var statusLabel: TextView? = null
  private var keyRowsContainer: LinearLayout? = null

  private var shifted = false
  private var currentPhase = "ready"
  private var inputSessionId: Long = 0L
  private var activeJobInputSessionId: Long? = null
  private var lastText: String? = null
  private var lastTextAtMs: Long = 0L

  private val pasteTtlMs = 10 * 60 * 1000L

  override fun onCreate() {
    super.onCreate()
    KeyboardDictationSession.configure(this)
    KeyboardDictationSession.deliveryListener = this
  }

  override fun onDestroy() {
    if (KeyboardDictationSession.deliveryListener === this) {
      KeyboardDictationSession.deliveryListener = null
    }
    super.onDestroy()
  }

  override fun onStartInputView(info: EditorInfo?, restarting: Boolean) {
    super.onStartInputView(info, restarting)
    inputSessionId += 1L
    KeyboardDictationSession.markKeyboardSeen(this)
    rebuildKeyRows()
    refreshControls()
  }

  override fun onFinishInputView(finishingInput: Boolean) {
    activeJobInputSessionId = null
    super.onFinishInputView(finishingInput)
  }

  override fun onCreateInputView(): View {
    val isDark =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    val bgColor = if (isDark) Color.parseColor("#18181B") else Color.parseColor("#F4F4F5")
    val surfaceColor = if (isDark) Color.parseColor("#27272A") else Color.parseColor("#FFFFFF")
    val textColor = if (isDark) Color.parseColor("#FAFAFA") else Color.parseColor("#18181B")
    val mutedColor = if (isDark) Color.parseColor("#A1A1AA") else Color.parseColor("#71717A")

    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(bgColor)
      val padH = dp(8)
      val padV = dp(8)
      setPadding(padH, padV, padH, dp(12))
    }

    // Top dictation bar
    val bar = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply { bottomMargin = dp(8) }
    }

    val langBtn = makeBarButton(
      label = languageDisplay(KeyboardDictationSession.getLanguage(this)),
      bg = surfaceColor,
      fg = textColor,
    ) {
      val next = KeyboardDictationSession.cycleLanguage(this)
      languageButton?.text = languageDisplay(next)
    }
    languageButton = langBtn
    bar.addView(langBtn, LinearLayout.LayoutParams(dp(56), dp(40)).apply { marginEnd = dp(6) })

    val micBtn = makeBarButton(
      label = "Dictate",
      bg = Color.parseColor("#18181B"),
      fg = Color.WHITE,
    ) {
      handleDictateTap()
    }
    dictateButton = micBtn
    bar.addView(
      micBtn,
      LinearLayout.LayoutParams(0, dp(40), 1f).apply { marginEnd = dp(6) },
    )

    val cancelBtn = makeBarButton(
      label = "Cancel",
      bg = surfaceColor,
      fg = textColor,
    ) {
      KeyboardDictationSession.cancelCurrentCapture()
    }.apply { visibility = View.GONE }
    cancelButton = cancelBtn
    bar.addView(cancelBtn, LinearLayout.LayoutParams(dp(72), dp(40)).apply { marginEnd = dp(6) })

    val pasteBtn = makeBarButton(
      label = "Paste",
      bg = surfaceColor,
      fg = textColor,
    ) {
      val text = validLastText()
      if (text != null) {
        currentInputConnection?.commitText(text, 1)
      }
    }.apply { visibility = View.GONE }
    pasteButton = pasteBtn
    bar.addView(pasteBtn, LinearLayout.LayoutParams(dp(64), dp(40)).apply { marginEnd = dp(6) })

    val globeBtn = makeBarButton(
      label = "🌐",
      bg = surfaceColor,
      fg = textColor,
    ) {
      switchKeyboard()
    }
    bar.addView(globeBtn, LinearLayout.LayoutParams(dp(44), dp(40)))
    root.addView(bar)

    val status = TextView(this).apply {
      setTextColor(mutedColor)
      textSize = 12f
      gravity = Gravity.CENTER
      visibility = View.GONE
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply { bottomMargin = dp(6) }
    }
    statusLabel = status
    root.addView(status)

    val rowsContainer = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      )
    }
    keyRowsContainer = rowsContainer
    root.addView(rowsContainer)

    rebuildKeyRows()
    refreshControls()
    return root
  }

  private fun rebuildKeyRows() {
    val container = keyRowsContainer ?: return
    container.removeAllViews()
    val isDark =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    val keyBg = if (isDark) Color.parseColor("#27272A") else Color.parseColor("#FFFFFF")
    val actionBg = if (isDark) Color.parseColor("#3F3F46") else Color.parseColor("#E4E4E7")
    val fg = if (isDark) Color.parseColor("#FAFAFA") else Color.parseColor("#18181B")

    val layout = KeyboardDictationSession.getLayout(this)
    val row1 = if (layout == "qwertz") {
      listOf("q", "w", "e", "r", "t", "z", "u", "i", "o", "p")
    } else {
      listOf("q", "w", "e", "r", "t", "y", "u", "i", "o", "p")
    }
    val row2 = listOf("a", "s", "d", "f", "g", "h", "j", "k", "l")
    val row3 = if (layout == "qwertz") {
      listOf("y", "x", "c", "v", "b", "n", "m")
    } else {
      listOf("z", "x", "c", "v", "b", "n", "m")
    }

    container.addView(buildCharacterRow(row1, keyBg, fg))
    container.addView(buildCharacterRow(row2, keyBg, fg))

    val thirdRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        dp(42),
      ).apply { bottomMargin = dp(5) }
    }
    thirdRow.addView(
      makeKeyButton(if (shifted) "⇧" else "shift", actionBg, fg) {
        shifted = !shifted
        rebuildKeyRows()
      },
      LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1.4f).apply {
        marginEnd = dp(3)
      },
    )
    for (ch in row3) {
      val display = if (shifted) ch.uppercase(Locale.ROOT) else ch
      thirdRow.addView(
        makeKeyButton(display, keyBg, fg) {
          currentInputConnection?.commitText(display, 1)
          if (shifted) {
            shifted = false
            rebuildKeyRows()
          }
        },
        LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
          marginEnd = dp(3)
        },
      )
    }
    thirdRow.addView(
      makeKeyButton("⌫", actionBg, fg) {
        currentInputConnection?.deleteSurroundingText(1, 0)
      },
      LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1.4f),
    )
    container.addView(thirdRow)

    val bottomRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        dp(42),
      )
    }
    bottomRow.addView(
      makeKeyButton(",", actionBg, fg) { currentInputConnection?.commitText(",", 1) },
      LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
        marginEnd = dp(4)
      },
    )
    bottomRow.addView(
      makeKeyButton("space", keyBg, fg) { currentInputConnection?.commitText(" ", 1) },
      LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 4.5f).apply {
        marginEnd = dp(4)
      },
    )
    bottomRow.addView(
      makeKeyButton(".", actionBg, fg) { currentInputConnection?.commitText(".", 1) },
      LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
        marginEnd = dp(4)
      },
    )
    bottomRow.addView(
      makeKeyButton("↵", actionBg, fg) {
        sendDownUpKeyEvents(KeyEvent.KEYCODE_ENTER)
      },
      LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1.5f),
    )
    container.addView(bottomRow)
  }

  private fun buildCharacterRow(keys: List<String>, bg: Int, fg: Int): LinearLayout {
    val row = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        dp(42),
      ).apply { bottomMargin = dp(5) }
    }
    keys.forEachIndexed { index, ch ->
      val display = if (shifted) ch.uppercase(Locale.ROOT) else ch
      row.addView(
        makeKeyButton(display, bg, fg) {
          currentInputConnection?.commitText(display, 1)
          if (shifted) {
            shifted = false
            rebuildKeyRows()
          }
        },
        LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f).apply {
          if (index < keys.size - 1) marginEnd = dp(3)
        },
      )
    }
    return row
  }

  private fun handleDictateTap() {
    when (currentPhase) {
      "recording" -> {
        KeyboardDictationSession.stopCurrentCapture()
      }
      "transcribing" -> {
        // Wait for transcription to finish.
      }
      else -> {
        if (!KeyboardDictationSession.hasRecordPermission(this) ||
          !KeyboardDictationSession.isHostAttached()
        ) {
          showTransientStatus("Open stella to connect")
          openHostApp()
          return
        }
        val started = KeyboardDictationSession.startCaptureFromIme(this)
        if (started == null) {
          showTransientStatus("Could not start microphone")
        } else {
          activeJobInputSessionId = inputSessionId
        }
      }
    }
  }

  private fun openHostApp() {
    val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return
    launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    startActivity(launch)
  }

  private fun switchKeyboard() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      if (switchToNextInputMethod(false)) return
    }
    val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
    imm?.showInputMethodPicker()
  }

  override fun onPhaseChanged(phase: String, jobId: String?) {
    currentPhase = phase
    refreshControls()
  }

  override fun onOutcomeDelivered(jobId: String, outcome: String, text: String?) {
    currentPhase = "ready"
    val canAutoInsert = activeJobInputSessionId == inputSessionId
    activeJobInputSessionId = null
    when (outcome) {
      "text" -> {
        val cleaned = text?.trim()
        if (!cleaned.isNullOrEmpty()) {
          lastText = cleaned
          lastTextAtMs = System.currentTimeMillis()
          val committed =
            canAutoInsert && currentInputConnection?.commitText(cleaned, 1) == true
          if (!committed) {
            showTransientStatus("Ready to paste")
          } else {
            statusLabel?.visibility = View.GONE
          }
        }
      }
      "silent" -> showTransientStatus("No speech detected")
      "failed" -> showTransientStatus("Transcription failed")
    }
    refreshControls()
  }

  override fun onSessionEnded() {
    currentPhase = "ready"
    activeJobInputSessionId = null
    lastText = null
    lastTextAtMs = 0L
    statusLabel?.visibility = View.GONE
    refreshControls()
  }

  private fun refreshControls() {
    languageButton?.text = languageDisplay(KeyboardDictationSession.getLanguage(this))
    val isDark =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    val readyBg = if (isDark) Color.parseColor("#FAFAFA") else Color.parseColor("#18181B")
    val readyFg = if (isDark) Color.parseColor("#18181B") else Color.parseColor("#FAFAFA")

    when (currentPhase) {
      "recording" -> {
        dictateButton?.text = "Stop"
        stylePill(dictateButton, Color.parseColor("#DC2626"), Color.WHITE)
        cancelButton?.visibility = View.VISIBLE
        statusLabel?.text = "Listening…"
        statusLabel?.visibility = View.VISIBLE
      }
      "transcribing" -> {
        dictateButton?.text = "Transcribing…"
        stylePill(dictateButton, Color.parseColor("#52525B"), Color.WHITE)
        cancelButton?.visibility = View.GONE
        statusLabel?.text = "Transcribing…"
        statusLabel?.visibility = View.VISIBLE
      }
      else -> {
        dictateButton?.text = "Dictate"
        stylePill(dictateButton, readyBg, readyFg)
        cancelButton?.visibility = View.GONE
      }
    }
    pasteButton?.visibility = if (validLastText() != null && currentPhase == "ready") {
      View.VISIBLE
    } else {
      View.GONE
    }
  }

  private fun validLastText(): String? {
    val text = lastText ?: return null
    return if (System.currentTimeMillis() - lastTextAtMs <= pasteTtlMs) text else null
  }

  private fun showTransientStatus(message: String) {
    statusLabel?.text = message
    statusLabel?.visibility = View.VISIBLE
  }

  private fun languageDisplay(code: String): String =
    if (code == "auto") "Auto" else code.uppercase(Locale.ROOT)

  private fun makeBarButton(label: String, bg: Int, fg: Int, onClick: () -> Unit): Button =
    Button(this).apply {
      text = label
      isAllCaps = false
      textSize = 13f
      typeface = Typeface.DEFAULT_BOLD
      setPadding(dp(8), 0, dp(8), 0)
      minHeight = 0
      minimumHeight = 0
      minWidth = 0
      minimumWidth = 0
      stylePill(this, bg, fg)
      setOnClickListener { onClick() }
    }

  private fun makeKeyButton(label: String, bg: Int, fg: Int, onClick: () -> Unit): Button =
    Button(this).apply {
      text = label
      isAllCaps = false
      textSize = 15f
      setPadding(0, 0, 0, 0)
      minHeight = 0
      minimumHeight = 0
      minWidth = 0
      minimumWidth = 0
      background = GradientDrawable().apply {
        setColor(bg)
        cornerRadius = dp(6).toFloat()
      }
      setTextColor(fg)
      setOnClickListener { onClick() }
    }

  private fun stylePill(button: Button?, bg: Int, fg: Int) {
    button ?: return
    button.background = GradientDrawable().apply {
      setColor(bg)
      cornerRadius = dp(10).toFloat()
    }
    button.setTextColor(fg)
  }

  private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
