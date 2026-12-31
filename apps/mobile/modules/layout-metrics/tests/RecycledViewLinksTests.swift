// From apps/mobile/modules/layout-metrics, with a booted simulator:
// xcrun -sdk iphonesimulator swiftc -target arm64-apple-ios26.0-simulator \
//   ios/RecycledViewLinks.swift tests/RecycledViewLinksTests.swift \
//   -o "$TMPDIR/recycled-views" && xcrun simctl spawn <device id> "$TMPDIR/recycled-views"
import UIKit

class RecyclableView: UIView {
  var recycled = 0
  @objc dynamic func prepareForRecycle() { recycled += 1 }
}

final class RecyclableText: RecyclableView {
  var text = "before"
  override func prepareForRecycle() {
    super.prepareForRecycle()
    text = ""
  }
}

@main
enum RecycledViewLinksTests {
  @MainActor
  static func linked(_ view: RecyclableView) -> Bool {
    let bar = UIView()
    view.setValue(bar, forKey: "accessibilityContainer")
    view.prepareForRecycle()
    precondition(view.recycled == 1, "the class's own work still runs, once")
    return (view.value(forKey: "accessibilityContainer") as AnyObject?) === bar
  }

  @MainActor
  static func main() {
    precondition(linked(RecyclableView()), "without the fix the link stays")

    precondition(RecycledViewLinks.clearOnRecycle(RecyclableView.self))
    precondition(!linked(RecyclableView()))
    let text = RecyclableText()
    precondition(!linked(text), "a subclass that calls super is covered")
    precondition(text.text.isEmpty, "and still does its own work")

    precondition(!RecycledViewLinks.clearOnRecycle(nil))
    precondition(!RecycledViewLinks.clearOnRecycle(UIView.self), "nothing to extend")
    print("recycled views: all passed")
  }
}
