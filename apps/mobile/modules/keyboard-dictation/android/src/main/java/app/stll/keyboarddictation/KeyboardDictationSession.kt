package app.stll.keyboarddictation

import android.Manifest
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import java.io.File
import java.util.Locale
import java.util.UUID
import kotlin.math.log10

data class ChunkRules(
  val minimumMs: Long = 10_000L,
  val maximumMs: Long = 60_000L,
  val silenceDb: Double = -42.0,
  val pauseMs: Long = 1_200L,
  val totalMaxMs: Long = 300_000L,
)

data class CapturedPiece(
  val jobId: String,
  val index: Int,
  val uri: String?,
  val language: String,
  val durationMs: Long,
  val last: Boolean,
)

interface KeyboardDeliveryListener {
  fun onPhaseChanged(phase: String, jobId: String?)
  fun onOutcomeDelivered(jobId: String, outcome: String, text: String?)
  fun onSessionEnded()
}

/**
 * Shared in-process dictation session used by both `KeyboardDictationModule`
 * (React Native JS host) and `StellaInputMethodService` (Android IME).
 */
object KeyboardDictationSession {
  private const val PREFS_NAME = "stella_keyboard_dictation"
  private const val KEY_KEEP_WARM = "keepWarmSeconds"
  private const val KEY_LAYOUT = "layout"
  private const val KEY_LANGUAGE = "language"
  private const val KEY_MICROPHONE = "microphone"
  private const val KEY_SEEN_AT = "keyboardSeenAt"
  private const val TICK_INTERVAL_MS = 200L

  val SUPPORTED_LANGUAGES = listOf("auto", "cs", "sk", "en", "de", "pl")
  val SUPPORTED_LAYOUTS = setOf("qwertz", "qwerty")
  val SUPPORTED_MICROPHONES = setOf("built-in", "system")

  @Volatile var onCapture: (() -> Unit)? = null
  @Volatile var onStatus: (() -> Unit)? = null
  @Volatile var deliveryListener: KeyboardDeliveryListener? = null

  private val mainHandler = Handler(Looper.getMainLooper())
  private val pendingCaptures = mutableListOf<CapturedPiece>()

  private var appContext: Context? = null
  private var active = false
  private var phase = "ready"
  private var currentJobId: String? = null
  private var currentLanguage = "auto"
  private var currentRules = ChunkRules()
  private var pieceIndex = 0
  private var jobStartedAtMs = 0L
  private var pieceStartedAtMs = 0L
  private var silenceStartedAtMs: Long? = null
  private var warmUntilMs: Long = 0L

  private var recorder: MediaRecorder? = null
  private var currentFile: File? = null

  private val tickRunnable = object : Runnable {
    override fun run() {
      synchronized(this@KeyboardDictationSession) {
        if (phase != "recording") return
        val now = System.currentTimeMillis()
        val pieceElapsed = now - pieceStartedAtMs
        val totalElapsed = now - jobStartedAtMs
        val amplitude = try {
          recorder?.maxAmplitude ?: 0
        } catch (_: Exception) {
          0
        }
        val db = if (amplitude > 0) 20.0 * log10(amplitude / 32767.0) else -120.0
        if (db <= currentRules.silenceDb) {
          if (silenceStartedAtMs == null) {
            silenceStartedAtMs = now
          }
        } else {
          silenceStartedAtMs = null
        }
        val pausedLongEnough =
          silenceStartedAtMs != null && (now - (silenceStartedAtMs ?: now)) >= currentRules.pauseMs

        when {
          totalElapsed >= currentRules.totalMaxMs -> {
            finishCaptureLocked(cancelled = false)
            return
          }
          pieceElapsed >= currentRules.maximumMs ||
            (pieceElapsed >= currentRules.minimumMs && pausedLongEnough) -> {
            rotatePieceLocked()
          }
        }
      }
      mainHandler.postDelayed(this, TICK_INTERVAL_MS)
    }
  }

  private fun prefs(context: Context): SharedPreferences =
    context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  @Synchronized
  fun configure(context: Context): Boolean {
    appContext = context.applicationContext
    return true
  }

  @Synchronized
  fun markKeyboardSeen(context: Context) {
    appContext = context.applicationContext
    prefs(context).edit().putLong(KEY_SEEN_AT, System.currentTimeMillis()).apply()
    emitStatus()
  }

  @Synchronized
  fun setKeepWarm(context: Context, seconds: Int): Boolean {
    appContext = context.applicationContext
    prefs(context).edit().putInt(KEY_KEEP_WARM, seconds).apply()
    emitStatus()
    return true
  }

  @Synchronized
  fun setLayout(context: Context, layout: String): Boolean {
    if (!SUPPORTED_LAYOUTS.contains(layout)) return false
    appContext = context.applicationContext
    prefs(context).edit().putString(KEY_LAYOUT, layout).apply()
    emitStatus()
    return true
  }

