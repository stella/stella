import UIKit

/// The timer key beside the microphone: what it shows, and what a tap asks of the server.
extension KeyboardViewController {
  func updateTimerButton() {
    guard let target = timerTarget else {
      timerButton.configuration = Self.iconCapsuleConfig(symbol: "timer")
      timerButton.accessibilityLabel = strings.timers
      return
    }
    timerButton.configuration = Self
      .iconCapsuleConfig(symbol: target.paused ? "play.fill" : "pause.fill")
    timerButton.accessibilityLabel = target.paused ? strings.resumeTimer : strings.pauseTimer
  }

  @objc func timerTapped() {
    haptics.keyTap()
    guard !changingTimer else { return }
    guard hasFullAccess, let configuration = TimerActionsStore.load() else {
      showNotice(.timer(.setup))
      render()
      return
    }
    if let target = timerTarget, target.generation != configuration.generation {
      timerTarget = nil
      updateTimerButton()
      showNotice(.timer(.choose))
      render()
      return
    }
    let action = timerTarget.map { $0.paused ? "quickResume" : "quickPause" } ?? "quick"
    guard let request = configuration.request(
      action: action, timerId: timerTarget?.id.uuidString.lowercased()
    ) else {
      showNotice(.timer(.setup))
      render()
      return
    }
    noticeTimer?.invalidate()
    notice = nil
    changingTimer = true
    render()
    TimerActionTransport.session.dataTask(with: request) { [weak self] data, response, error in
      let outcome = KeyboardTimerOutcome(data: data, response: response, error: error)
      if outcome == .setup { TimerActionsStore.invalidate(configuration) }
      DispatchQueue.main.async {
        guard let self else { return }
        self.finishTimer(outcome, for: configuration)
      }
    }.resume()
  }

  private func finishTimer(
    _ outcome: KeyboardTimerOutcome, for configuration: TimerActionsConfiguration
  ) {
    changingTimer = false
    defer { updateTimerButton(); render() }
    timerTarget = nil
    guard hasFullAccess, TimerActionsStore.load()?.generation == configuration.generation else {
      showNotice(.timer(.setup))
      return
    }
    if case let .changed(id, operation) = outcome {
      timerTarget = TimerTarget(
        generation: configuration.generation, id: id, paused: operation == .pause
      )
    }
    showNotice(.timer(notice(for: outcome)))
  }

  private func notice(for outcome: KeyboardTimerOutcome) -> TimerNotice {
    switch outcome {
    case .changed(_, .start): .started
    case .changed(_, .pause): .paused
    case .changed(_, .resume): .resumed
    case .choose: .choose
    case .setup: .setup
    case .denied: .denied
    case .offline: .offline
    case .uncertain: .unknown
    case .refused: .failed
    }
  }
}
