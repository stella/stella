import UIKit

/// Places a full-window system blur over the app when it resigns active so
/// privileged matters and client data are not captured in iOS App Switcher
/// snapshots.
@MainActor
final class DevicePrivacyShield {
  static let shared = DevicePrivacyShield()

  private static let blurEnabledKey = "app.stll.devicePrivacy.blurEnabled"
  private static let overlayTag = 0x57E11A

  private init() {}

  var isBlurEnabled: Bool {
    UserDefaults.standard.bool(forKey: Self.blurEnabledKey)
  }

  func setBlurEnabled(_ enabled: Bool) {
    UserDefaults.standard.set(enabled, forKey: Self.blurEnabledKey)
    if !enabled {
      hide()
    }
  }

  func show() {
    guard isBlurEnabled else {
      return
    }
    for window in activeWindows() {
      if window.viewWithTag(Self.overlayTag) != nil {
        continue
      }
      let blur = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterial))
      blur.frame = window.bounds
      blur.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      blur.tag = Self.overlayTag
      window.addSubview(blur)
    }
  }

  func hide() {
    for window in activeWindows() {
      window.viewWithTag(Self.overlayTag)?.removeFromSuperview()
    }
  }

  private func activeWindows() -> [UIWindow] {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
  }
}