  @Synchronized
  fun getLayout(context: Context): String {
    val saved = prefs(context).getString(KEY_LAYOUT, null)
    if (saved != null && SUPPORTED_LAYOUTS.contains(saved)) return saved
    val lang = Locale.getDefault().language.lowercase(Locale.ROOT)
    return if (lang == "cs" || lang == "sk") "qwertz" else "qwerty"
  }

  @Synchronized
  fun setMicrophone(context: Context, microphone: String): Boolean {
    if (!SUPPORTED_MICROPHONES.contains(microphone)) return false
    appContext = context.applicationContext
    prefs(context).edit().putString(KEY_MICROPHONE, microphone).apply()
    return true
  }

  @Synchronized
  fun getLanguage(context: Context): String {
    val saved = prefs(context).getString(KEY_LANGUAGE, "auto")
    return if (saved != null && SUPPORTED_LANGUAGES.contains(saved)) saved else "auto"
  }

  @Synchronized
  fun cycleLanguage(context: Context): String {
    val current = getLanguage(context)
    val nextIndex = (SUPPORTED_LANGUAGES.indexOf(current) + 1) % SUPPORTED_LANGUAGES.size
    val next = SUPPORTED_LANGUAGES[nextIndex]
    prefs(context).edit().putString(KEY_LANGUAGE, next).apply()
    return next
  }

  fun isHostAttached(): Boolean = onCapture != null

  fun hasRecordPermission(context: Context): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED

  @Synchronized
  fun start(context: Context, warmSeconds: Int, rules: ChunkRules): String {
    appContext = context.applicationContext
    if (!hasRecordPermission(context)) {
      return "denied"
    }
    currentRules = rules
    prefs(context).edit().putInt(KEY_KEEP_WARM, warmSeconds).apply()
    active = true
    warmUntilMs = System.currentTimeMillis() + warmSeconds * 1000L
    if (phase != "recording" && phase != "transcribing") {
      phase = "ready"
    }
    emitStatus()
    return "started"
  }

  @Synchronized
  fun end() {
    if (phase == "recording") {
      finishCaptureLocked(cancelled = true)
    }
    active = false
    phase = "ready"
    currentJobId = null
    warmUntilMs = 0L
    emitStatus()
    mainHandler.post { deliveryListener?.onSessionEnded() }
  }

  @Synchronized
  fun startCaptureFromIme(context: Context): String? {
    appContext = context.applicationContext
    if (!hasRecordPermission(context)) return null
    val jobId = UUID.randomUUID().toString()
    val language = getLanguage(context)
    return if (startCapture(jobId, language)) jobId else null
  }

  @Synchronized
  fun startCapture(jobId: String, language: String): Boolean {
    val ctx = appContext ?: return false
    if (!hasRecordPermission(ctx)) return false
    if (phase == "recording") {
      finishCaptureLocked(cancelled = true)
    }
    val validLanguage = if (SUPPORTED_LANGUAGES.contains(language)) language else "auto"
    currentJobId = jobId
    currentLanguage = validLanguage
    pieceIndex = 0
    jobStartedAtMs = System.currentTimeMillis()
    active = true
    if (!beginRecorderLocked(ctx)) {
      currentJobId = null
      phase = "ready"
      emitStatus()
      return false
    }
    phase = "recording"
    mainHandler.removeCallbacks(tickRunnable)
    mainHandler.postDelayed(tickRunnable, TICK_INTERVAL_MS)
    emitStatus()
    return true
  }

  @Synchronized
  fun stopCapture(jobId: String): Boolean {
    if (phase != "recording" || currentJobId != jobId) return false
    finishCaptureLocked(cancelled = false)
    return true
  }

  @Synchronized
  fun stopCurrentCapture(): Boolean {
    val jobId = currentJobId ?: return false
    return stopCapture(jobId)
  }

  @Synchronized
  fun cancelCapture(jobId: String): Boolean {
    if (currentJobId != jobId) return false
    if (phase == "recording") {
      finishCaptureLocked(cancelled = true)
    } else {
      phase = "ready"
      currentJobId = null
      emitStatus()
    }
    return true
  }

  @Synchronized
  fun cancelCurrentCapture(): Boolean {
    val jobId = currentJobId ?: return false
    return cancelCapture(jobId)
  }

  @Synchronized
  fun deliver(jobId: String, outcome: String, text: String?): Boolean {
    if (currentJobId != jobId) {
      return false
    }
    phase = "ready"
    currentJobId = null
    emitStatus()
    mainHandler.post {
      deliveryListener?.onOutcomeDelivered(jobId, outcome, text)
    }
    return true
  }

