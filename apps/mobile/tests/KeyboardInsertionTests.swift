// Run on macOS with the shared KeyboardDictationBridge.swift.
import Foundation

@main
struct KeyboardInsertionTests {
  static func main() throws {
    let group = "keyboard-insertion-test-\(UUID().uuidString)"
    guard let store = KeyboardDictationStore(group: group) else {
      preconditionFailure("Missing test store")
    }
    defer { UserDefaults.standard.removePersistentDomain(forName: group) }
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
