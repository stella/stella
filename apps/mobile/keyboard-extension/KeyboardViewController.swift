import UIKit

/// Capture stays in the app. A cold tap offers a handoff without leaving the field.
final class KeyboardViewController: UIInputViewController {
  private struct Configuration {
    let group: String
    let scheme: String
    let dictateRoute: String
    let setupRoute: String
    let timersRoute = "timers"
  }

  private enum Mode: Equatable {
    case noFullAccess
    case cold
    case ready
    case starting
    case recording
    case transcribing
    case stalled
  }

  private enum Notice: Equatable {
    case silent
    case failed
    case offerApp
    case openApp
    case timerStarted, timerPaused, timerResumed, timerChoose
    case timerSetup, timerDenied, timerOffline, timerUnknown, timerFailed
  }

  private enum ActionKind: Equatable {
    case none
    case cancel
    case undo
    case paste
  }

  private static let holdToTalk: TimeInterval = 0.35
  private static let startWindowMs: Int64 = 3000

  private let strings = KeyboardStrings.current
  private let haptics = KeyboardHaptics()
  private var configuration: Configuration?
  private var store: KeyboardDictationStore?
  private var language = KeyboardDictationBridge.languages[0]
  private var selectedModelId: String?
  private var cancelledAt: [String: Int64] = [:]
  private var insertionTarget: (jobId: String, document: UUID)?
  private var sessionId: UUID?
  private let dictateInApp = UIButton(type: .system)
  private var changingTimer = false
  private var timerTarget: (generation: UUID, id: UUID, paused: Bool)?
  private var pendingJob: String?
  private var pendingSince: Int64 = 0
  private var lastUndo: KeyboardDictationUndo?
  private var notice: Notice?
  private var noticeTimer: Timer?
  private var mode: Mode = .cold
  private var actionKind: ActionKind = .none
  private var lastRenderedMode: Mode?
  private var lastRenderedAction: ActionKind?
  private var lastRenderedNotice: Notice?
  private var holdTimer: Timer?
  private var holding = false
  private var stopOnRelease = false
  private var refreshTimer: Timer?
  private var observing = false

  private let accessoryRow = UIView()
  private let leftControls = UIStackView()
  private var pinMenuLease: UUID?
  private let pinsButton = UIButton(type: .system)
  private let timerButton = UIButton(type: .system)
  private let chooseTimerButton = UIButton(type: .system)
  private let cancelButton = UIButton(type: .system)
  private let noticeLabel = UILabel()
  private let waveform = KeyboardWaveformView()
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let secondaryActionButton = UIButton(type: .system)
  private let micButton = UIButton(type: .system)
  private var heightConstraint: NSLayoutConstraint?

  private lazy var keys = KeyboardKeys(
    layout: .fallback,
    labels: KeyboardKeys.Labels(
      shift: strings.shift, capsLock: strings.capsLock, symbols: strings.symbols,
      moreSymbols: strings.moreSymbols, letters: strings.letters, space: strings.space,
      delete: strings.delete, newLine: strings.newLine, nextKeyboard: strings.nextKeyboard
    )
  )

