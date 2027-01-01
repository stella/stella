// Run on macOS with KeyboardDictationBridge.swift and KeyboardFeedbackSettings.swift.
import Foundation

@main
struct KeyboardInsertionTests {
  static func main() throws {
    let group = "keyboard-insertion-test-\(UUID().uuidString)"
    guard let store = KeyboardDictationStore(group: group) else {
      preconditionFailure("Missing test store")
    }
    defer { UserDefaults.standard.removePersistentDomain(forName: group) }
    precondition(store.haptics == .off)
    precondition(store.setHaptics("on") == .light)
    precondition(store.setHaptics("strong") == .strong)
    precondition(store.setHaptics("off") == .off)
    precondition(store.setHaptics("off") == .off)
    let reopened = KeyboardDictationStore(group: group)
    precondition(reopened?.setHaptics("on") == .strong)
    precondition(reopened?.setHaptics("invalid") == nil)
    precondition(reopened?.haptics == .strong)
    let job = UUID().uuidString
    let key = KeyboardDictationBridge.insertionKey
    store.write([job], KeyboardDictationBridge.insertedKey)
    let receipt = KeyboardInsertion(jobId: job, insertedAt: 100)
    let data = try JSONEncoder().encode(receipt)
    let fields = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    precondition(fields?["at"] as? Int == 100)
    precondition(fields?["jobId"] as? String == job)
    precondition(fields?.count == 2)
    store.write(receipt, key)
    precondition(store.read(KeyboardInsertion.self, key)?.jobId == job)
    precondition(store.read(KeyboardInsertion.self, key)?.insertedAt == 100)
    store.clearInsertion()
    store.clearInsertion()
    precondition(store.read(KeyboardInsertion.self, key) == nil)
    precondition(store.inserted == [job])
  }
}
