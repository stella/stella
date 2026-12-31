import Foundation

/// What the app hands the keyboard: its settings, its models and the pins on offer.
extension KeyboardDictationSession {
  func setKeepWarm(seconds: Int) -> Bool {
    queue.sync {
      guard let store else {
        return false
      }
      store.write(seconds, KeyboardDictationBridge.keepWarmKey)
      if active {
        warmMs = Int64(seconds) * 1000
        let now = KeyboardDictationBridge.now()
        warmUntil = now + warmMs
        publish(notify: true)
      }
      return true
    }
  }

  func setLanguage(_ language: String) -> Bool {
    queue.sync {
      guard let store, KeyboardDictationBridge.languages.contains(language) else { return false }
      store.write(language, KeyboardDictationBridge.languageKey)
      return true
    }
  }

  /// The letters the keyboard types, read by it as it next appears.
  func setLayout(_ layout: KeyboardLayoutChoice) -> Bool {
    queue.sync {
      guard let store else {
        return false
      }
      store.write(layout.rawValue, KeyboardDictationBridge.layoutKey)
      return true
    }
  }

  /// Key and dictation haptic feedback strength (`off` disables every haptic).
  func setHaptics(_ request: String) -> Bool {
    queue.sync {
      guard let store, let haptics = store.setHaptics(request) else {
        return false
      }
      if haptics != .off {
        DispatchQueue.main.async {
          let preview = KeyboardHaptics()
          preview.configure(haptics, allowed: true)
          preview.keyTap()
        }
      }
      KeyboardDictationBridge.post(KeyboardDictationBridge.snapshotNotification(group: store.group))
      return true
    }
  }

  /// Syncs the server's cloud dictation models and the active choice into the App Group.
  func setCloudModels(_ models: [KeyboardCloudModel], selectedModelId: String?) -> Bool {
    queue.sync {
      guard let store else {
        return false
      }
      store.write(models, KeyboardDictationBridge.cloudModelsKey)
      if let selectedModelId, !selectedModelId.isEmpty {
        store.write(selectedModelId, KeyboardDictationBridge.cloudModelIdKey)
      } else {
        store.remove(KeyboardDictationBridge.cloudModelIdKey)
      }
      KeyboardDictationBridge.post(KeyboardDictationBridge.snapshotNotification(group: store.group))
      return true
    }
  }

  /// Selects whether keyboard dictation pins the built-in mic or follows system routing.
  func setMicrophone(_ microphone: String) -> Bool {
    guard microphone == "built-in" || microphone == "system" else {
      return false
    }
    queue.sync {
      guard preferredMicrophone != microphone else {
        return
      }
      preferredMicrophone = microphone
      if active, captureJobId == nil {
        restart()
      }
    }
    return true
  }

  func setPins(_ json: String?) -> Bool {
    queue.sync {
      guard let store else { return false }
      let updated = store.offerPins(json)
      if updated, json != nil {
        // Reads enforce expiry even if the app is suspended at the deadline.
        // Rechecking the current lease leaves a newer grant intact.
        queue.asyncAfter(deadline: .now() + KeyboardPinLease.duration) { [weak self] in
          guard let self, self.store?.pins() == nil else { return }
          DispatchQueue.main.async { [weak self] in self?.onStatus?() }
        }
      }
      KeyboardDictationBridge.post(KeyboardDictationBridge.snapshotNotification(group: store.group))
      return updated
    }
  }

  func pinsActive() -> Bool {
    queue.sync { store?.pins() != nil }
  }
}
