import ExpoModulesCore
import LocalAuthentication

/// Biometric/passcode authentication and App Switcher privacy shield.
public class DevicePrivacyModule: Module {
  public func definition() -> ModuleDefinition {
    Name("DevicePrivacy")

    Function("canAuthenticate") { () -> Bool in
      let context = LAContext()
      var error: NSError?
      return context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error)
    }

    Function("lockMethod") { () -> String in
      let context = LAContext()
      guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else {
        return "passcode"
      }
      switch context.biometryType {
      case .faceID: return "face"
      case .touchID: return "touch"
      default: return "passcode"
      }
    }

    AsyncFunction("authenticate") { (reason: String, promise: Promise) in
      let context = LAContext()
      var error: NSError?
      guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
        promise.resolve(false)
        return
      }
      context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, _ in
        promise.resolve(success)
      }
    }

    Function("setShieldLanguage") { (language: String) in
      Task { @MainActor in
        DevicePrivacyShield.shared.language = language
      }
    }

    Function("setPrivacyBlurEnabled") { (enabled: Bool) in
      Task { @MainActor in
        DevicePrivacyShield.shared.setBlurEnabled(enabled)
      }
    }
  }
}
