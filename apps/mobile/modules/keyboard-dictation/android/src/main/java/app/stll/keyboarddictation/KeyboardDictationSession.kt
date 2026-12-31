package app.stll.keyboarddictation

import android.Manifest
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.util.Locale
import java.util.UUID

// Each default is named by its property.
@Suppress("MagicNumber")
data class ChunkRules(
  val minimumMs: Long = 10_000L,
  val maximumMs: Long = 60_000L,
  val silenceDb: Double = -42.0,
  val pauseMs: Long = 1_200L,
  val totalMaxMs: Long = 300_000L,
)

data class CloudModel(
  val id: String,
  val label: String,
)

data class CapturedPiece(
  val jobId: String,
  val index: Int,
  val uri: String?,
  val language: String,
  val modelId: String? = null,
  val durationMs: Long,
  val last: Boolean,
  /** Something may have been said here, and no audio of it was kept. */
  val lost: Boolean = false,
  val cancelled: Boolean = false,
)

interface KeyboardDeliveryListener {
  fun onPhaseChanged(
    phase: String,
    jobId: String?,
  )

  fun onOutcomeDelivered(
    jobId: String,
    outcome: String,
    text: String?,
  )

  fun onSessionEnded()
}

/**
 * Shared in-process dictation session used by both `KeyboardDictationModule`
 * (React Native JS host) and `StellaInputMethodService` (Android IME).
 *
 * The app and the keyboard share this one session, so its functions share its lock.
 */
@Suppress("TooManyFunctions")
object KeyboardDictationSession {
  private const val PREFS_NAME = "stella_keyboard_dictation"
  private const val KEY_KEEP_WARM = "keepWarmSeconds"
  private const val KEY_LAYOUT = "layout"
  private const val KEY_LAST_STRENGTH = "lastStrength"
  private const val KEY_HAPTICS = "haptics"
  private const val KEY_CLOUD_MODELS = "cloudModels"
  private const val KEY_CLOUD_MODEL_ID = "cloudModelId"
  private const val KEY_LANGUAGE = "language"
  private const val KEY_MICROPHONE = "microphone"
  private const val KEY_SEEN_AT = "keyboardSeenAt"
  private const val TICK_INTERVAL_MS = 100L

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
  private var insertion: Map<String, Any>? = null

  @Synchronized
  fun inserted(jobId: String) {
    insertion = mapOf("jobId" to jobId, "at" to System.currentTimeMillis().toDouble())
    emitStatus()
  }

  private var currentRules = ChunkRules()
  private var warmUntilMs: Long = 0L

  private var capture: KeyboardCapture? = null
  private var recordings: File? = null

  private val tickRunnable =
    object : Runnable {
      override fun run() {
        synchronized(this@KeyboardDictationSession) {
          val pieces = capture?.tick(System.currentTimeMillis()) ?: return
          handOverLocked(pieces)
          if (capture != null) scheduleTickLocked()
        }
      }
    }

  // ktlint keeps an expression body of this length on one line.
  @Suppress("MaxLineLength")
  private fun prefs(context: Context): SharedPreferences = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  @Synchronized
  fun configure(context: Context): Boolean {
    appContext = context.applicationContext
    recordingsLocked(context)
    return true
  }

  @Synchronized
  fun markKeyboardSeen(context: Context) {
    appContext = context.applicationContext
    prefs(context).edit().putLong(KEY_SEEN_AT, System.currentTimeMillis()).apply()
    emitStatus()
  }

  @Synchronized
  fun setKeepWarm(
    context: Context,
    seconds: Int,
  ): Boolean {
    appContext = context.applicationContext
    prefs(context).edit().putInt(KEY_KEEP_WARM, seconds).apply()
    emitStatus()
    return true
  }

