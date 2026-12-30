import ObjectiveC
import UIKit

/// When iOS counts a navigation bar's accessibility elements, it makes the bar
/// the `accessibilityContainer` of the views inside a header button. React
/// Native recycles those views without clearing it. Reused around the bar, such
/// a view closes a circle that iOS then follows without end.
enum RecycledViewLinks {
  private static let recycle = NSSelectorFromString("prepareForRecycle")

  /// Makes `viewClass` clear the container whenever a view is recycled.
  /// Returns false when the class has no such method to extend.
  @discardableResult
  static func clearOnRecycle(_ viewClass: AnyClass?) -> Bool {
    guard let viewClass, let method = class_getInstanceMethod(viewClass, recycle) else {
      return false
    }
    typealias Recycle = @convention(c) (AnyObject, Selector) -> Void
    let original = unsafeBitCast(method_getImplementation(method), to: Recycle.self)
    let clearing: @convention(block) (UIView) -> Void = { view in
      original(view, recycle)
      // Without one of its own, a view answers with its superview. Swift hides
      // the property on views, so it is set by name.
      view.setValue(nil, forKey: "accessibilityContainer")
    }
    class_replaceMethod(
      viewClass,
      recycle,
      imp_implementationWithBlock(clearing),
      method_getTypeEncoding(method)
    )
    return true
  }
}
