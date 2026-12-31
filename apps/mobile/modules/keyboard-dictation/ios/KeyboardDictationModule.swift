import ExpoModulesCore
import UIKit

/// The app's half of the stella keyboard (`keyboard-extension/`): the
/// session that keeps the microphone warm, records what the keyboard asks
/// for and keeps the text for it (`KeyboardDictationSession`).
public class KeyboardDictationModule: Module {
  public func definition() -> ModuleDefinition {
    Name("KeyboardDictation")

    Events("onCapture", "onStatus", "onInputModeChange")
    OnAppEntersBackground { session.endPractice() }
    OnStartObserving("onInputModeChange") { [weak self] in self?.observeInputMode() }
    OnStopObserving("onInputModeChange") { [weak self] in self?.stopObservingInputMode() }
    OnDestroy { [weak self] in
      session.endPractice()
      self?.stopObservingInputMode()
    }
    Function("keyboardAdded", Self.keyboardAdded)
    Function("startPractice", Self.startPractice)
    Function("endPractice") { session.endPractice() }

    OnCreate { [self] in
      listen()
    }

    Function("configure") { (group: String) in session.configure(group: group) }
    Function("setKeepWarm") { (seconds: Int) in session.setKeepWarm(seconds: seconds) }
    Function("setLanguage") { (language: String) in session.setLanguage(language) }
    Function("setLayout") { (layout: String) in
      KeyboardLayoutChoice(rawValue: layout).map(session.setLayout) ?? false
    }
    Function("setHaptics") { (haptics: String) in
      KeyboardHapticsChoice(rawValue: haptics).map(session.setHaptics) ?? false
    }
    Function("setCloudModels") { (models: [CloudModelRecord], selectedModelId: String?) in
      session.setCloudModels(models.map(\.model), selectedModelId: selectedModelId)
    }
    Function("setMicrophone") { (microphone: String) in session.setMicrophone(microphone) }

    Function("start", Self.start)
    Function("end") { session.end() }
    Function("status") { session.status() }

    AsyncFunction("openPins") { (code: String, ciphertext: String, context: String) in
      PinSnapshot.open(code: code, ciphertext: ciphertext, context: context)
    }
    Function("setPins") { (json: String?) in session.setPins(json) }
    Function("pinsActive") { session.pinsActive() }

    Function("claimHandoff") { (jobId: String, language: String) in
      session.claimHandoff(jobId: jobId, language: language)
    }
    Function("startCapture") { (jobId: String, language: String, modelId: String?) in
      session.startCapture(jobId: jobId, language: language, modelId: modelId)
    }
    Function("stopCapture") { (jobId: String) in session.stopCapture(jobId: jobId) }
    Function("cancelCapture") { (jobId: String) in session.cancelCapture(jobId: jobId) }
    Function("takeCaptures") { session.takeCaptures() }
    Function("deliver", Self.deliver)
  }

  private static func keyboardAdded() -> Bool? {
    guard let identifier = Bundle.main.bundleIdentifier,
          let list = UserDefaults.standard.stringArray(forKey: "AppleKeyboards"),
          !list.isEmpty else { return nil }
    return list.contains(identifier + ".keyboard")
  }

  private static func startPractice(rules: ChunkRulesRecord, seconds: Int) -> Bool {
    session.start(
      warmSeconds: 0, handoffJobId: nil, rules: rules.rules, practiceSeconds: seconds
    ) == .started
  }

  private static func start(warmSeconds: Int, rules: ChunkRulesRecord,
                            handoffJobId: String?) -> String
  {
    session.start(warmSeconds: warmSeconds, handoffJobId: handoffJobId, rules: rules.rules)
      .rawValue
  }

  private static func deliver(jobId: String, outcome: String, text: String?) -> Bool {
    guard let outcome = KeyboardOutcome(rawValue: outcome) else {
      return false
    }
    return session.deliver(jobId: jobId, outcome: outcome, text: text)
  }

  private var inputModeObserver: NSObjectProtocol?

  private func stopObservingInputMode() {
    if let observer = inputModeObserver {
      NotificationCenter.default.removeObserver(observer)
      inputModeObserver = nil
    }
  }

  private func observeInputMode() {
    stopObservingInputMode()
    inputModeObserver = NotificationCenter.default.addObserver(
      forName: UITextInputMode.currentInputModeDidChangeNotification, object: nil, queue: .main
    ) { [weak self] _ in
      self?.sendEvent("onInputModeChange", [:])
    }
  }

  private func listen() {
    session.onCapture = { [weak self] in
      self?.sendEvent("onCapture", [:])
    }
    session.onStatus = { [weak self] in
      self?.sendEvent("onStatus", [:])
    }
  }
}

/// The one session, read when a call needs it.
private var session: KeyboardDictationSession {
  .shared
}

struct ChunkRulesRecord: Record {
  @Field var minimumMs: Double = 0
  @Field var maximumMs: Double = 0
  @Field var silenceDb: Double = 0
  @Field var pauseMs: Double = 0
  @Field var totalMaxMs: Double = 0

  var rules: KeyboardChunkRules {
    KeyboardChunkRules(
      minimumMs: Int64(minimumMs), maximumMs: Int64(maximumMs), silenceDb: Float(silenceDb),
      pauseMs: Int64(pauseMs), totalMaxMs: Int64(totalMaxMs)
    )
  }
}

struct CloudModelRecord: Record {
  @Field var id: String = ""
  @Field var label: String = ""

  var model: KeyboardCloudModel {
    KeyboardCloudModel(id: id, label: label)
  }
}