  @Synchronized
  fun setLayout(
    context: Context,
    layout: String,
  ): Boolean {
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
  fun setHaptics(
    context: Context,
    haptics: String,
  ): Boolean {
    val settings = prefs(context)
    val next =
      HapticPreference(getHaptics(context), settings.getString(KEY_LAST_STRENGTH, null))
        .change(haptics) ?: return false
    appContext = context.applicationContext
    val edit = settings.edit().putString(KEY_HAPTICS, next.strength)
    if (next.remembered != null) edit.putString(KEY_LAST_STRENGTH, next.remembered)
    edit.apply()
    if (next.strength != "off") context.performHaptic(HapticKind.KEY)
    emitStatus()
    return true
  }

  @Synchronized
  fun getHaptics(context: Context): String {
    val saved = prefs(context).getString(KEY_HAPTICS, null)
    return if (saved != null && HapticPreference.supported.contains(saved)) saved else "off"
  }

  @Synchronized
  fun setCloudModels(
    context: Context,
    models: List<CloudModel>,
    selectedModelId: String?,
  ): Boolean {
    appContext = context.applicationContext
    val sanitized =
      models.mapNotNull { model ->
        val id = model.id.trim()
        val label = model.label.trim()
        if (id.isEmpty() || label.isEmpty()) null else CloudModel(id = id, label = label)
      }
    val json = JSONArray()
    for (model in sanitized) {
      val obj = JSONObject()
      obj.put("id", model.id)
      obj.put("label", model.label)
      json.put(obj)
    }
    val trimmedSelected = selectedModelId?.trim()?.takeIf { it.isNotEmpty() }
    val validSelected = trimmedSelected?.takeIf { id -> sanitized.any { it.id == id } }
    val editor = prefs(context).edit().putString(KEY_CLOUD_MODELS, json.toString())
    if (validSelected != null) {
      editor.putString(KEY_CLOUD_MODEL_ID, validSelected)
    } else {
      editor.remove(KEY_CLOUD_MODEL_ID)
    }
    editor.apply()
    emitStatus()
    return true
  }

  @Synchronized
  fun getCloudModels(context: Context): List<CloudModel> {
    val raw = prefs(context).getString(KEY_CLOUD_MODELS, null) ?: return emptyList()
    return try {
      val array = JSONArray(raw)
      buildList {
        for (i in 0 until array.length()) {
          val obj = array.optJSONObject(i) ?: continue
          val id = obj.optString("id", "").trim()
          val label = obj.optString("label", "").trim()
          if (id.isNotEmpty() && label.isNotEmpty()) {
            add(CloudModel(id = id, label = label))
          }
        }
      }
    } catch (_: Exception) {
      emptyList()
    }
  }

  @Synchronized
  fun getSelectedCloudModelId(context: Context): String? {
    val saved =
      prefs(context).getString(KEY_CLOUD_MODEL_ID, null)?.trim()?.takeIf { it.isNotEmpty() }
        ?: return null
    val models = getCloudModels(context)
    return if (models.any { it.id == saved }) saved else null
  }

  @Synchronized
  fun setMicrophone(
    context: Context,
    microphone: String,
  ): Boolean {
    if (!SUPPORTED_MICROPHONES.contains(microphone)) return false
    appContext = context.applicationContext
    prefs(context).edit().putString(KEY_MICROPHONE, microphone).apply()
    return true
  }

  @Synchronized
  fun setLanguage(
    context: Context,
    language: String,
  ): Boolean {
    if (language !in SUPPORTED_LANGUAGES) return false
    prefs(context).edit().putString(KEY_LANGUAGE, language).apply()
    emitStatus()
    return true
  }

  @Synchronized
  private fun getLanguage(context: Context): String {
    val saved = prefs(context).getString(KEY_LANGUAGE, "auto")
    return if (saved != null && SUPPORTED_LANGUAGES.contains(saved)) saved else "auto"
  }

  fun isHostAttached(): Boolean = onCapture != null

  fun hasRecordPermission(context: Context): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED

  // The number is the milliseconds in a second.
  @Suppress("MagicNumber")
  @Synchronized
  fun start(
    context: Context,
    warmSeconds: Int,
    rules: ChunkRules,
  ): String {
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
  fun endPractice() {
    insertion = null
  }

  @Synchronized
  fun end() {
    insertion = null
    if (phase == "recording") {
      cancelCaptureLocked()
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
    if (phase != "ready" || !isHostAttached() || !hasRecordPermission(context)) return null
    val jobId = UUID.randomUUID().toString()
    val language = getLanguage(context)
    val modelId = getSelectedCloudModelId(context)
    return if (startCapture(jobId, language, modelId)) jobId else null
  }

  // Each early return refuses a capture that cannot start.
  @Suppress("ReturnCount")
  @Synchronized
  fun startCapture(
    jobId: String,
    language: String,
    modelId: String? = null,
  ): Boolean {
    val ctx = appContext ?: return false
    if (!hasRecordPermission(ctx)) return false
    if (phase == "recording") {
      cancelCaptureLocked()
    }
    val request =
      KeyboardCapture.Request(
        jobId = jobId,
        language = if (SUPPORTED_LANGUAGES.contains(language)) language else "auto",
        modelId = modelId?.trim()?.takeIf { it.isNotEmpty() } ?: getSelectedCloudModelId(ctx),
        rules = currentRules,
      )
    val now = System.currentTimeMillis()
    val started = KeyboardCapture(request, startedAtMs = now) { index -> openRecorder(ctx, "$jobId-$index.m4a") }
    active = true
    if (!started.open(now)) {
      currentJobId = null
      phase = "ready"
      emitStatus()
      return false
    }
    capture = started
    currentJobId = jobId
    phase = "recording"
    scheduleTickLocked()
    emitStatus()
    return true
  }

  @Synchronized
  fun stopCapture(jobId: String): Boolean {
    val current = capture?.takeIf { currentJobId == jobId } ?: return false
    val last = current.finish(System.currentTimeMillis())
    handOverLocked(listOf(last))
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
      cancelCaptureLocked()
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
  fun deliver(
    jobId: String,
    outcome: String,
    text: String?,
  ): Boolean {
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
    val taken =
      pendingCaptures.map { piece ->
        buildMap<String, Any> {
          put("jobId", piece.jobId)
          put("index", piece.index)
          if (piece.uri != null) {
            put("uri", piece.uri)
          }
          put("language", piece.language)
          if (!piece.modelId.isNullOrEmpty()) {
            put("modelId", piece.modelId)
          }
          put("durationMs", piece.durationMs)
          put("last", piece.last)
          if (piece.lost) put("lost", true)
          if (piece.cancelled) put("cancelled", true)
        }
      }
    pendingCaptures.clear()
    return taken
  }

  // Each branch adds one optional field.
  @Suppress("CyclomaticComplexMethod")
  @Synchronized
  fun status(context: Context?): Map<String, Any> {
    val ctx = context?.applicationContext ?: appContext
    val keepWarmSeconds = ctx?.let { prefs(it).getInt(KEY_KEEP_WARM, 0) } ?: 0
    val seenAt = ctx?.let { prefs(it).getLong(KEY_SEEN_AT, -1L) } ?: -1L
    val layout = ctx?.let { prefs(it).getString(KEY_LAYOUT, null) }
    val haptics = ctx?.let { getHaptics(it) } ?: "off"
    val selectedModelId = ctx?.let { getSelectedCloudModelId(it) }
    return buildMap {
      put("active", active)
      put("phase", phase)
      ctx?.let { put("language", getLanguage(it)) }
      put("keepWarmSeconds", keepWarmSeconds)
      if (active) {
        put("warmUntil", warmUntilMs.toDouble())
      }
      currentJobId?.let { put("jobId", it) }
      insertion?.let { put("inserted", it) }
      if (seenAt > 0L) {
        put("keyboardSeenAt", seenAt.toDouble())
      }
      if (layout != null && SUPPORTED_LAYOUTS.contains(layout)) {
        put("layout", layout)
      }
      put("haptics", haptics)
      if (selectedModelId != null) {
        put("selectedModelId", selectedModelId)
      }
    }
  }

  /**
   * Where recordings go. The first use in a process empties it, before anything
   * records, so all it removes is what an earlier process left.
   */
  private fun recordingsLocked(context: Context): File =
    recordings ?: File(context.cacheDir, "keyboard-dictation").also {
      it.deleteRecursively()
      recordings = it
    }

  /** The recorder writing to a new file, or null when the microphone does not open. */
  private fun openRecorder(
    context: Context,
    name: String,
  ): PieceRecorder? {
    val dir = recordingsLocked(context)
    if (!dir.exists()) dir.mkdirs()
    val micPref = prefs(context).getString(KEY_MICROPHONE, "built-in")
    val audioSource =
      if (micPref == "system") {
        MediaRecorder.AudioSource.VOICE_RECOGNITION
      } else {
        MediaRecorder.AudioSource.MIC
      }
    return MediaPieceRecorder.open(context, audioSource, File(dir, name))
  }

  /** One tick is ever waiting, also when a tick under way meets a new capture. */
  private fun scheduleTickLocked() {
    mainHandler.removeCallbacks(tickRunnable)
    mainHandler.postDelayed(tickRunnable, TICK_INTERVAL_MS)
  }

  private fun handOverLocked(pieces: List<CapturedPiece>) {
    if (pieces.isEmpty()) return
    pendingCaptures.addAll(pieces)
    emitCapture()
    if (pieces.last().last) {
      mainHandler.removeCallbacks(tickRunnable)
      capture = null
      phase = "transcribing"
      emitStatus()
    }
  }

  private fun cancelCaptureLocked() {
    mainHandler.removeCallbacks(tickRunnable)
    val jobId = currentJobId
    val marker = capture?.cancel()
    capture = null
    if (marker != null) {
      // Drop queued audio and release any partial job already claimed by JS.
      pendingCaptures.removeAll { piece ->
        if (piece.jobId != jobId) return@removeAll false
        piece.uri?.let { File(URI(it)).delete() }
        true
      }
      pendingCaptures.add(marker)
      emitCapture()
    }
    phase = "ready"
    currentJobId = null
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
