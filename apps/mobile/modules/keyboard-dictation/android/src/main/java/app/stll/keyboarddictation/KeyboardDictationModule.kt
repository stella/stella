package app.stll.keyboarddictation

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.provider.Settings
import android.view.inputmethod.InputMethodManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

// Each default is named by its property.
@Suppress("MagicNumber")
class ChunkRulesRecord : Record {
  @Field var minimumMs: Double = 10_000.0

  @Field var maximumMs: Double = 60_000.0

  @Field var silenceDb: Double = -42.0

  @Field var pauseMs: Double = 1_200.0

  @Field var totalMaxMs: Double = 300_000.0
}

class CloudModelRecord : Record {
  @Field var id: String = ""

  @Field var label: String = ""
}

/**
 * Android counterpart to `KeyboardDictationModule.swift`: bridges the
 * in-process `StellaInputMethodService` and `KeyboardDictationSession` to the
 * shared React Native `KeyboardDictationHost` transcription pipeline.
 */
class KeyboardDictationModule : Module() {
  private val capture: () -> Unit = { sendEvent("onCapture", emptyMap<String, Any>()) }
  private val status: () -> Unit = { sendEvent("onStatus", emptyMap<String, Any>()) }
  private val timer: () -> Unit = { sendEvent("onTimerRequest", emptyMap<String, Any>()) }

  // One definition block declares every function of the module.
  @Suppress("CyclomaticComplexMethod", "LongMethod")
  override fun definition() =
    ModuleDefinition {
      Name("KeyboardDictation")

      Events("onCapture", "onStatus", "onTimerRequest")

      OnCreate {
        appContext.reactContext?.let { KeyboardDictationSession.configure(it) }
        KeyboardDictationSession.onStatus = status
      }

      OnStartObserving("onCapture") {
        KeyboardDictationSession.onCapture = capture
      }
      OnStopObserving("onCapture") {
        if (KeyboardDictationSession.onCapture === capture) KeyboardDictationSession.onCapture = null
      }

      OnStartObserving("onTimerRequest") { KeyboardTimer.attach(timer) }
      OnStopObserving("onTimerRequest") { KeyboardTimer.detach(timer) }
      Function("takeTimerRequest") { KeyboardTimer.take() }
      Function("finishTimerRequest") { id: String, notice: String, chooser: String? ->
        KeyboardTimer.finish(id, notice, chooser)
      }

      OnDestroy {
        KeyboardTimer.detach(timer)
        if (KeyboardDictationSession.onCapture === capture) KeyboardDictationSession.onCapture = null
        if (KeyboardDictationSession.onStatus === status) KeyboardDictationSession.onStatus = null
        KeyboardPins.clear()
      }

      AsyncFunction("openPins") { code: String, ciphertext: String, context: String ->
        KeyboardPins.open(code, ciphertext, context)
      }

      Function("setPins") { json: String? ->
        KeyboardPins.offer(appContext.reactContext, json)
      }

      Function("pinsActive") {
        appContext.reactContext?.let { KeyboardPins.active(it) != null } ?: false
      }

      Function("configure") { _: String ->
        val context = appContext.reactContext ?: return@Function false
        KeyboardDictationSession.configure(context)
      }

      Function("setKeepWarm") { seconds: Int ->
        val context = appContext.reactContext ?: return@Function false
        KeyboardDictationSession.setKeepWarm(context, seconds)
      }

      Function("setLayout") { layout: String ->
        val context = appContext.reactContext ?: return@Function false
        KeyboardDictationSession.setLayout(context, layout)
      }

      Function("setLanguage") { language: String ->
        val context = appContext.reactContext ?: return@Function false
        KeyboardDictationSession.setLanguage(context, language)
      }

      Function("setHaptics") { haptics: String ->
        val context = appContext.reactContext ?: return@Function false
        KeyboardDictationSession.setHaptics(context, haptics)
      }

      Function("setCloudModels") { models: List<CloudModelRecord>, selectedModelId: String? ->
        val context = appContext.reactContext ?: return@Function false
        KeyboardDictationSession.setCloudModels(
          context,
          models.map { CloudModel(id = it.id, label = it.label) },
          selectedModelId,
        )
      }

      Function("setMicrophone") { microphone: String ->
        val context = appContext.reactContext ?: return@Function false
        KeyboardDictationSession.setMicrophone(context, microphone)
      }

      Function("start") { warmSeconds: Int, rules: ChunkRulesRecord ->
        val context = appContext.reactContext ?: return@Function "failed"
        KeyboardDictationSession.start(
          context = context,
          warmSeconds = warmSeconds,
          rules =
            ChunkRules(
              minimumMs = rules.minimumMs.toLong(),
              maximumMs = rules.maximumMs.toLong(),
              silenceDb = rules.silenceDb,
              pauseMs = rules.pauseMs.toLong(),
              totalMaxMs = rules.totalMaxMs.toLong(),
            ),
        )
      }

      Function("endPractice") { KeyboardDictationSession.endPractice() }

      Function("end") {
        KeyboardDictationSession.end()
      }

      Function("claimHandoff") { _: String, _: String ->
        // Android IME records in-process; cold URL handoff is iOS-only.
        false
      }

      Function("startCapture") { jobId: String, language: String, modelId: String? ->
        KeyboardDictationSession.startCapture(jobId, language, modelId)
      }

      Function("stopCapture") { jobId: String ->
        KeyboardDictationSession.stopCapture(jobId)
      }

      Function("cancelCapture") { jobId: String ->
        KeyboardDictationSession.cancelCapture(jobId)
      }

      Function("deliver") { jobId: String, outcome: String, text: String? ->
        KeyboardDictationSession.deliver(jobId, outcome, text)
      }

      Function("takeCaptures") {
        KeyboardDictationSession.takeCaptures()
      }

      Function("status") {
        KeyboardDictationSession.status(appContext.reactContext)
      }

      Function("openInputMethodSettings") {
        val context = appContext.reactContext ?: return@Function false
        val intent =
          Intent(Settings.ACTION_INPUT_METHOD_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
        context.startActivity(intent)
        true
      }

      Function("inputMethodState") {
        val context = appContext.reactContext ?: return@Function null
        val manager = context.getSystemService(InputMethodManager::class.java) ?: return@Function null
        val keyboard = ComponentName(context, StellaInputMethodService::class.java)
        try {
          val current = Settings.Secure.getString(context.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)
          buildMap {
            put("added", manager.enabledInputMethodList.any { it.component == keyboard })
            current?.let { ComponentName.unflattenFromString(it) }?.let { put("selected", it == keyboard) }
          }
        } catch (_: SecurityException) {
          null
        }
      }

      Function("showInputMethodPicker") {
        val context = appContext.reactContext ?: return@Function false
        val imm =
          context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            ?: return@Function false
        imm.showInputMethodPicker()
        true
      }
    }
}
