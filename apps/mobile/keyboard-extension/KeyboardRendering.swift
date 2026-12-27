import UIKit

/// What the keyboard shows for the app's latest state.
extension KeyboardViewController {
  func render() {
    syncPreferencesFromStore()
    let now = KeyboardDictationBridge.now()
    guard let store else {
      mode = .noFullAccess
      apply(offered: false, audioLevel: nil)
      return
    }
    timerButton.isEnabled = !changingTimer
    timerButton.configuration?.showsActivityIndicator = changingTimer
    let snapshot = store.snapshot
    sessionId = snapshot?.sessionId
    // A previous snapshot can outlive several successive cancellations.
    cancelledAt = cancelledAt.filter { now - $0.value < KeyboardDictationBridge.stalledAfterMs }
    adopt(snapshot, at: now)
    if let jobId = pendingJob, let result = store.results.first(where: { $0.jobId == jobId }) {
      if !store.inserted.contains(jobId) {
        take(result, store: store)
      }
      pendingJob = nil
      insertionTarget = nil
    }
    mode = nextMode(snapshot, at: now)
    apply(
      offered: pendingJob == nil && !store.offeredResults(at: now).isEmpty,
      audioLevel: mode == .recording ? snapshot?.audioLevel : nil
    )
  }

  /// A reappearing keyboard can control the recording. Only the initiating
  /// document can receive automatic insertion. Other fields offer Paste.
  private func adopt(_ snapshot: KeyboardSnapshot?, at now: Int64) {
    guard pendingJob == nil, let snapshot,
          snapshot.phase == .recording || snapshot.phase == .starting,
          let jobId = snapshot.jobId, cancelledAt[jobId] == nil, snapshot.isLive(at: now)
    else { return }
    pendingJob = jobId
    pendingSince = now
  }

  /// Forgets the pending dictation, with a notice, once the app no longer knows of it.
  private func nextMode(_ snapshot: KeyboardSnapshot?, at now: Int64) -> Mode {
    let idle: Mode = snapshot?.isWarm(at: now) == true ? .ready : .cold
    guard let jobId = pendingJob else { return idle }
    if let snapshot, snapshot.jobId == jobId, snapshot.isLive(at: now) {
      return switch snapshot.phase {
      case .ready, .starting: .starting
      case .recording: .recording
      case .transcribing: .transcribing
      }
    }
    if snapshot?.isLive(at: now) != true {
      return now - pendingSince >= KeyboardDictationBridge.stalledAfterMs ? .stalled : .starting
    }
    if now - pendingSince < Self.startWindowMs {
      return .starting
    }
    pendingJob = nil
    showNotice(.failed)
    return idle
  }

  func showNotice(_ next: Notice) {
    notice = next
    noticeTimer?.invalidate()
    noticeTimer = Timer.scheduledTimer(
      withTimeInterval: next == .offerApp ? 12 : 4,
      repeats: false
    ) { [weak self] _ in
      self?.notice = nil
      self?.render()
    }
  }

  private func apply(offered: Bool, audioLevel: Float?) {
    if mode == .recording {
      waveform.update(level: audioLevel)
    }

    let nextAction = nextAction(offered: offered)
    let busy = mode == .starting || mode == .transcribing
    // Keep tracking the release while a held recording starts.
    micButton.isEnabled = holding || !busy
    micButton.alpha = busy && !holding ? 0.45 : 1

    let unchanged =
      lastRenderedMode == mode && lastRenderedAction == nextAction
        && lastRenderedNotice == notice
    guard !unchanged else {
      return
    }
    lastRenderedMode = mode
    lastRenderedAction = nextAction
    lastRenderedNotice = notice
    actionKind = nextAction

    let recording = mode == .recording
    let activeSession = recording || busy || mode == .stalled

    waveform.isHidden = !recording && !busy
    if !recording { waveform.update(level: nil) }
    cancelButton.isHidden = !activeSession

    renderMicrophone(recording: recording, busy: busy)
    renderNotice(activeSession: activeSession)
    renderSecondaryAction(nextAction)
  }

  private func nextAction(offered: Bool) -> ActionKind {
    switch mode {
    case .starting, .recording, .transcribing, .stalled: .cancel
    case .noFullAccess, .cold, .ready:
      if canUndoLastDictation() { .undo } else if offered { .paste } else { .none }
    }
  }

  private func renderMicrophone(recording: Bool, busy: Bool) {
    // Keep the same touch target under the finger through start and release.
    var mic = Self.iconCapsuleConfig(symbol: recording ? "checkmark" : "mic.fill")
    if recording {
      mic.baseBackgroundColor = KeyboardPalette.activeKeyBackground
      mic.baseForegroundColor = KeyboardPalette.activeKeyForeground
    }
    if busy {
      mic.image = nil
      spinner.startAnimating()
      micButton.accessibilityLabel = mode == .starting ? strings.starting : strings.transcribing
    } else {
      spinner.stopAnimating()
      micButton.accessibilityLabel = recording ? strings.stop : strings.dictate
    }
    micButton.configuration = mic
    micButton.accessibilityHint = mode == .ready ? strings.ready : nil
  }

  private func renderNotice(activeSession: Bool) {
    // Inline notice (only for actionable errors or missing Full Access).
    let noticeText = activeNoticeText()
    let showingNotice = (!activeSession || mode == .stalled) && noticeText != nil
    dictateInApp.isHidden = !showingNotice || notice != .offerApp
    noticeLabel.isHidden = !showingNotice || notice == .offerApp
    noticeLabel.text = noticeText

    let timerNotice = notice == .timer(.started) || notice == .timer(.paused)
      || notice == .timer(.resumed)
    timerButton.isHidden = activeSession || (showingNotice && !timerNotice)
    pinsButton.isHidden = timerButton.isHidden || showingNotice || !hasFullAccess
    chooseTimerButton.isHidden = !showingNotice || notice != .timer(.choose)
    if !chooseTimerButton.isHidden { noticeLabel.isHidden = true }
  }

  private func renderSecondaryAction(_ action: ActionKind) {
    // Secondary icon-only action (Undo or Paste) next to mic when applicable.
    switch action {
    case .undo:
      secondaryActionButton.isHidden = false
      secondaryActionButton.configuration = Self.iconCapsuleConfig(symbol: "arrow.uturn.backward")
      secondaryActionButton.accessibilityLabel = strings.undo
    case .paste:
      secondaryActionButton.isHidden = false
      secondaryActionButton.configuration = Self.iconCapsuleConfig(symbol: "doc.on.clipboard")
      secondaryActionButton.accessibilityLabel = strings.paste
    case .none, .cancel:
      secondaryActionButton.isHidden = true
    }
  }

  private func activeNoticeText() -> String? {
    if mode == .noFullAccess, notice == nil {
      return strings.fullAccess
    }
    if mode == .stalled {
      return strings.stalled
    }
    switch notice {
    case .silent: return strings.silent
    case .failed: return strings.failed
    case .openApp: return strings.openFailed
    case .offerApp: return strings.openToDictate
    case let .timer(timer): return text(for: timer)
    case nil: return nil
    }
  }

  private func text(for notice: TimerNotice) -> String {
    switch notice {
    case .started: strings.timerStarted
    case .paused: strings.timerPaused
    case .resumed: strings.timerResumed
    case .choose: strings.timerChoose
    case .setup: strings.timerSetup
    case .denied: strings.timerDenied
    case .offline: strings.timerOffline
    case .unknown: strings.timerUnknown
    case .failed: strings.timerFailed
    }
  }
}
