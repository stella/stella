import ExpoModulesCore

/// The app's half of the stella keyboard (`keyboard-extension/`): the
/// session that keeps the microphone warm, records what the keyboard asks
/// for and keeps the text for it (`KeyboardDictationSession`).
public class KeyboardDictationModule: Module {
  public func definition() -> ModuleDefinition {
    Name("KeyboardDictation")

    Events("onCapture", "onStatus", "onTimer")

    OnCreate {
      let session = KeyboardDictationSession.shared
      session.onCapture = { [weak self] in
        self?.sendEvent("onCapture", [:])
      }
      session.onTimer = { [weak self] in
        self?.sendEvent("onTimer", [:])
      }
      session.onStatus = { [weak self] in
        self?.sendEvent("onStatus", [:])
      }
    }

    Function("configure") { (group: String) -> Bool in
      KeyboardDictationSession.shared.configure(group: group)
    }

    Function("setKeepWarm") { (seconds: Int) -> Bool in
      KeyboardDictationSession.shared.setKeepWarm(seconds: seconds)
    }

    Function("setLanguage") { (language: String) -> Bool in
      KeyboardDictationSession.shared.setLanguage(language)
    }

    Function("setLayout") { (layout: String) -> Bool in
      guard let parsed = KeyboardLayoutChoice(rawValue: layout) else {
        return false
      }
      return KeyboardDictationSession.shared.setLayout(parsed)
    }

    Function("setHaptics") { (haptics: String) -> Bool in
      guard let parsed = KeyboardHapticsChoice(rawValue: haptics) else {
        return false
      }
      return KeyboardDictationSession.shared.setHaptics(parsed)
    }

    Function("setCloudModels") { (models: [CloudModelRecord], selectedModelId: String?) -> Bool in
      KeyboardDictationSession.shared.setCloudModels(
        models.map { KeyboardCloudModel(id: $0.id, label: $0.label) },
        selectedModelId: selectedModelId)
    }

    Function("setMicrophone") { (microphone: String) -> Bool in
      KeyboardDictationSession.shared.setMicrophone(microphone)
    }

    Function("start") { (warmSeconds: Int, rules: ChunkRulesRecord, handoffJobId: String?) -> String in
      KeyboardDictationSession.shared.start(
        warmSeconds: warmSeconds, handoffJobId: handoffJobId,
        rules: KeyboardChunkRules(
          minimumMs: Int64(rules.minimumMs), maximumMs: Int64(rules.maximumMs),
          silenceDb: Float(rules.silenceDb), pauseMs: Int64(rules.pauseMs),
          totalMaxMs: Int64(rules.totalMaxMs))
      ).rawValue
    }

    Function("end") {
      KeyboardDictationSession.shared.end()
    }

    AsyncFunction("openPins") { (code: String, ciphertext: String, context: String) -> String? in
      PinSnapshot.open(code: code, ciphertext: ciphertext, context: context)
    }

    Function("setPins") { (json: String?) -> Bool in
      KeyboardDictationSession.shared.setPins(json)
    }

    Function("pinsActive") { () -> Bool in
      KeyboardDictationSession.shared.pinsActive()
    }

    Function("takeTimer") { () -> String? in
      KeyboardDictationSession.shared.takeTimer()
    }

    Function("finishTimer") { (id: String, started: Bool) in
      KeyboardDictationSession.shared.finishTimer(id: id, started: started)
    }

    Function("claimHandoff") { (jobId: String, language: String) -> Bool in
      KeyboardDictationSession.shared.claimHandoff(jobId: jobId, language: language)
    }

    Function("startCapture") { (jobId: String, language: String, modelId: String?) -> Bool in
      KeyboardDictationSession.shared.startCapture(
        jobId: jobId, language: language, modelId: modelId)
    }

    Function("stopCapture") { (jobId: String) -> Bool in
      KeyboardDictationSession.shared.stopCapture(jobId: jobId)
    }

    Function("cancelCapture") { (jobId: String) -> Bool in
      KeyboardDictationSession.shared.cancelCapture(jobId: jobId)
    }

    Function("deliver") { (jobId: String, outcome: String, text: String?) -> Bool in
      guard let parsed = KeyboardOutcome(rawValue: outcome) else {
        return false
      }
      return KeyboardDictationSession.shared.deliver(jobId: jobId, outcome: parsed, text: text)
    }

    Function("takeCaptures") { () -> [[String: Any]] in
      KeyboardDictationSession.shared.takeCaptures()
    }

    Function("status") { () -> [String: Any] in
      KeyboardDictationSession.shared.status()
    }
  }
}

struct ChunkRulesRecord: Record {
  @Field var minimumMs: Double = 0
  @Field var maximumMs: Double = 0
  @Field var silenceDb: Double = 0
  @Field var pauseMs: Double = 0
  @Field var totalMaxMs: Double = 0
}

struct CloudModelRecord: Record {
  @Field var id: String = ""
  @Field var label: String = ""
}
