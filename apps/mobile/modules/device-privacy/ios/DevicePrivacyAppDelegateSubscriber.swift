import ExpoModulesCore
import UIKit

public class DevicePrivacyAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func applicationWillResignActive(_ application: UIApplication) {
    Task { @MainActor in
      DevicePrivacyShield.shared.show()
    }
  }

  public func applicationDidBecomeActive(_ application: UIApplication) {
    Task { @MainActor in
      DevicePrivacyShield.shared.hide()
    }
  }
}