  override func viewDidLoad() {
    super.viewDidLoad()
    configuration = Self.readConfiguration()
    layout()
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    store = hasFullAccess ? configuration.flatMap { KeyboardDictationStore(group: $0.group) } : nil
    syncPreferencesFromStore()
    if let store {
      store.write(KeyboardDictationBridge.now(), KeyboardDictationBridge.keyboardSeenKey)
      startObserving(group: store.group)
    }
    if !hasFullAccess || timerTarget?.generation != TimerActionsStore.load()?.generation {
      timerTarget = nil
    }
    updateTimerButton()
    syncField()
    refreshTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
      guard let self else { return }
      if let id = self.pinMenuLease {
        if self.pinsButton.contextMenuInteraction?.menuAppearance == .unknown {
          self.pinMenuLease = nil
        } else if !self.hasFullAccess || self.store?.pins()?.id != id {
          self.dismissPins()
        }
      }
      self.render()
    }
    render()
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    dismissPins()
    refreshTimer?.invalidate()
    refreshTimer = nil
    noticeTimer?.invalidate()
    noticeTimer = nil
    keys.stop()
    waveform.update(level: nil)
    holdTimer?.invalidate()
    holdTimer = nil
    if holding, let jobId = pendingJob {
      send(.stop, jobId: jobId)
    }
    holding = false
    stopOnRelease = false
    pendingJob = nil
    notice = nil
    stopObserving()
  }

  override func viewWillLayoutSubviews() {
    super.viewWillLayoutSubviews()
    keys.showGlobeKey = needsInputModeSwitchKey
    let compact = view.bounds.width > 500
    let targetHeight = KeyboardMetrics.contentHeight(compact: compact)
    if heightConstraint?.constant != targetHeight {
      heightConstraint?.constant = targetHeight
    }
  }

  // MARK: - State

  private func syncPreferencesFromStore() {
    haptics.configure(store?.haptics ?? .off, allowed: hasFullAccess)
    keys.haptics = haptics
    language = store?.read(String.self, KeyboardDictationBridge.languageKey)
      .flatMap { KeyboardDictationBridge.languages.contains($0) ? $0 : nil }
      ?? KeyboardDictationBridge.languages[0]
    selectedModelId = store?.selectedCloudModelId
    keys.use(
      store?.read(String.self, KeyboardDictationBridge.layoutKey)
        .flatMap(KeyboardLayoutChoice.init(rawValue:)) ?? .fallback
    )
  }

  private func render() {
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

  private func showNotice(_ next: Notice) {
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

  private func take(_ result: KeyboardResult, store: KeyboardDictationStore) {
    switch result.outcome {
    case .text, .partial:
      if result.outcome == .partial {
        showNotice(.failed)
      }
      guard insertionTarget?.jobId == result.jobId,
            insertionTarget?.document == textDocumentProxy.documentIdentifier,
            let text = result.text, !text.isEmpty
      else { return }
      insert(text)
    case .cancelled: break
    case .silent:
      showNotice(.silent)
    case .failed:
      showNotice(.failed)
    }
    markTaken(result.jobId, store: store)
  }

  private func markTaken(_ jobId: String, store: KeyboardDictationStore) {
    store.write(
      Array((store.inserted + [jobId]).suffix(KeyboardDictationBridge.keptInserted)),
      KeyboardDictationBridge.insertedKey
    )
  }

  private func canUndoLastDictation() -> Bool {
    guard let undo = lastUndo else {
      return false
    }
    let proxy = textDocumentProxy
    return undo.plan(
      before: proxy.documentContextBeforeInput ?? "",
      after: proxy.documentContextAfterInput ?? "",
      selected: proxy.selectedText
    ) != nil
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

  private func updateTimerButton() {
    guard let target = timerTarget else {
      timerButton.configuration = Self.iconCapsuleConfig(symbol: "timer")
      timerButton.accessibilityLabel = strings.timers
      return
    }
    timerButton.configuration = Self
      .iconCapsuleConfig(symbol: target.paused ? "play.fill" : "pause.fill")
    timerButton.accessibilityLabel = target.paused ? strings.resumeTimer : strings.pauseTimer
  }

  @objc private func timerTapped() {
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

  @objc private func micDown() {
    notice = nil
    noticeTimer?.invalidate()
    holdTimer?.invalidate()
    holding = false
    stopOnRelease = false

    guard mode == .ready else {
      return
    }
    holdTimer = Timer.scheduledTimer(withTimeInterval: Self.holdToTalk, repeats: false) {
      [weak self] _ in
      guard let self, self.mode == .ready else {
        return
      }
      self.holding = true
      self.stopOnRelease = true
      self.startInBackground()
    }
  }

  @objc private func micUpInside() {
    holdTimer?.invalidate()
    holdTimer = nil
    if holding {
      holding = false
      if stopOnRelease, let jobId = pendingJob {
        haptics.dictationStop()
        send(.stop, jobId: jobId)
        render()
      }
      stopOnRelease = false
      return
    }
    switch mode {
    case .noFullAccess:
      haptics.keyTap()
      open(route: \.setupRoute, query: [])
    case .cold:
      haptics.keyTap()
      showNotice(.offerApp)
      render()
    case .stalled:
      startThroughApp()
    case .ready:
      haptics.dictationStart()
      startInBackground()
    case .recording:
      if let jobId = pendingJob {
        haptics.dictationStop()
        send(.stop, jobId: jobId)
        render()
      }
    case .starting, .transcribing:
      break
    }
  }

  @objc private func micCancel() {
    holdTimer?.invalidate()
    holdTimer = nil
    if holding, let jobId = pendingJob {
      holding = false
      haptics.dictationStop()
      send(.stop, jobId: jobId)
      render()
    }
    holding = false
    stopOnRelease = false
  }

  private func startInBackground() {
    let jobId = UUID().uuidString.lowercased()
    insertionTarget = (jobId, textDocumentProxy.documentIdentifier)
    pendingJob = jobId
    pendingSince = KeyboardDictationBridge.now()
    send(.start, jobId: jobId)
    render()
  }

  @objc private func startThroughApp() {
    notice = nil
    let jobId = UUID().uuidString.lowercased()
    let now = KeyboardDictationBridge.now()
    let handoff = KeyboardHandoff(
      jobId: jobId,
      language: language,
      modelId: selectedModelId,
      sentAt: now
    )
    guard store?.submit(handoff, for: .microphone) == true else {
      showNotice(.openApp)
      render()
      return
    }
    insertionTarget = (jobId, textDocumentProxy.documentIdentifier)
    pendingJob = jobId
    pendingSince = now
    var query = [
      URLQueryItem(name: "job", value: jobId),
      URLQueryItem(name: "language", value: language),
      URLQueryItem(name: "at", value: String(now)),
    ]
    if let selectedModelId {
      query.append(URLQueryItem(name: "model", value: selectedModelId))
    }
    open(route: \.dictateRoute, query: query)
    render()
  }

  @objc private func cancelTapped() {
    haptics.keyTap()
    if let jobId = pendingJob {
      cancelledAt[jobId] = KeyboardDictationBridge.now()
      insertionTarget = nil
      send(.cancel, jobId: jobId)
      pendingJob = nil
    }
    render()
  }

  @objc private func secondaryActionTapped() {
    haptics.keyTap()
    switch actionKind {
    case .undo:
      performUndo()
    case .paste:
      if let store,
         let result = store.offeredResults(at: KeyboardDictationBridge.now()).first,
         let text = result.text
      {
        insert(text)
        if result.outcome == .partial {
          showNotice(.failed)
        }
        markTaken(result.jobId, store: store)
      }
    case .none, .cancel:
      break
    }
    render()
  }

  private func performUndo() {
    guard let undo = lastUndo else {
      return
    }
    let proxy = textDocumentProxy
    guard
      let plan = undo.plan(
        before: proxy.documentContextBeforeInput ?? "",
        after: proxy.documentContextAfterInput ?? "",
        selected: proxy.selectedText
      )
    else {
      lastUndo = nil
      return
    }
    if plan.toEnd != 0 {
      proxy.adjustTextPosition(byCharacterOffset: plan.toEnd)
    }
    for _ in 0 ..< plan.deleteCount {
      proxy.deleteBackward()
    }
    if plan.back != 0 {
      proxy.adjustTextPosition(byCharacterOffset: plan.back)
    }
    lastUndo = nil
    keys.followCursor()
  }

  private func send(_ kind: KeyboardCommandKind, jobId: String) {
    guard let store else {
      return
    }
    let command = KeyboardCommand(
      id: UUID().uuidString.lowercased(), sessionId: sessionId, kind: kind, jobId: jobId,
      language: language,
      modelId: selectedModelId, sentAt: KeyboardDictationBridge.now()
    )
    store.write(
      Array((store.commands + [command]).suffix(KeyboardDictationBridge.keptCommands)),
      KeyboardDictationBridge.commandsKey
    )
    KeyboardDictationBridge.post(KeyboardDictationBridge.commandNotification(group: store.group))
  }

  private func open(route: KeyPath<Configuration, String>, query: [URLQueryItem]) {
    let job = pendingJob
    let failed = { [weak self] in
      guard let self, self.pendingJob == job else { return }
      if let job, self.store?.pending(KeyboardHandoff.self, for: .microphone)?.jobId == job {
        self.store?.consume(.microphone)
      }
      self.pendingJob = nil
      self.showNotice(.openApp)
      self.render()
    }
    guard let configuration,
          var components =
          URLComponents(string: "\(configuration.scheme)://\(configuration[keyPath: route])")
    else {
      failed()
      return
    }
    components.queryItems = query.isEmpty ? nil : query
    guard let url = components.url else {
      failed()
      return
    }
    var responder: UIResponder? = self
    while let current = responder {
      if let application = current as? UIApplication {
        application.open(url, options: [:]) { opened in
          if !opened { failed() }
        }
        return
      }
      responder = current.next
    }
    failed()
  }

  // MARK: - Typing

  private func insert(_ text: String) {
    let proxy = textDocumentProxy
    let beforeContext = proxy.documentContextBeforeInput ?? ""
    let afterContext = proxy.documentContextAfterInput ?? ""
    let before = beforeContext.last
    let opensWord = text.first.map { !".,;:!?)]}…".contains($0) } ?? false
    let runsOn = before.map { !$0.isWhitespace && !"([{„“‚'\"".contains($0) } ?? false
    let inserted = keys.field.takesWords && runsOn && opensWord ? " \(text)" : text
    proxy.insertText(inserted)
    lastUndo = KeyboardDictationUndo(text: inserted, before: beforeContext, after: afterContext)
    keys.followCursor()
  }

  override func textDidChange(_ textInput: UITextInput?) {
    super.textDidChange(textInput)
    syncField()
  }

  override func selectionDidChange(_ textInput: UITextInput?) {
    super.selectionDidChange(textInput)
    syncField()
  }

  private func syncField() {
    let proxy = textDocumentProxy
    keys.setField(proxy.keyboardType, document: proxy.documentIdentifier)
    keys.returnKeyType = proxy.returnKeyType ?? .default
    keys.followCursor()
  }

  private func wantsCapital() -> Bool {
    let proxy = textDocumentProxy
    switch proxy.autocapitalizationType ?? .sentences {
    case .none:
      return false
    case .allCharacters:
      return true
    case .words:
      return proxy.documentContextBeforeInput?.last.map(\.isWhitespace) ?? true
    case .sentences:
      let before = proxy.documentContextBeforeInput ?? ""
      let trimmed = before.trimmingCharacters(in: .whitespaces)
      if trimmed.isEmpty || before.hasSuffix("\n") {
        return true
      }
      return before.last == " " && ".!?".contains(trimmed.last ?? " ")
    @unknown default:
      return false
    }
  }

  // MARK: - Darwin notifications

  private func startObserving(group: String) {
    guard !observing else {
      return
    }
    observing = true
    CFNotificationCenterAddObserver(
      CFNotificationCenterGetDarwinNotifyCenter(),
      Unmanaged.passUnretained(self).toOpaque(),
      { _, observer, _, _, _ in
        guard let observer else {
          return
        }
        let keyboard = Unmanaged<KeyboardViewController>.fromOpaque(observer).takeUnretainedValue()
        DispatchQueue.main.async { keyboard.render() }
      },
      KeyboardDictationBridge.snapshotNotification(group: group) as CFString,
      nil, .deliverImmediately
    )
  }

  private func stopObserving() {
    guard observing else {
      return
    }
    observing = false
    CFNotificationCenterRemoveEveryObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque()
    )
  }

  deinit {
    CFNotificationCenterRemoveEveryObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque()
    )
  }

  // MARK: - Layout

  private static func readConfiguration() -> Configuration? {
    guard let info = Bundle.main.infoDictionary,
          let group = info["StellaAppGroup"] as? String,
          let scheme = info["StellaAppScheme"] as? String,
          let dictateRoute = info["StellaKeyboardDictateRoute"] as? String,
          let setupRoute = info["StellaKeyboardSetupRoute"] as? String
    else {
      return nil
    }
    return Configuration(
      group: group, scheme: scheme, dictateRoute: dictateRoute, setupRoute: setupRoute
    )
  }

  private static func iconCapsuleConfig(symbol: String) -> UIButton.Configuration {
    var config = UIButton.Configuration.filled()
    config.cornerStyle = .capsule
    config.baseBackgroundColor = KeyboardPalette.accessoryCapsule
    config.baseForegroundColor = .label
    config.contentInsets = .zero
    config.image = UIImage(
      systemName: symbol,
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .medium)
    )
    return config
  }

  private func dismissPins() {
    pinMenuLease = nil
    pinsButton.contextMenuInteraction?.dismissMenu()
  }

  private func layout() {
    view.backgroundColor = KeyboardPalette.backing

    // Quiet single-row 44 pt accessory strip.
    accessoryRow.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(accessoryRow)

    pinsButton.configuration = Self.iconCapsuleConfig(symbol: "pin")
    pinsButton.accessibilityLabel = strings.pins
    pinsButton.showsMenuAsPrimaryAction = true
    pinsButton.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] complete in
      guard let self, self.hasFullAccess, let lease = self.store?.pins() else {
        complete([UIAction(title: KeyboardStrings.current.pinsExpired, attributes: .disabled) { _ in
        }])
        return
      }
      let document = self.textDocumentProxy.documentIdentifier
      let id = lease.id
      self.pinMenuLease = id
      complete(lease.groups.enumerated().map { section, group in
        UIMenu(title: group.name, children: group.pins.enumerated().map { index, text in
          UIAction(title: String(text.prefix(72))) { [weak self] _ in
            guard let self, self.hasFullAccess,
                  self.textDocumentProxy.documentIdentifier == document,
                  let current = self.store?.pins(), current.id == id,
                  current.groups.indices.contains(section),
                  current.groups[section].pins.indices.contains(index)
            else { return }
            self.textDocumentProxy.insertText(current.groups[section].pins[index])
            self.keys.followCursor()
          }
        })
      })
    }])
    updateTimerButton()
    timerButton.addTarget(self, action: #selector(timerTapped), for: .touchUpInside)

    cancelButton.translatesAutoresizingMaskIntoConstraints = false
    cancelButton.configuration = Self.iconCapsuleConfig(symbol: "xmark")
    cancelButton.accessibilityLabel = strings.cancel
    cancelButton.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
    cancelButton.isHidden = true
    accessoryRow.addSubview(cancelButton)

    noticeLabel.font = .systemFont(ofSize: 12, weight: .medium)
    noticeLabel.textColor = .secondaryLabel
    noticeLabel.numberOfLines = 2
    noticeLabel.lineBreakMode = .byTruncatingTail
    noticeLabel.isHidden = true

    leftControls.axis = .horizontal
    leftControls.alignment = .center
    leftControls.spacing = 6
    leftControls.translatesAutoresizingMaskIntoConstraints = false
    for button in [timerButton, pinsButton] {
      button.configurationUpdateHandler = { control in
        control.configuration?.baseBackgroundColor = control.isHighlighted
          ? KeyboardPalette.pressedKey : KeyboardPalette.accessoryCapsule
      }
    }
    leftControls.addArrangedSubview(timerButton)
    leftControls.addArrangedSubview(pinsButton)
    dictateInApp.setTitle(strings.openToDictate, for: .normal)
    dictateInApp.titleLabel?.adjustsFontSizeToFitWidth = true
    dictateInApp.addTarget(self, action: #selector(startThroughApp), for: .touchUpInside)
    dictateInApp.isHidden = true
    leftControls.addArrangedSubview(dictateInApp)
    chooseTimerButton.setTitle(strings.timerChoose, for: .normal)
    chooseTimerButton.titleLabel?.adjustsFontSizeToFitWidth = true
    chooseTimerButton.isHidden = true
    chooseTimerButton.addAction(UIAction { [weak self] _ in
      self?.open(route: \.timersRoute, query: [])
    }, for: .touchUpInside)
    leftControls.addArrangedSubview(chooseTimerButton)
    leftControls.addArrangedSubview(noticeLabel)
    accessoryRow.addSubview(leftControls)

    waveform.backgroundColor = KeyboardPalette.accessoryCapsule
    waveform.translatesAutoresizingMaskIntoConstraints = false
    waveform.isHidden = true
    accessoryRow.addSubview(waveform)

    spinner.translatesAutoresizingMaskIntoConstraints = false
    spinner.hidesWhenStopped = true
    spinner.isUserInteractionEnabled = false

    secondaryActionButton.translatesAutoresizingMaskIntoConstraints = false
    secondaryActionButton.addTarget(
      self, action: #selector(secondaryActionTapped), for: .touchUpInside
    )
    secondaryActionButton.isHidden = true
    accessoryRow.addSubview(secondaryActionButton)

    micButton.translatesAutoresizingMaskIntoConstraints = false
    micButton.addTarget(self, action: #selector(micDown), for: .touchDown)
    micButton.addTarget(self, action: #selector(micUpInside), for: .touchUpInside)
    micButton.addTarget(self, action: #selector(micCancel), for: [.touchUpOutside, .touchCancel])
    accessoryRow.addSubview(micButton)
    accessoryRow.addSubview(spinner)

    // Key plane.
    keys.translatesAutoresizingMaskIntoConstraints = false
    keys.haptics = haptics
    keys.nextKeyboardButton.addTarget(
      self, action: #selector(handleInputModeList(from:with:)), for: .allTouchEvents
    )
    keys.presentEmoji = { [weak self] panel in
      guard let self else { return }
      panel.translatesAutoresizingMaskIntoConstraints = false
      self.view.addSubview(panel)
      NSLayoutConstraint.activate([
        panel.leadingAnchor.constraint(equalTo: self.keys.leadingAnchor),
        panel.trailingAnchor.constraint(equalTo: self.keys.trailingAnchor),
        panel.topAnchor.constraint(equalTo: self.view.topAnchor),
        panel.bottomAnchor.constraint(equalTo: self.keys.bottomAnchor),
      ])
    }
    keys.insert = { [weak self] text in
      self?.lastUndo = nil
      self?.textDocumentProxy.insertText(text)
    }
    keys.deleteBackward = { [weak self] in
      self?.lastUndo = nil
      self?.textDocumentProxy.deleteBackward()
    }
    keys.adjustCursor = { [weak self] offset in
      self?.textDocumentProxy.adjustTextPosition(byCharacterOffset: offset)
    }
    keys.hasSelection = { [weak self] in
      !(self?.textDocumentProxy.selectedText ?? "").isEmpty
    }
    keys.textBeforeCursor = { [weak self] in
      self?.textDocumentProxy.documentContextBeforeInput ?? ""
    }
    keys.wantsCapital = { [weak self] in
      self?.wantsCapital() ?? false
    }
    view.addSubview(keys)

    let height = view.heightAnchor.constraint(
      equalToConstant: KeyboardMetrics.contentHeight(compact: false)
    )
    height.priority = .defaultHigh
    heightConstraint = height

    NSLayoutConstraint.activate([
      height,

      accessoryRow.leadingAnchor.constraint(
        equalTo: view.leadingAnchor, constant: KeyboardMetrics.horizontalInset
      ),
      accessoryRow.trailingAnchor.constraint(
        equalTo: view.trailingAnchor, constant: -KeyboardMetrics.horizontalInset
      ),
      accessoryRow.topAnchor.constraint(
        equalTo: view.topAnchor, constant: KeyboardMetrics.accessoryTop
      ),
      accessoryRow.heightAnchor.constraint(equalToConstant: KeyboardMetrics.accessoryHeight),

      micButton.trailingAnchor.constraint(equalTo: accessoryRow.trailingAnchor),
      micButton.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      micButton.widthAnchor.constraint(equalToConstant: 48),
      micButton.heightAnchor.constraint(equalToConstant: 34),

      secondaryActionButton.trailingAnchor.constraint(
        equalTo: micButton.leadingAnchor, constant: -6
      ),
      secondaryActionButton.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      secondaryActionButton.widthAnchor.constraint(equalToConstant: 44),
      secondaryActionButton.heightAnchor.constraint(equalToConstant: 34),

      leftControls.leadingAnchor.constraint(equalTo: accessoryRow.leadingAnchor),
      leftControls.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      leftControls.trailingAnchor.constraint(
        lessThanOrEqualTo: secondaryActionButton.leadingAnchor, constant: -8
      ),

      pinsButton.widthAnchor.constraint(equalToConstant: 44),
      pinsButton.heightAnchor.constraint(equalToConstant: 34),
      timerButton.heightAnchor.constraint(equalToConstant: 34),
      timerButton.widthAnchor.constraint(equalToConstant: 44),
      cancelButton.trailingAnchor.constraint(equalTo: micButton.leadingAnchor, constant: -6),
      cancelButton.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      cancelButton.widthAnchor.constraint(equalToConstant: 44),
      cancelButton.heightAnchor.constraint(equalToConstant: 34),

      waveform.leadingAnchor.constraint(equalTo: accessoryRow.leadingAnchor),
      waveform.trailingAnchor.constraint(equalTo: cancelButton.leadingAnchor, constant: -6),
      waveform.heightAnchor.constraint(equalToConstant: 34),
      waveform.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      spinner.centerXAnchor.constraint(equalTo: micButton.centerXAnchor),
      spinner.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),

      keys.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      keys.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      keys.topAnchor.constraint(
        equalTo: accessoryRow.bottomAnchor, constant: KeyboardMetrics.accessoryGap
      ),
      keys.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -4),
    ])
  }
}
