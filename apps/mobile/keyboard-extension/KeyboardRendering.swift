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
    // A reappearing keyboard can control the recording. Only the initiating
    // document can receive automatic insertion. Other fields offer Paste.
    if pendingJob == nil, let snapshot, snapshot.phase == .recording || snapshot.phase == .starting,
       let jobId = snapshot.jobId, cancelledAt[jobId] == nil, snapshot.isLive(at: now)
    {
      pendingJob = jobId
      pendingSince = now
    }
    if let jobId = pendingJob, let result = store.results.first(where: { $0.jobId == jobId }) {
      if !store.inserted.contains(jobId) {
        take(result, store: store)
      }
      pendingJob = nil
      insertionTarget = nil
    }
    if let jobId = pendingJob {
      if let snapshot, snapshot.jobId == jobId, snapshot.isLive(at: now) {
        switch snapshot.phase {
        case .ready, .starting: mode = .starting
        case .recording: mode = .recording
        case .transcribing: mode = .transcribing
        }
      } else if snapshot?.isLive(at: now) != true {
        mode =
          now - pendingSince >= KeyboardDictationBridge.stalledAfterMs ? .stalled : .starting
      } else if now - pendingSince < Self.startWindowMs {
        mode = .starting
      } else {
        pendingJob = nil
        showNotice(.failed)
        mode = snapshot?.isWarm(at: now) == true ? .ready : .cold
      }
    } else {
      mode = snapshot?.isWarm(at: now) == true ? .ready : .cold
    }
    apply(
      offered: pendingJob == nil && !store.offeredResults(at: now).isEmpty,
      audioLevel: mode == .recording ? snapshot?.audioLevel : nil
    )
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

    let nextAction: ActionKind = if mode == .starting || mode == .recording || mode ==
      .transcribing || mode == .stalled
    {
      .cancel
    } else if canUndoLastDictation() {
      .undo
    } else if offered {
      .paste
    } else {
      .none
    }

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

    // Inline notice (only for actionable errors or missing Full Access).
    let noticeText = activeNoticeText()
    let showingNotice = (!activeSession || mode == .stalled) && noticeText != nil
    dictateInApp.isHidden = !showingNotice || notice != .offerApp
    noticeLabel.isHidden = !showingNotice || notice == .offerApp
    noticeLabel.text = noticeText

    let timerNotice = notice == .timerStarted || notice == .timerPaused || notice == .timerResumed
    timerButton.isHidden = activeSession || (showingNotice && !timerNotice)
    pinsButton.isHidden = timerButton.isHidden || showingNotice || !hasFullAccess
    chooseTimerButton.isHidden = !showingNotice || notice != .timerChoose
    if !chooseTimerButton.isHidden { noticeLabel.isHidden = true }

    // Secondary icon-only action (Undo or Paste) next to mic when applicable.
    switch nextAction {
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
    case .timerStarted: return strings.timerStarted
    case .timerPaused: return strings.timerPaused
    case .timerResumed: return strings.timerResumed
    case .timerChoose: return strings.timerChoose
    case .timerSetup: return strings.timerSetup
    case .timerDenied: return strings.timerDenied
    case .timerOffline: return strings.timerOffline
    case .timerUnknown: return strings.timerUnknown
    case .timerFailed: return strings.timerFailed
    case nil: return nil
    }
  }
}
