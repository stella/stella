import ExpoModulesCore
import Foundation

/// Lets the app hand the native side the key its Lock Screen buttons act
/// with, and take it back at sign-out.
public class TimerActionsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TimerActions")

    Function("configure") { (serverUrl: String, deviceId: String, key: String, expiresAt: Double) -> Bool in
      TimerActionsStore.save(
        TimerActionsConfiguration(serverUrl: serverUrl, deviceId: deviceId, key: key, expiresAt: expiresAt, generation: UUID())
      )
    }

    Function("expiry") { (serverUrl: String, deviceId: String) -> Double in
      guard let configuration = TimerActionsStore.load(),
        configuration.serverUrl == serverUrl, configuration.deviceId == deviceId
      else { return 0 }
      return configuration.expiresAt
    }

    Function("clear") {
      TimerActionsStore.clear()
    }
  }
}
