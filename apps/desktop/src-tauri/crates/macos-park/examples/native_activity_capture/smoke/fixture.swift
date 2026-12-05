import AppKit

final class Fixture: NSObject, NSApplicationDelegate {
    private let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    private let window = NSWindow(
        contentRect: NSRect(x: 120, y: 120, width: 360, height: 160),
        styleMask: [.titled, .closable], backing: .buffered, defer: false
    )
    private let deadline = ProcessInfo.processInfo.systemUptime + 120
    private var wasFocused = false
    private var pendingYield: NSRunningApplication?

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.isReleasedWhenClosed = false
        window.title = CommandLine.arguments[2]
        activate()
        signal("ready", String(ProcessInfo.processInfo.processIdentifier))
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
            if command == "focus" {
                activate()
            } else if command == "close" {
                window.close()
                signal("closed")
            } else if command.hasPrefix("yield ") {
                if #available(macOS 14, *) {
                    if let pid = Int32(command.dropFirst(6)),
                       let target = NSRunningApplication(processIdentifier: pid) {
                        // Only the active app can yield. A frontmost app can
                        // be inactive, so reactivate first; the receipt waits
                        // until the yield is real.
                        pendingYield = target
                        if !NSApp.isActive {
                            activate()
                        }
                    } else {
                        signal("yielded", "no: target is not a running application")
                    }
                } else {
                    signal("yielded", "no: yieldActivation(to:) needs macOS 14")
                }
            }
        }
        if #available(macOS 14, *), let target = pendingYield, NSApp.isActive {
            pendingYield = nil
            NSApp.yieldActivation(to: target)
            signal("yielded", "yes")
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
