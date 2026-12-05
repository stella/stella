import AppKit

final class Fixture: NSObject, NSApplicationDelegate {
    private let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    private let window = NSWindow(
        // The harness places the two fixtures side by side.
        contentRect: NSRect(x: Double(CommandLine.arguments[3])!, y: 120, width: 360, height: 160),
        styleMask: [.titled, .closable], backing: .buffered, defer: false
    )
    private let deadline = ProcessInfo.processInfo.systemUptime + 120
    private var wasFocused = false
    private var clicks = 0
    private var clickMonitor: Any?

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.isReleasedWhenClosed = false
        window.title = CommandLine.arguments[2]
        activate()
        signal("ready", String(ProcessInfo.processInfo.processIdentifier))
        // Tells the harness whether a synthesized click reached this app.
        clickMonitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { [self] event in
            MainActor.assumeIsolated { recordClick() }
            return event
        }
        Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { [self] _ in
            MainActor.assumeIsolated { tick() }
        }
    }

    private func activate() {
        window.makeKeyAndOrderFront(nil)
        if #available(macOS 14, *) {
            NSApp.activate()
        } else {
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    private func recordClick() {
        clicks += 1
        signal("clicked", "\(clicks) active=\(NSApp.isActive)")
    }

    private func signal(_ name: String, _ value: String = "") {
        try? value.write(to: directory.appendingPathComponent(name), atomically: true, encoding: .utf8)
    }

    private func tick() {
        if ProcessInfo.processInfo.systemUptime >= deadline || !FileManager.default.fileExists(atPath: directory.path) {
            NSApp.terminate(nil)
            return
        }
        let request = directory.appendingPathComponent("request")
        if let command = try? String(contentsOf: request, encoding: .utf8) {
            try? FileManager.default.removeItem(at: request)
            if command == "close" {
                window.close()
                signal("closed")
            }
        }
        let focused = NSApp.isActive && window.isKeyWindow
        if focused != wasFocused {
            if focused {
                signal("focused")
            } else {
                try? FileManager.default.removeItem(at: directory.appendingPathComponent("focused"))
            }
            wasFocused = focused
        }
    }
}

let app = NSApplication.shared
let fixture = Fixture()
app.delegate = fixture
app.setActivationPolicy(.regular)
app.run()
