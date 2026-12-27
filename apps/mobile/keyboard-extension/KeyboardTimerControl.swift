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
      showNotice(.timerSetup)
      render()
      return
    }
    if let target = timerTarget, target.generation != configuration.generation {
      timerTarget = nil
      updateTimerButton()
      showNotice(.timerChoose)
      render()
      return
    }
    let action = timerTarget.map { $0.paused ? "quickResume" : "quickPause" } ?? "quick"
    guard let request = configuration.request(
      action: action, timerId: timerTarget?.id.uuidString.lowercased()
    ) else {
      showNotice(.timerSetup)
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
        self.changingTimer = false
        defer { self.updateTimerButton(); self.render() }
        self.timerTarget = nil
        guard self.hasFullAccess,
              TimerActionsStore.load()?.generation == configuration.generation
        else {
          self.showNotice(.timerSetup)
          return
        }
        switch outcome {
        case let .changed(id, operation):
          self.timerTarget = (configuration.generation, id, operation == .pause)
          switch operation {
          case .start: self.showNotice(.timerStarted)
          case .pause: self.showNotice(.timerPaused)
          case .resume: self.showNotice(.timerResumed)
          }
        case .choose: self.showNotice(.timerChoose)
        case .setup: self.showNotice(.timerSetup)
        case .denied: self.showNotice(.timerDenied)
        case .offline: self.showNotice(.timerOffline)
        case .uncertain: self.showNotice(.timerUnknown)
        case .refused: self.showNotice(.timerFailed)
        }
      }
    }.resume()
  }
}
