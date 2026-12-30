import ExpoModulesCore
import UIKit

public class RecycledViewsAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _: UIApplication,
    didFinishLaunchingWithOptions _: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let cleared = RecycledViewLinks.clearOnRecycle(NSClassFromString("RCTViewComponentView"))
    assert(cleared, "RCTViewComponentView no longer has prepareForRecycle")
    return true
  }
}
