import AppKit

let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let caption = CommandLine.arguments[2]
let request = directory.appendingPathComponent("request")
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(
    contentRect: NSRect(x: 120, y: 120, width: 360, height: 160),
    styleMask: [.titled, .closable], backing: .buffered, defer: false
)
window.isReleasedWhenClosed = false
window.title = caption
window.orderFront(nil)

func signal(_ name: String, _ value: String = "") throws {
    try value.write(to: directory.appendingPathComponent(name), atomically: true, encoding: .utf8)
}

try signal("ready", String(ProcessInfo.processInfo.processIdentifier))
let until = ProcessInfo.processInfo.systemUptime + 90
var pendingFocus = false
Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { _ in
    if ProcessInfo.processInfo.systemUptime >= until || !FileManager.default.fileExists(atPath: directory.path) {
        app.terminate(nil)
        return
    }
    if let command = try? String(contentsOf: request, encoding: .utf8) {
        try? FileManager.default.removeItem(at: request)
        if command == "focus" {
            window.makeKeyAndOrderFront(nil)
            if #available(macOS 14, *) {
                app.activate()
            } else {
                app.activate(ignoringOtherApps: true)
            }
            pendingFocus = true
        } else if command == "close" {
            window.close()
            try? signal("closed")
            app.terminate(nil)
            return
        } else if command.hasPrefix("yield "),
                  let pid = Int32(command.dropFirst(6)),
                  let target = NSRunningApplication(processIdentifier: pid),
                  #available(macOS 14, *) {
            app.yieldActivation(to: target)
            _ = target.activate(from: .current, options: [])
            try? signal("yielded")
        }
    }
    if pendingFocus && app.isActive && window.isKeyWindow {
        try? signal("focused")
        pendingFocus = false
    }
}
app.run()