  @Synchronized
  fun takeCaptures(): List<Map<String, Any>> {
    val taken = pendingCaptures.map { piece ->
      buildMap<String, Any> {
        put("jobId", piece.jobId)
        put("index", piece.index)
        if (piece.uri != null) {
          put("uri", piece.uri)
        }
        put("language", piece.language)
        put("durationMs", piece.durationMs)
        put("last", piece.last)
      }
    }
    pendingCaptures.clear()
    return taken
  }

  @Synchronized
  fun status(context: Context?): Map<String, Any> {
    val ctx = context?.applicationContext ?: appContext
    val keepWarmSeconds = ctx?.let { prefs(it).getInt(KEY_KEEP_WARM, 0) } ?: 0
    val seenAt = ctx?.let { prefs(it).getLong(KEY_SEEN_AT, -1L) } ?: -1L
    val layout = ctx?.let { prefs(it).getString(KEY_LAYOUT, null) }
    return buildMap {
      put("active", active)
      put("phase", phase)
      put("keepWarmSeconds", keepWarmSeconds)
      if (active) {
        put("warmUntil", warmUntilMs.toDouble())
      }
      currentJobId?.let { put("jobId", it) }
      if (seenAt > 0L) {
        put("keyboardSeenAt", seenAt.toDouble())
      }
      if (layout != null && SUPPORTED_LAYOUTS.contains(layout)) {
        put("layout", layout)
      }
    }
  }

  private fun beginRecorderLocked(context: Context): Boolean {
    val dir = File(context.cacheDir, "keyboard-dictation")
    if (!dir.exists()) dir.mkdirs()
    val jobId = currentJobId ?: return false
    val outFile = File(dir, "$jobId-$pieceIndex.m4a")
    val micPref = prefs(context).getString(KEY_MICROPHONE, "built-in")
    val audioSource = if (micPref == "system") {
      MediaRecorder.AudioSource.VOICE_RECOGNITION
    } else {
      MediaRecorder.AudioSource.MIC
    }

    val mediaRecorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      MediaRecorder(context)
    } else {
      @Suppress("DEPRECATION")
      MediaRecorder()
    }
    return try {
      mediaRecorder.setAudioSource(audioSource)
      mediaRecorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
      mediaRecorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
      mediaRecorder.setAudioSamplingRate(16_000)
      mediaRecorder.setAudioEncodingBitRate(32_000)
      mediaRecorder.setAudioChannels(1)
      mediaRecorder.setOutputFile(outFile.absolutePath)
      mediaRecorder.prepare()
      mediaRecorder.start()
      recorder = mediaRecorder
      currentFile = outFile
      pieceStartedAtMs = System.currentTimeMillis()
      silenceStartedAtMs = null
      true
    } catch (_: Exception) {
      try {
        mediaRecorder.release()
      } catch (_: Exception) {}
      outFile.delete()
      false
    }
  }

  private fun stopRecorderLocked(): Pair<File?, Long> {
    val elapsed = (System.currentTimeMillis() - pieceStartedAtMs).coerceAtLeast(0L)
    val file = currentFile
    val activeRecorder = recorder
    recorder = null
    currentFile = null
    if (activeRecorder != null) {
      try {
        activeRecorder.stop()
      } catch (_: Exception) {
        file?.delete()
      } finally {
        try {
          activeRecorder.release()
        } catch (_: Exception) {}
      }
    }
    val validFile = if (file != null && file.exists() && file.length() > 0L) file else null
    return Pair(validFile, elapsed)
  }

  private fun rotatePieceLocked() {
    val ctx = appContext ?: return
    val jobId = currentJobId ?: return
    val (file, durationMs) = stopRecorderLocked()
    if (file != null) {
      pendingCaptures.add(
        CapturedPiece(
          jobId = jobId,
          index = pieceIndex,
          uri = file.toURI().toString(),
          language = currentLanguage,
          durationMs = durationMs,
          last = false,
        ),
      )
      pieceIndex += 1
      emitCapture()
    }
    if (!beginRecorderLocked(ctx)) {
      finishCaptureLocked(cancelled = false)
    }
  }

  private fun finishCaptureLocked(cancelled: Boolean) {
    mainHandler.removeCallbacks(tickRunnable)
    val jobId = currentJobId
    val (file, durationMs) = stopRecorderLocked()
    if (cancelled || jobId == null) {
      file?.delete()
      phase = "ready"
      currentJobId = null
      emitStatus()
      return
    }
    pendingCaptures.add(
      CapturedPiece(
        jobId = jobId,
        index = pieceIndex,
        uri = file?.toURI()?.toString(),
        language = currentLanguage,
        durationMs = durationMs,
        last = true,
      ),
    )
    phase = "transcribing"
    emitCapture()
    emitStatus()
  }

  private fun emitCapture() {
    mainHandler.post { onCapture?.invoke() }
  }

  private fun emitStatus() {
    val currentPhase = phase
    val jobId = currentJobId
    mainHandler.post {
      onStatus?.invoke()
      deliveryListener?.onPhaseChanged(currentPhase, jobId)
    }
  }
}
