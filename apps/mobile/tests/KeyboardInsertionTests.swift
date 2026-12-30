// Run on macOS with the shared KeyboardDictationBridge.swift.
import Foundation

@main
struct KeyboardInsertionTests {
  static func main() {
    let group = "keyboard-insertion-test-\(UUID().uuidString)"
    guard let store = KeyboardDictationStore(group: group) else {
      preconditionFailure("Missing test store")
    }
    defer { UserDefaults.standard.removePersistentDomain(forName: group) }
    let job = UUID().uuidString
    let key = KeyboardDictationBridge.insertionKey
    store.write([job], KeyboardDictationBridge.insertedKey)
    store.write(KeyboardInsertion(jobId: job, at: 100), key)
    precondition(store.read(KeyboardInsertion.self, key)?.jobId == job)
    store.clearInsertion()
    store.clearInsertion()
    precondition(store.read(KeyboardInsertion.self, key) == nil)
    precondition(store.inserted == [job])
  }
}
