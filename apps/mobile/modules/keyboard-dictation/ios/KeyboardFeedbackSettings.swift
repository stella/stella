extension KeyboardDictationStore {
  var haptics: KeyboardHapticsChoice {
    read(String.self, KeyboardDictationBridge.hapticsKey)
      .flatMap(KeyboardHapticsChoice.init(rawValue:)) ?? .off
  }

  /// "on" restores the previous strength. Only the four keyboard choices are stored.
  func setHaptics(_ request: String) -> KeyboardHapticsChoice? {
    let key = KeyboardDictationBridge.lastStrengthKey
    let previous = haptics
    let next: KeyboardHapticsChoice
    if request == "on" {
      let saved = read(String.self, key).flatMap(KeyboardHapticsChoice.init(rawValue:))
      next = previous == .off ? (saved.flatMap { $0 == .off ? nil : $0 } ?? .light) : previous
    } else if let choice = KeyboardHapticsChoice(rawValue: request) {
      next = choice
    } else {
      return nil
    }
    if next == .off, previous != .off {
      write(previous.rawValue, key)
    }
    write(next.rawValue, KeyboardDictationBridge.hapticsKey)
    return next
  }
}
