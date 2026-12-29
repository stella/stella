import AppKit
import ApplicationServices

let args = CommandLine.arguments
let env = ProcessInfo.processInfo.environment
guard env["DESKTOP_RUNNER"] == "github-hosted",
      env["GITHUB_REF"] == "refs/heads/main",
      args.count == 4 else { exit(1) }
let action = args[1]
func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

func scan(_ node: AXUIElement, depth: Int, text: inout [String], buttons: inout [String: AXUIElement]) {
    if depth > 40 { return }
    let names = ["AXTitle", "AXDescription", "AXValue"].compactMap { attribute(node, $0) as? String }
    text.append(contentsOf: names)
    if attribute(node, "AXRole") as? String == "AXButton" && attribute(node, "AXEnabled") as? Bool == true {
        for name in names { buttons[name] = node }
    }
    for child in attribute(node, "AXChildren") as? [AXUIElement] ?? [] {
        scan(child, depth: depth + 1, text: &text, buttons: &buttons)
    }
}

func click(_ button: AXUIElement, app: NSRunningApplication) -> Bool {
    guard let pos = attribute(button, "AXPosition"), let size = attribute(button, "AXSize") else { return false }
    var point = CGPoint.zero
    var bounds = CGSize.zero
    guard CFGetTypeID(pos) == AXValueGetTypeID(),
          CFGetTypeID(size) == AXValueGetTypeID(),
          AXValueGetValue(unsafeDowncast(pos, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &bounds),
          bounds.width > 0, bounds.height > 0 else { return false }
    point.x += bounds.width / 2
    point.y += bounds.height / 2
    app.activate(options: [])
    Thread.sleep(forTimeInterval: 0.3)
    var hit: AXUIElement?
    let system = AXUIElementCreateSystemWide()
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success,
          let hit, CFEqual(hit, button) else { return false }
    let clicked = Date().timeIntervalSince1970
    for kind in [CGEventType.leftMouseDown, .leftMouseUp] {
        let event = CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point, mouseButton: .left)
        event?.post(tap: .cghidEventTap)
    }
    print(clicked)
    return true
}

let end = Date().addingTimeInterval(20)
while Date() < end {
    Thread.sleep(forTimeInterval: 0.4)
    guard let app = NSWorkspace.shared.runningApplications.first(where: {
        $0.bundleURL?.standardizedFileURL.path == args[2]
    }) else { continue }
    if action == "stop" { exit(app.forceTerminate() ? 0 : 1) }
    if action == "window" {
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
        for window in windows where window["kCGWindowOwnerPID"] as? Int32 == app.processIdentifier {
            if let rect = window["kCGWindowBounds"] as? [String: Double],
               rect["Width"] ?? 0 > 180, rect["Height"] ?? 0 > 100 { exit(0) }
        }
        continue
    }
    guard AXIsProcessTrusted() else { exit(3) }
    guard action == "click", args[3] == "Connect" else { exit(4) }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    for window in attribute(root, "AXWindows") as? [AXUIElement] ?? [] {
        var buttons = [String: AXUIElement]()
        var text = [String]()
        scan(window, depth: 0, text: &text, buttons: &buttons)
        guard text.contains(where: { $0.contains("reader@example.com") }),
              let button = buttons["Connect"] else { continue }
        if click(button, app: app) { exit(0) }
    }
}
exit(2)
