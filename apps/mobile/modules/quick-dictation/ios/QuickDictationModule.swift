import ExpoModulesCore
import UIKit

/// The app's side of a dictation recorded outside its screens: the
/// configuration it hands over at sign-in, the finished dictation it takes
/// to transcribe, and the copy its sheet offers.
public class QuickDictationModule: Module {
  private var observer: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("QuickDictation")

    Events("onChange")

    OnStartObserving { [self] in
      self.observer = NotificationCenter.default.addObserver(
        forName: QuickDictationSession.changed,
        object: nil,
        queue: nil
      ) { [weak self] notification in
        let phase = notification.userInfo?["phase"] as? String
        self?.sendEvent("onChange", ["phase": phase ?? QuickDictationPhase.idle.rawValue])
      }
    }

    OnStopObserving {
      if let observer = self.observer {
        NotificationCenter.default.removeObserver(observer)
      }
      self.observer = nil
    }

    // Defaults are safe from any thread; nothing else here touches them.
    Function("configure") { (configuration: String) -> Bool in
      QuickDictationStore.save(Data(configuration.utf8))
    }

    AsyncFunction("clear") { () async throws in
      try await QuickDictationSession.shared.cancel(signingOut: true)
    }

    AsyncFunction("hold") { () async -> String in
      await MainActor.run { QuickDictationSession.shared.holdStarts().rawValue }
    }

    AsyncFunction("release") { () async in
      await MainActor.run { QuickDictationSession.shared.allowStarts() }
    }

    AsyncFunction("phase") { () async -> String in
      await MainActor.run { QuickDictationSession.shared.phase.rawValue }
    }

    AsyncFunction("take") { (id: String) async throws -> [String]? in
      try await QuickDictationSession.shared.take(reader: id)?.map(\.absoluteString)
    }

    AsyncFunction("discard") { (id: String) async throws in
      try await QuickDictationSession.shared.discard(reader: id)
    }

    AsyncFunction("copy") { (text: String) async in
      await MainActor.run { UIPasteboard.general.string = text }
    }
  }
}
