import UIKit

/// Capture stays in the app. A cold tap offers a handoff without leaving the field.
final class KeyboardViewController: UIInputViewController {
  struct Configuration {
    let group: String
    let scheme: String
    let dictateRoute: String
    let setupRoute: String
    let timersRoute = "timers"
  }

  enum Mode: Equatable {
    case noFullAccess
    case cold
    case ready
    case starting
    case recording
    case transcribing
    case stalled
  }

  enum Notice: Equatable {
    case silent
    case failed
    case offerApp
    case openApp
    case timerStarted, timerPaused, timerResumed, timerChoose
    case timerSetup, timerDenied, timerOffline, timerUnknown, timerFailed
  }

  enum ActionKind: Equatable {
    case none
    case cancel
    case undo
    case paste
  }

  private static let holdToTalk: TimeInterval = 0.35
  static let startWindowMs: Int64 = 3000

  let strings = KeyboardStrings.current
  let haptics = KeyboardHaptics()
  private var configuration: Configuration?
  var store: KeyboardDictationStore?
  private var language = KeyboardDictationBridge.languages[0]
  private var selectedModelId: String?
  var cancelledAt: [String: Int64] = [:]
  var insertionTarget: (jobId: String, document: UUID)?
  var sessionId: UUID?
  let dictateInApp = UIButton(type: .system)
  var changingTimer = false
  var timerTarget: (generation: UUID, id: UUID, paused: Bool)?
  var pendingJob: String?
  var pendingSince: Int64 = 0
  var lastUndo: KeyboardDictationUndo?
  var notice: Notice?
  var noticeTimer: Timer?
  var mode: Mode = .cold
  var actionKind: ActionKind = .none
  var lastRenderedMode: Mode?
  var lastRenderedAction: ActionKind?
  var lastRenderedNotice: Notice?
  private var holdTimer: Timer?
  var holding = false
  private var stopOnRelease = false
  private var refreshTimer: Timer?
  private var observing = false

  let accessoryRow = UIView()
  let leftControls = UIStackView()
  var pinMenuLease: UUID?
  let pinsButton = UIButton(type: .system)
  let timerButton = UIButton(type: .system)
  let chooseTimerButton = UIButton(type: .system)
  let cancelButton = UIButton(type: .system)
  let noticeLabel = UILabel()
  let waveform = KeyboardWaveformView()
  let spinner = UIActivityIndicatorView(style: .medium)
  let secondaryActionButton = UIButton(type: .system)
  let micButton = UIButton(type: .system)
  var heightConstraint: NSLayoutConstraint?

  lazy var keys = KeyboardKeys(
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

  func syncPreferencesFromStore() {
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

  func take(_ result: KeyboardResult, store: KeyboardDictationStore) {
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

  func canUndoLastDictation() -> Bool {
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

  @objc func micDown() {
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

  @objc func micUpInside() {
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

  @objc func micCancel() {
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

  @objc func startThroughApp() {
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

  @objc func cancelTapped() {
    haptics.keyTap()
    if let jobId = pendingJob {
      cancelledAt[jobId] = KeyboardDictationBridge.now()
      insertionTarget = nil
      send(.cancel, jobId: jobId)
      pendingJob = nil
    }
    render()
  }

  @objc func secondaryActionTapped() {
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

  func open(route: KeyPath<Configuration, String>, query: [URLQueryItem]) {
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

  func wantsCapital() -> Bool {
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
}
