import Foundation

/// What a session hands over: its pieces to JavaScript, its outcomes to the keyboard.
extension KeyboardDictationSession {
  /// The dictation's outcome, for the keyboard to insert or offer. False
  /// when the person cancelled it meanwhile; nothing is kept then.
  func deliver(jobId: String, outcome: KeyboardOutcome, text: String?) -> Bool {
    queue.sync {
      // Cancellation and sign-out remove the job. A late reply cannot
      // recreate a transcript in the next signed-in session.
      guard transcribing.contains(jobId) else { return false }
      transcribing.removeAll { $0 == jobId }
      guard saveResult(jobId: jobId, outcome: outcome, text: text) else { return false }
      if active {
        let now = KeyboardDictationBridge.now()
        warmUntil = warmMs == 0 ? now : max(warmUntil, now + warmMs)
      }
      publish(notify: true)
      return true
    }
  }

  func saveResult(jobId: String, outcome: KeyboardOutcome, text: String?) -> Bool {
    guard let store else { return false }
    let now = KeyboardDictationBridge.now()
    let result = KeyboardResult(jobId: jobId, outcome: outcome, text: text, finishedAt: now)
    let kept = keptResults(store: store, now: now) + [result]
    store.write(
      Array(kept.suffix(KeyboardDictationBridge.keptResults)), KeyboardDictationBridge.resultsKey
    )
    return true
  }

  /// The results the keyboard has yet to read: not taken, not expired.
  func keptResults(store: KeyboardDictationStore, now: Int64) -> [KeyboardResult] {
    let taken = Set(store.inserted)
    return store.results.filter {
      now - $0.finishedAt < KeyboardDictationBridge.resultLifetimeMs && !taken.contains($0.jobId)
    }
  }

  func takeCaptures() -> [[String: Any]] {
    queue.sync {
      let taken = pending
      pending = []
      return taken.map(\.dictionary)
    }
  }
}
