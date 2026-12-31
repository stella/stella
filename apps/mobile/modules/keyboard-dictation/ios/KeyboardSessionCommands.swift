import Foundation

/// What the keyboard asks of the session, and how the session hears of it.
extension KeyboardDictationSession {
  /// A cancel can arrive while the app is still asking for permission,
  /// before the warm-session command handler starts.
  func withdrawn(_ jobId: String, commands: [KeyboardCommand]? = nil) -> Bool {
    (commands ?? store?.commands ?? []).contains { $0.jobId == jobId && $0.kind != .start }
  }

  func handleCommands() {
    guard active, let store else {
      return
    }
    let now = KeyboardDictationBridge.now()
    if audioState.phase == .ready, now >= readyUntil {
      endSession()
      return
    }
    let commands = store.commands.sorted { $0.sentAt < $1.sentAt }
    for command in commands where !handledCommands.contains(command.id) {
      handledCommands.insert(command.id)
      guard active, command.sentAt <= now, now - command.sentAt < Self.staleCommandMs else {
        continue
      }
      switch command.kind {
      case .start:
        // A delayed App Group write can surface after a new session starts.
        guard command.sessionId == sessionId else { continue }
        // A quick release can reach defaults in the same batch as the press.
        if withdrawn(command.jobId, commands: commands) {
          _ = saveResult(jobId: command.jobId, outcome: .cancelled, text: nil)
          publish(notify: true)
          continue
        }
        _ = beginCapture(
          jobId: command.jobId, language: command.language, modelId: command.modelId
        )
      case .stop:
        _ = finishCapture(jobId: command.jobId)
      case .cancel:
        _ = dropCapture(jobId: command.jobId)
      }
    }
    // The keyboard keeps only its latest commands; so does this.
    handledCommands.formIntersection(commands.map(\.id))
  }

  func observeCommands(group: String) {
    stopObservingCommands()
    CFNotificationCenterAddObserver(
      CFNotificationCenterGetDarwinNotifyCenter(),
      Unmanaged.passUnretained(self).toOpaque(),
      { _, observer, _, _, _ in
        guard let observer else {
          return
        }
        let session = Unmanaged<KeyboardDictationSession>.fromOpaque(observer).takeUnretainedValue()
        session.queue.async {
          session.handleCommands()
          // The extension also wakes the app after appearing or inserting a result.
          DispatchQueue.main.async { session.onStatus?() }
        }
      },
      KeyboardDictationBridge.commandNotification(group: group) as CFString,
      nil, .deliverImmediately
    )
    observedGroup = group
  }

  private func stopObservingCommands() {
    guard let group = observedGroup else {
      return
    }
    CFNotificationCenterRemoveObserver(
      CFNotificationCenterGetDarwinNotifyCenter(),
      Unmanaged.passUnretained(self).toOpaque(),
      CFNotificationName(KeyboardDictationBridge.commandNotification(group: group) as CFString),
      nil
    )
    observedGroup = nil
  }
}
