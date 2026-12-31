package app.stll.keyboarddictation

import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.inputmethodservice.InputMethodService
import android.net.Uri
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.text.DecimalFormatSymbols
import java.text.Normalizer
import java.util.Locale
import kotlin.math.abs

/**
 * Android system keyboard (IME) for stella dictation.
 *
 * Records directly in-process via `KeyboardDictationSession` and streams chunks
 * to the shared React Native `KeyboardDictationHost` transcription & cleanup
 * pipeline, committing the resulting text into the active input connection.
 *
 * The service owns the whole keyboard view, so its functions and size exceed the defaults.
 */
@Suppress("LargeClass", "TooManyFunctions")
class StellaInputMethodService :
  InputMethodService(),
  KeyboardDeliveryListener {
  private enum class HapticKind { KEY, ACTION, SUCCESS, ERROR }

  private var dictateButton: Button? = null
  private var timerButton: Button? = null
  private var timerControl = KeyboardTimer.Control.QUICK
  private var offerConnection = false
  private var undoButton: Button? = null
  private var cancelButton: Button? = null
  private var pasteButton: Button? = null
  private var pinsButton: Button? = null
  private var pinList: ScrollView? = null
  private var statusLabel: TextView? = null
  private var keyRowsContainer: LinearLayout? = null

  private enum class FieldKind {
    TEXT,
    EMAIL,
    URL,
    NUMBER,
    DECIMAL,
    ;

    companion object {
      fun from(inputType: Int): FieldKind =
        when (inputType and InputType.TYPE_MASK_CLASS) {
          InputType.TYPE_CLASS_NUMBER -> {
            if (inputType and InputType.TYPE_NUMBER_FLAG_DECIMAL != 0) DECIMAL else NUMBER
          }

          InputType.TYPE_CLASS_TEXT -> {
            when (inputType and InputType.TYPE_MASK_VARIATION) {
              InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS,
              InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS,
              -> EMAIL

              InputType.TYPE_TEXT_VARIATION_URI -> URL

              else -> TEXT
            }
          }

          else -> {
            TEXT
          }
        }
    }
  }

  private enum class Page { LETTERS, SHIFTED, SYMBOLS }

  private var field = FieldKind.TEXT
  private var page = Page.LETTERS
  private var currentPhase = "ready"
  private var inputSessionId: Long = 0L
  private var activeJobInputSessionId: Long? = null
  private var lastText: String? = null
  private var lastTextAtMs: Long = 0L

  private var lastTextJobId: String? = null

  /** Whether a piece of `lastText` is missing, which its paste says too. */
  private var lastTextPartial = false
  private var lastInsertedText: String? = null
  private var lastInsertedSessionId: Long? = null

  // Ten minutes in milliseconds.
  @Suppress("MagicNumber")
  private val pasteTtlMs = 10 * 60 * 1000L

  override fun onCreate() {
    super.onCreate()
    KeyboardDictationSession.configure(this)
    KeyboardDictationSession.deliveryListener = this
    KeyboardTimer.onChange = ::refreshTimer
    KeyboardPins.onChange = {
      closePins()
      refreshControls()
    }
  }

  override fun onDestroy() {
    if (KeyboardDictationSession.deliveryListener === this) {
      KeyboardTimer.onChange = null
      KeyboardPins.onChange = null
      KeyboardDictationSession.deliveryListener = null
    }
    super.onDestroy()
  }

  override fun onStartInputView(
    info: EditorInfo?,
    restarting: Boolean,
  ) {
    super.onStartInputView(info, restarting)
    closePins()
    inputSessionId += 1L
    field = FieldKind.from(info?.inputType ?: InputType.TYPE_NULL)
    page = Page.LETTERS
    clearUndoState()
    offerConnection = false
    statusLabel?.visibility = View.GONE
    KeyboardDictationSession.markKeyboardSeen(this)
    rebuildKeyRows()
    refreshControls()
  }

  override fun onFinishInputView(finishingInput: Boolean) {
    if (activeJobInputSessionId != null && currentPhase == "recording") {
      KeyboardDictationSession.cancelCurrentCapture()
    }
    activeJobInputSessionId = null
    super.onFinishInputView(finishingInput)
  }

  // Builds the keyboard view from top to bottom. The numbers are view and text sizes.
  @Suppress("CyclomaticComplexMethod", "LongMethod", "MagicNumber")
  override fun onCreateInputView(): View {
    val isDark =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    val bgColor = if (isDark) Color.parseColor("#18181B") else Color.parseColor("#F4F4F5")
    val surfaceColor = if (isDark) Color.parseColor("#27272A") else Color.parseColor("#FFFFFF")
    val textColor = if (isDark) Color.parseColor("#FAFAFA") else Color.parseColor("#18181B")
    val mutedColor = if (isDark) Color.parseColor("#A1A1AA") else Color.parseColor("#71717A")

    val root =
      LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundColor(bgColor)
        val padH = dp(8)
        val padV = dp(8)
        setPadding(padH, padV, padH, dp(12))
      }

    // Top dictation bar
    val bar =
      LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        layoutParams =
          LinearLayout
            .LayoutParams(
              LinearLayout.LayoutParams.MATCH_PARENT,
              LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = dp(8) }
      }

    val micBtn =
      makeBarButton(
        label = "Dictate",
        bg = Color.parseColor("#18181B"),
        fg = Color.WHITE,
      ) {
        performHaptic(HapticKind.ACTION)
        handleDictateTap()
      }
    dictateButton = micBtn
    bar.addView(
      micBtn,
      LinearLayout.LayoutParams(0, dp(40), 1f).apply { marginEnd = dp(6) },
    )

    val timer = makeBarButton(timerControl.icon, surfaceColor, textColor, ::handleTimerTap)
    timerButton = timer
    bar.addView(timer, LinearLayout.LayoutParams(dp(42), dp(40)).apply { marginEnd = dp(6) })

    val cancelBtn =
      makeBarButton(
        label = "Cancel",
        bg = surfaceColor,
        fg = textColor,
      ) {
        performHaptic(HapticKind.ACTION)
        KeyboardDictationSession.cancelCurrentCapture()
      }.apply { visibility = View.GONE }
    cancelButton = cancelBtn
    bar.addView(cancelBtn, LinearLayout.LayoutParams(dp(72), dp(40)).apply { marginEnd = dp(6) })

    val undoBtn =
      makeBarButton(
        label = "Undo",
        bg = surfaceColor,
        fg = textColor,
      ) {
        performUndoLastInsertion()
      }.apply { visibility = View.GONE }
    undoButton = undoBtn
    bar.addView(undoBtn, LinearLayout.LayoutParams(dp(58), dp(40)).apply { marginEnd = dp(6) })

    val pasteBtn =
      makeBarButton(
        label = "Paste",
        bg = surfaceColor,
        fg = textColor,
      ) {
        val text = validLastText()
        if (text != null && currentInputConnection?.commitText(text, 1) == true) {
          lastTextJobId?.let { KeyboardDictationSession.inserted(it) }
          lastInsertedText = text
          lastInsertedSessionId = inputSessionId
          if (lastTextPartial) showTranscriptionFailure() else performHaptic(HapticKind.ACTION)
          refreshControls()
        }
      }.apply { visibility = View.GONE }
    pasteButton = pasteBtn
    bar.addView(pasteBtn, LinearLayout.LayoutParams(dp(60), dp(40)).apply { marginEnd = dp(6) })

    val pins =
      makeBarButton("📌", surfaceColor, textColor) {
        if (pinList?.visibility == View.VISIBLE) closePins() else showPins(surfaceColor, textColor)
      }
    pinsButton = pins
    bar.addView(pins, LinearLayout.LayoutParams(dp(42), dp(40)).apply { marginEnd = dp(6) })

    val globeBtn =
      makeBarButton(
        label = "🌐",
        bg = surfaceColor,
        fg = textColor,
      ) {
        performHaptic(HapticKind.ACTION)
        switchKeyboard()
      }
    bar.addView(globeBtn, LinearLayout.LayoutParams(dp(44), dp(40)))
    root.addView(bar)

    val status =
      TextView(this).apply {
        setTextColor(mutedColor)
        textSize = 12f
        gravity = Gravity.CENTER
        visibility = View.GONE
        layoutParams =
          LinearLayout
            .LayoutParams(
              LinearLayout.LayoutParams.MATCH_PARENT,
              LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = dp(6) }
      }
    statusLabel = status
    root.addView(status)

    val rowsContainer =
      LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        layoutParams =
          LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
          )
      }
    keyRowsContainer = rowsContainer
    root.addView(rowsContainer)
    val list =
      ScrollView(this).apply {
        visibility = View.GONE
        isSaveEnabled = false
      }
    pinList = list
    root.addView(list, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(200)))

    rebuildKeyRows()
    refreshControls()
    return root
  }

  override fun onWindowHidden() {
    closePins()
    super.onWindowHidden()
  }

  // Each early return is an editor that takes no plain text.
  @Suppress("ReturnCount")
  private fun isPlainTextEditor(): Boolean {
    val editor = currentInputEditorInfo ?: return false
    if (editor.inputType and InputType.TYPE_MASK_CLASS != InputType.TYPE_CLASS_TEXT) return false
    return when (editor.inputType and InputType.TYPE_MASK_VARIATION) {
      InputType.TYPE_TEXT_VARIATION_PASSWORD,
      InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD,
      InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD,
      -> false

      else -> true
    }
  }

  private fun availablePins(): KeyboardPins.Lease? {
    if (currentPhase != "ready" || !isPlainTextEditor()) return null
    return KeyboardPins.active(this)
  }

  private fun closePins() {
    pinList?.removeAllViews()
    pinList?.visibility = View.GONE
    keyRowsContainer?.visibility = View.VISIBLE
  }

  // The numbers are padding and row height.
  @Suppress("MagicNumber")
  private fun showPins(
    bg: Int,
    fg: Int,
  ) {
    val grant = availablePins() ?: return
    val session = inputSessionId
    val list = pinList ?: return
    val rows = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    grant.groups.forEach { group ->
      rows.addView(
        TextView(this).apply {
          text = group.name
          setTextColor(fg)
          setPadding(dp(8), dp(6), dp(8), dp(6))
        },
      )
      group.pins.forEach { pin ->
        val row =
          makeBarButton(pin, bg, fg) {
            if (session == inputSessionId && availablePins() === grant && isInputViewShown) {
              currentInputConnection?.commitText(pin, 1)
            }
            closePins()
          }
        row.gravity = Gravity.START or Gravity.CENTER_VERTICAL
        row.maxLines = 2
        row.ellipsize = TextUtils.TruncateAt.END
        rows.addView(row, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(48)))
      }
    }
    list.addView(rows)
    keyRowsContainer?.visibility = View.GONE
    list.visibility = View.VISIBLE
  }

  // Builds the key rows from top to bottom. The numbers are key widths relative to a letter key.
  @Suppress("CyclomaticComplexMethod", "LongMethod", "MagicNumber")
  private fun rebuildKeyRows() {
    val container = keyRowsContainer ?: return
    container.removeAllViews()
    val isDark =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    val keyBg = if (isDark) Color.parseColor("#27272A") else Color.parseColor("#FFFFFF")
    val actionBg = if (isDark) Color.parseColor("#3F3F46") else Color.parseColor("#E4E4E7")
    val fg = if (isDark) Color.parseColor("#FAFAFA") else Color.parseColor("#18181B")

    if (field == FieldKind.NUMBER || field == FieldKind.DECIMAL) {
      for (digits in listOf("123", "456", "789")) {
        container.addView(buildCharacterRow(digits, keyBg, fg))
      }
      val bottom = keyRow(last = true)
      bottom.addKey(enterButton(actionBg, fg))
      val inputType = currentInputEditorInfo?.inputType ?: InputType.TYPE_NULL
      if (inputType and InputType.TYPE_NUMBER_FLAG_SIGNED != 0) {
        bottom.addKey(characterButton("-", actionBg, fg))
      }
      bottom.addKey(characterButton("0", keyBg, fg))
      if (field == FieldKind.DECIMAL) {
        val locale = resources.configuration.locales[0]
        val separator = DecimalFormatSymbols.getInstance(locale).decimalSeparator.toString()
        bottom.addKey(characterButton(separator, keyBg, fg))
      }
      bottom.addKey(makeDeleteButton(actionBg, fg))
      container.addView(bottom)
      return
    }

    val symbols = page == Page.SYMBOLS
    val qwertz = !symbols && KeyboardDictationSession.getLayout(this) == "qwertz"
    val first =
      when {
        symbols -> "1234567890"
        qwertz -> "qwertzuiop"
        else -> "qwertyuiop"
      }
    container.addView(buildCharacterRow(first, keyBg, fg))
    val second = buildCharacterRow(if (symbols) "-_/:;()@&+" else "asdfghjkl", keyBg, fg)
    if (qwertz) second.addKey(makeAccentButton(Accent.ACUTE, keyBg, fg))
    container.addView(second)

    val third = keyRow()
    if (!symbols) {
      third.addKey(
        makeKeyButton(if (page == Page.SHIFTED) "⬆︎" else "⇧", actionBg, fg) {
          performHaptic(HapticKind.ACTION)
          page = if (page == Page.SHIFTED) Page.LETTERS else Page.SHIFTED
          rebuildKeyRows()
        },
        1.4f,
      )
    }
    val thirdKeys =
      when {
        symbols -> "#%=?!*'~,"
        qwertz -> "yxcvbnm"
        else -> "zxcvbnm"
      }
    for (ch in thirdKeys) third.addKey(characterButton(ch.toString(), keyBg, fg))
    if (qwertz) third.addKey(makeAccentButton(Accent.CARON, keyBg, fg))
    third.addKey(makeDeleteButton(actionBg, fg), 1.4f)
    container.addView(third)

    val bottom = keyRow(last = true)
    bottom.addKey(
      makeKeyButton(if (symbols) "ABC" else "123", actionBg, fg) {
        performHaptic(HapticKind.ACTION)
        page = if (symbols) Page.LETTERS else Page.SYMBOLS
        rebuildKeyRows()
      },
      1.3f,
    )
    if (field == FieldKind.TEXT) bottom.addKey(characterButton(",", actionBg, fg))
    bottom.addKey(makeSpacebarButton(keyBg, fg), 4.5f)
    // Keep the address keys in the same position on both pages.
    if (field == FieldKind.EMAIL) bottom.addKey(characterButton("@", actionBg, fg))
    bottom.addKey(characterButton(".", actionBg, fg))
    if (field == FieldKind.URL) bottom.addKey(characterButton("/", actionBg, fg))
    bottom.addKey(enterButton(actionBg, fg), 1.5f)
    container.addView(bottom)
  }

  // The numbers are the row height and the gap below it.
  @Suppress("MagicNumber")
  private fun keyRow(last: Boolean = false) =
    LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      layoutDirection = View.LAYOUT_DIRECTION_LTR
      layoutParams =
        LinearLayout
          .LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            dp(42),
          ).apply { if (!last) bottomMargin = dp(5) }
    }

  // The number is the gap between keys.
  @Suppress("MagicNumber")
  private fun LinearLayout.addKey(
    button: Button,
    weight: Float = 1f,
  ) {
    val params = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, weight)
    if (childCount > 0) params.marginStart = dp(3)
    addView(button, params)
  }

  private fun buildCharacterRow(
    keys: String,
    bg: Int,
    fg: Int,
  ): LinearLayout =
    keyRow().apply {
      for (ch in keys) addKey(characterButton(ch.toString(), bg, fg))
    }

  private fun characterButton(
    key: String,
    bg: Int,
    fg: Int,
  ): Button {
    val display = if (page == Page.SHIFTED) key.uppercase(Locale.ROOT) else key
    return makeKeyButton(display, bg, fg) {
      performHaptic(HapticKind.KEY)
      clearUndoState()
      currentInputConnection?.commitText(display, 1)
      if (page == Page.SHIFTED) {
        page = Page.LETTERS
        rebuildKeyRows()
      }
    }
  }

  private fun enterButton(
    bg: Int,
    fg: Int,
  ) = makeKeyButton("↵", bg, fg) {
    performHaptic(HapticKind.ACTION)
    clearUndoState()
    if (!sendDefaultEditorAction(true)) sendDownUpKeyEvents(KeyEvent.KEYCODE_ENTER)
  }

  // Hex CzechTyping suffix rules. NFC preserves case and makes deletion one character.
  private enum class Accent(
    val label: String,
    val bases: String,
    val mark: Char,
  ) {
    ACUTE("´", "aceilnorsuyz", '\u0301'),
    CARON("ˇ", "cdelnrstz", '\u030C'),
    RING("˚", "au", '\u030A'),
    ;

    // Each early return is a letter without this accent.
    @Suppress("ReturnCount")
    fun replacement(
      letter: Char,
      slovak: Boolean,
    ): String? {
      if (letter !in 'a'..'z' && letter !in 'A'..'Z') return null
      val base = letter.lowercaseChar()
      val accent = if (this == CARON && base == 'u' && !slovak) RING else this
      if (base !in accent.bases) return null
      return Normalizer.normalize("$letter${accent.mark}", Normalizer.Form.NFC)
    }
  }

  private fun makeAccentButton(
    accent: Accent,
    bg: Int,
    fg: Int,
  ): Button =
    makeKeyButton(accent.label, bg, fg) { typeAccent(accent) }.apply {
      if (accent == Accent.CARON) {
        setOnLongClickListener {
          typeAccent(Accent.RING)
          true
        }
      }
    }

  private fun typeAccent(accent: Accent) {
    val ic = currentInputConnection ?: return
    performHaptic(HapticKind.KEY)
    clearUndoState()
    // Read only at the tap: cursor movement or a selection invalidates the last typed key.
    val replacement =
      if (field == FieldKind.TEXT && isPlainTextEditor() && ic.getSelectedText(0).isNullOrEmpty()) {
        ic.getTextBeforeCursor(1, 0)?.singleOrNull()?.let { letter ->
          accent.replacement(letter, slovak = Locale.getDefault().language == "sk")
        }
      } else {
        null
      }
    if (replacement == null) {
      ic.commitText(accent.label, 1)
      return
    }
    ic.beginBatchEdit()
    try {
      val deleted = ic.deleteSurroundingText(1, 0)
      ic.commitText(if (deleted) replacement else accent.label, 1)
    } finally {
      ic.endBatchEdit()
    }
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
          if (offerConnection) {
            offerConnection = false
            refreshControls()
            openHostApp()
          } else {
            offerConnection = true
            refreshControls()
            showTransientStatus("Open stella to connect")
          }
          return
        }
        offerConnection = false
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
    try {
      startActivity(launch)
    } catch (_: android.content.ActivityNotFoundException) {
      showTransientStatus("Open stella to connect")
    } catch (_: SecurityException) {
      showTransientStatus("Open stella to connect")
    }
  }

  private fun switchKeyboard() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      if (switchToNextInputMethod(false)) return
    }
    val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
    imm?.showInputMethodPicker()
  }

  override fun onPhaseChanged(
    phase: String,
    jobId: String?,
  ) {
    currentPhase = phase
    refreshControls()
  }

  override fun onOutcomeDelivered(
    jobId: String,
    outcome: String,
    text: String?,
  ) {
    currentPhase = "ready"
    val canAutoInsert = activeJobInputSessionId == inputSessionId
    activeJobInputSessionId = null
    when (outcome) {
      "text", "partial" -> {
        val partial = outcome == "partial"
        val words = text?.trim().orEmpty()
        if (words.isNotEmpty()) lastTextJobId = jobId
        val inserted = takeDictation(words, partial, canAutoInsert)
        if (inserted) KeyboardDictationSession.inserted(jobId)
        if (partial) {
          showTranscriptionFailure()
        } else if (inserted) {
          performHaptic(HapticKind.SUCCESS)
        }
      }

      "silent" -> {
        showTransientStatus("No speech detected")
      }

      "failed" -> {
        showTranscriptionFailure()
      }
    }
    refreshControls()
  }

  /** Inserts the text, or offers it under Paste, which then takes the place of Undo. */
  private fun takeDictation(
    text: String,
    partial: Boolean,
    canAutoInsert: Boolean,
  ): Boolean {
    if (text.isEmpty()) return false
    lastText = text
    lastTextPartial = partial
    lastTextAtMs = System.currentTimeMillis()
    val inserted = canAutoInsert && currentInputConnection?.commitText(text, 1) == true
    if (inserted) {
      lastInsertedText = text
      lastInsertedSessionId = inputSessionId
      statusLabel?.visibility = View.GONE
    } else {
      clearUndoState()
      showTransientStatus("Ready to paste")
    }
    return inserted
  }

  override fun onSessionEnded() {
    currentPhase = "ready"
    activeJobInputSessionId = null
    lastText = null
    lastTextJobId = null
    lastTextAtMs = 0L
    lastInsertedText = null
    lastInsertedSessionId = null
    statusLabel?.visibility = View.GONE
    refreshControls()
  }

  private fun handleTimerTap() {
    performHaptic(HapticKind.ACTION)
    if (timerControl == KeyboardTimer.Control.CHOOSE) {
      val link = KeyboardTimer.takeChooser()
      refreshTimer()
      if (link == null) {
        showTransientStatus(getString(R.string.keyboard_timer_setup))
        return
      }
      val open =
        Intent(Intent.ACTION_VIEW, Uri.parse(link))
          .setPackage(packageName)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      try {
        startActivity(open)
      } catch (_: android.content.ActivityNotFoundException) {
        showTransientStatus(getString(R.string.keyboard_open_failed))
      } catch (_: SecurityException) {
        showTransientStatus(getString(R.string.keyboard_open_failed))
      }
      return
    }

    val session = inputSessionId
    statusLabel?.visibility = View.GONE
    KeyboardTimer.start(timerControl) { result ->
      if (session == inputSessionId && currentPhase == "ready" && isInputViewShown) {
        showTransientStatus(getString(result.label))
      }
    }
    refreshTimer()
  }

  private fun refreshTimer() {
    val (control, pending) = KeyboardTimer.display()
    timerControl = control
    timerButton?.apply {
      isEnabled = !pending
      text = if (pending) "…" else control.icon
      contentDescription = getString(control.label)
    }
  }

  // Each branch updates one control.
  @Suppress("CyclomaticComplexMethod")
  private fun refreshControls() {
    refreshTimer()
    timerButton?.visibility = if (currentPhase == "ready") View.VISIBLE else View.GONE
    val grant = availablePins()
    if (grant == null) closePins()
    pinsButton?.visibility = if (grant == null) View.GONE else View.VISIBLE
    pinsButton?.contentDescription = grant?.label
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
        dictateButton?.text = if (offerConnection) "Open stella" else "Dictate"
        stylePill(dictateButton, readyBg, readyFg)
        cancelButton?.visibility = View.GONE
      }
    }
    val canUndo =
      lastInsertedText != null &&
        lastInsertedSessionId == inputSessionId &&
        currentPhase == "ready"
    undoButton?.visibility = if (canUndo) View.VISIBLE else View.GONE
    pasteButton?.visibility =
      if (!canUndo && validLastText() != null && currentPhase == "ready") {
        View.VISIBLE
      } else {
        View.GONE
      }
  }

  private fun clearUndoState() {
    if (lastInsertedText != null) {
      lastInsertedText = null
      lastInsertedSessionId = null
      undoButton?.visibility = View.GONE
    }
  }

  private fun performUndoLastInsertion() {
    val inserted = lastInsertedText ?: return
    val ic = currentInputConnection ?: return
    val before = ic.getTextBeforeCursor(inserted.length, 0)?.toString()
    if (before != null && before.endsWith(inserted)) {
      ic.deleteSurroundingText(inserted.length, 0)
      performHaptic(HapticKind.ACTION)
    }
    lastInsertedText = null
    lastInsertedSessionId = null
    refreshControls()
  }

  // Each early return means that there is nothing to delete.
  @Suppress("ReturnCount")
  private fun deleteWordBeforeCursor() {
    val ic = currentInputConnection ?: return

    // How many characters before the cursor are searched for the word.
    @Suppress("MagicNumber")
    val before = ic.getTextBeforeCursor(80, 0)?.toString() ?: return
    if (before.isEmpty()) return
    var i = before.length
    while (i > 0 && before[i - 1].isWhitespace()) {
      i -= 1
    }
    while (i > 0 && !before[i - 1].isWhitespace()) {
      i -= 1
    }
    val deleteCount = (before.length - i).coerceAtLeast(1)
    ic.deleteSurroundingText(deleteCount, 0)
  }

  // The numbers are how far a finger moves to start a drag and to move the cursor by one step.
  @Suppress("MagicNumber")
  private fun makeSpacebarButton(
    bg: Int,
    fg: Int,
  ): Button {
    val button =
      makeKeyButton("space", bg, fg) {
        performHaptic(HapticKind.KEY)
        clearUndoState()
        currentInputConnection?.commitText(" ", 1)
      }
    val dragThreshold = dp(14).toFloat()
    val stepWidth = dp(12).toFloat().coerceAtLeast(1f)
    var downX = 0f
    var lastStepX = 0f
    var dragging = false
    button.setOnTouchListener { v, event ->
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          downX = event.x
          lastStepX = event.x
          dragging = false
          v.isPressed = true
          true
        }

        MotionEvent.ACTION_MOVE -> {
          val dxFromDown = event.x - downX
          if (!dragging && abs(dxFromDown) >= dragThreshold) {
            dragging = true
          }
          if (dragging) {
            val delta = event.x - lastStepX
            val steps = (delta / stepWidth).toInt()
            if (steps != 0) {
              lastStepX += steps * stepWidth
              val keyCode = if (steps > 0) KeyEvent.KEYCODE_DPAD_RIGHT else KeyEvent.KEYCODE_DPAD_LEFT
              repeat(abs(steps)) {
                sendDownUpKeyEvents(keyCode)
              }
              performHaptic(HapticKind.KEY)
            }
          }
          true
        }

        MotionEvent.ACTION_UP -> {
          v.isPressed = false
          if (!dragging) v.performClick()
          dragging = false
          true
        }

        MotionEvent.ACTION_CANCEL -> {
          v.isPressed = false
          dragging = false
          true
        }

        else -> {
          false
        }
      }
    }
    return button
  }

  private fun makeDeleteButton(
    bg: Int,
    fg: Int,
  ): Button {
    val button =
      makeKeyButton("⌫", bg, fg) {
        performHaptic(HapticKind.KEY)
        clearUndoState()
        sendDownUpKeyEvents(KeyEvent.KEYCODE_DEL)
      }
    // A whole address is a single whitespace-delimited word.
    if (field != FieldKind.TEXT || !isPlainTextEditor()) return button

    // How far a swipe goes before it deletes a word.
    @Suppress("MagicNumber")
    val swipeWordThreshold = dp(28).toFloat()
    var downX = 0f
    button.setOnTouchListener { v, event ->
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          downX = event.x
          v.isPressed = true
          true
        }

        MotionEvent.ACTION_MOVE -> {
          true
        }

        MotionEvent.ACTION_UP -> {
          v.isPressed = false
          if (downX - event.x >= swipeWordThreshold) {
            clearUndoState()
            deleteWordBeforeCursor()
            performHaptic(HapticKind.ACTION)
          } else {
            v.performClick()
          }
          true
        }

        MotionEvent.ACTION_CANCEL -> {
          v.isPressed = false
          true
        }

        else -> {
          false
        }
      }
    }
    return button
  }

  // A table of duration and amplitude by strength and kind. Early returns mean no vibration.
  @Suppress("CyclomaticComplexMethod", "MagicNumber", "ReturnCount")
  private fun performHaptic(kind: HapticKind) {
    // True non-haptic mode: never touch Vibrator when haptics are off.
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

  private fun validLastText(): String? {
    val text = lastText ?: return null
    return if (System.currentTimeMillis() - lastTextAtMs <= pasteTtlMs) text else null
  }

  private fun showTranscriptionFailure() {
    performHaptic(HapticKind.ERROR)
    showTransientStatus("Transcription failed")
  }

  private fun showTransientStatus(message: String) {
    statusLabel?.text = message
    statusLabel?.visibility = View.VISIBLE
  }

  // The numbers are the text size and the side padding.
  @Suppress("MagicNumber")
  private fun makeBarButton(
    label: String,
    bg: Int,
    fg: Int,
    onClick: () -> Unit,
  ): Button =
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

  // The numbers are the text size and the corner radius.
  @Suppress("MagicNumber")
  private fun makeKeyButton(
    label: String,
    bg: Int,
    fg: Int,
    onClick: () -> Unit,
  ): Button =
    Button(this).apply {
      text = label
      isAllCaps = false
      textSize = 15f
      setPadding(0, 0, 0, 0)
      minHeight = 0
      minimumHeight = 0
      minWidth = 0
      minimumWidth = 0
      background = keyBackground(bg, 6)
      setTextColor(fg)
      setOnClickListener { if (isAttachedToWindow) onClick() }
    }

  private fun keyBackground(
    bg: Int,
    radius: Int,
  ): StateListDrawable {
    fun fill(color: Int) =
      GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
      }

    // Half luminance separates dark keys from light ones.
    @Suppress("MagicNumber")
    val pressed = if (Color.luminance(bg) < 0.5f) "#626269" else "#B9BEC6"
    return StateListDrawable().apply {
      addState(intArrayOf(android.R.attr.state_pressed), fill(Color.parseColor(pressed)))
      addState(intArrayOf(), fill(bg))
    }
  }

  // The number is the corner radius.
  @Suppress("MagicNumber")
  private fun stylePill(
    button: Button?,
    bg: Int,
    fg: Int,
  ) {
    button ?: return
    button.background = keyBackground(bg, 10)
    button.setTextColor(fg)
  }

  private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
