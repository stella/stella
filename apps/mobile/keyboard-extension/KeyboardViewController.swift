import UIKit

/// The app owns the microphone and transcribes through the signed-in account.
/// The extension exchanges commands and results through the App Group.
final class KeyboardViewController: UIInputViewController {
  private struct Configuration {
    let group: String
    let scheme: String
    let dictateRoute: String
    let setupRoute: String
    let timerRoute: String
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
    case openApp
  }

  private enum ActionKind: Equatable {
    case none
    case cancel
    case undo
    case paste
  }

  private static let holdToTalk: TimeInterval = 0.35
  private static let startWindowMs: Int64 = 3_000

  private let strings = KeyboardStrings.current
  private let haptics = KeyboardHaptics()
  private var configuration: Configuration?
  private var store: KeyboardDictationStore?
  private var language = KeyboardDictationBridge.languages[0]
  private var selectedModelId: String?
  private var cancelledAt: [String: Int64] = [:]
  private var insertionTarget: (jobId: String, document: UUID)?
  private var sessionId: UUID?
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
  private let timerButton = UIButton(type: .system)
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
      delete: strings.delete, newLine: strings.newLine, nextKeyboard: strings.nextKeyboard))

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
    keys.returnKeyType = textDocumentProxy.returnKeyType ?? .default
    keys.followCursor()
    refreshTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
      self?.render()
    }
    render()
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    refreshTimer?.invalidate()
    refreshTimer = nil
    noticeTimer?.invalidate()
    noticeTimer = nil
    keys.stop()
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
        .flatMap(KeyboardLayoutChoice.init(rawValue:)) ?? .fallback)
  }

  private func render() {
    syncPreferencesFromStore()
    let now = KeyboardDictationBridge.now()
    guard let store else {
      mode = .noFullAccess
      apply(offered: false, audioLevel: nil)
      return
    }
    let snapshot = store.snapshot
    sessionId = snapshot?.sessionId
    // A previous snapshot can outlive several successive cancellations.
    cancelledAt = cancelledAt.filter { now - $0.value < KeyboardDictationBridge.stalledAfterMs }
    // A reappearing keyboard can control the recording. Only the initiating
    // document can receive automatic insertion. Other fields offer Paste.
    if pendingJob == nil, let snapshot, snapshot.phase == .recording,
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
        mode = snapshot.phase == .transcribing ? .transcribing : .recording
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
      audioLevel: mode == .recording ? snapshot?.audioLevel : nil)
  }

  private func showNotice(_ next: Notice) {
    notice = next
    noticeTimer?.invalidate()
    noticeTimer = Timer.scheduledTimer(withTimeInterval: 4, repeats: false) { [weak self] _ in
      self?.notice = nil
      self?.render()
    }
  }

  private func take(_ result: KeyboardResult, store: KeyboardDictationStore) {
    switch result.outcome {
    case .text:
      guard insertionTarget?.jobId == result.jobId,
        insertionTarget?.document == textDocumentProxy.documentIdentifier,
        let text = result.text, !text.isEmpty
      else { return }
      insert(text)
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
      KeyboardDictationBridge.insertedKey)
  }

  private func canUndoLastDictation() -> Bool {
    guard let undo = lastUndo else {
      return false
    }
    let proxy = textDocumentProxy
    return undo.plan(
      before: proxy.documentContextBeforeInput ?? "",
      after: proxy.documentContextAfterInput ?? "",
      selected: proxy.selectedText) != nil
  }

  private func apply(offered: Bool, audioLevel: Float?) {
    // Update live waveform without rebuilding button configurations.
    if mode == .recording {
      waveform.isHidden = false
      waveform.update(level: audioLevel)
    } else if !waveform.isHidden {
      waveform.isHidden = true
      waveform.update(level: 0)
    }

    let nextAction: ActionKind
    if mode == .starting || mode == .recording || mode == .transcribing || mode == .stalled {
      nextAction = .cancel
    } else if canUndoLastDictation() {
      nextAction = .undo
    } else if offered {
      nextAction = .paste
    } else {
      nextAction = .none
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

    // Trailing mic / stop capsule (fixed 48x34pt position across all states).
    var mic = UIButton.Configuration.filled()
    mic.cornerStyle = .capsule
    mic.contentInsets = .zero
    mic.image = UIImage(
      systemName: recording ? "stop.fill" : "mic.fill",
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .medium))
    mic.baseBackgroundColor = recording ? .systemRed : KeyboardPalette.accessoryCapsule
    mic.baseForegroundColor = recording ? .white : .label
    micButton.configuration = mic
    micButton.accessibilityLabel = recording ? strings.stop : strings.dictate
    micButton.accessibilityHint = mode == .cold ? strings.openToDictate : nil

    if busy {
      spinner.startAnimating()
    } else {
      spinner.stopAnimating()
    }

    // Cancel capsule (only while recording / transcribing / stalled).
    cancelButton.isHidden = !activeSession
    if activeSession {
      var cancelConfig = Self.capsuleConfig(title: strings.cancel)
      cancelConfig.baseForegroundColor = .secondaryLabel
      cancelButton.configuration = cancelConfig
    }

    // Inline notice (only for actionable errors or missing Full Access).
    let noticeText = activeNoticeText()
    let showingNotice = (!activeSession || mode == .stalled) && noticeText != nil
    noticeLabel.isHidden = !showingNotice
    noticeLabel.text = noticeText

    timerButton.isHidden = activeSession || showingNotice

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
    if mode == .noFullAccess && notice == nil {
      return strings.fullAccess
    }
    if mode == .stalled {
      return strings.stalled
    }
    switch notice {
    case .silent: return strings.silent
    case .failed: return strings.failed
    case .openApp: return strings.openFailed
    case nil: return nil
    }
  }

  @objc private func timerTapped() {
    haptics.keyTap()
    open(route: \.timerRoute, query: [])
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
    case .cold, .stalled:
      haptics.dictationStart()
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

  private func startThroughApp() {
    let jobId = UUID().uuidString.lowercased()
    let now = KeyboardDictationBridge.now()
    store?.write(
      KeyboardHandoff(jobId: jobId, language: language, modelId: selectedModelId, sentAt: now),
      KeyboardDictationBridge.handoffKey)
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
        selected: proxy.selectedText)
    else {
      lastUndo = nil
      return
    }
    if plan.toEnd != 0 {
      proxy.adjustTextPosition(byCharacterOffset: plan.toEnd)
    }
    for _ in 0..<plan.deleteCount {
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
      id: UUID().uuidString.lowercased(), sessionId: sessionId, kind: kind, jobId: jobId, language: language,
      modelId: selectedModelId, sentAt: KeyboardDictationBridge.now())
    store.write(
      Array((store.commands + [command]).suffix(KeyboardDictationBridge.keptCommands)),
      KeyboardDictationBridge.commandsKey)
    KeyboardDictationBridge.post(KeyboardDictationBridge.commandNotification(group: store.group))
  }

  private func open(route: KeyPath<Configuration, String>, query: [URLQueryItem]) {
    let job = pendingJob
    let failed = { [weak self] in
      guard let self, self.pendingJob == job else { return }
      if let job, self.store?.read(KeyboardHandoff.self, KeyboardDictationBridge.handoffKey)?.jobId == job {
        self.store?.remove(KeyboardDictationBridge.handoffKey)
      }
      self.pendingJob = nil
      self.showNotice(.openApp)
      self.render()
    }
    guard let configuration,
      var components = URLComponents(string: "\(configuration.scheme)://\(configuration[keyPath: route])")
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
    let inserted = runsOn && opensWord ? " \(text)" : text
    proxy.insertText(inserted)
    lastUndo = KeyboardDictationUndo(text: inserted, before: beforeContext, after: afterContext)
    keys.followCursor()
  }

  override func textDidChange(_ textInput: UITextInput?) {
    super.textDidChange(textInput)
    keys.returnKeyType = textDocumentProxy.returnKeyType ?? .default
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
      nil, .deliverImmediately)
  }

  private func stopObserving() {
    guard observing else {
      return
    }
    observing = false
    CFNotificationCenterRemoveEveryObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque())
  }

  deinit {
    CFNotificationCenterRemoveEveryObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque())
  }

  // MARK: - Layout

  private static func readConfiguration() -> Configuration? {
    guard let info = Bundle.main.infoDictionary,
      let group = info["StellaAppGroup"] as? String,
      let scheme = info["StellaAppScheme"] as? String,
      let dictateRoute = info["StellaKeyboardDictateRoute"] as? String,
      let setupRoute = info["StellaKeyboardSetupRoute"] as? String,
      let timerRoute = info["StellaKeyboardTimerRoute"] as? String
    else {
      return nil
    }
    return Configuration(
      group: group, scheme: scheme, dictateRoute: dictateRoute, setupRoute: setupRoute, timerRoute: timerRoute)
  }

  private static func capsuleConfig(title: String) -> UIButton.Configuration {
    var config = UIButton.Configuration.filled()
    config.cornerStyle = .capsule
    config.baseBackgroundColor = KeyboardPalette.accessoryCapsule
    config.baseForegroundColor = .label
    config.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 11, bottom: 0, trailing: 11)
    config.titleLineBreakMode = .byTruncatingTail
    config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
      var out = incoming
      out.font = .systemFont(ofSize: 13, weight: .medium)
      return out
    }
    config.title = title
    return config
  }

  private static func iconCapsuleConfig(symbol: String) -> UIButton.Configuration {
    var config = UIButton.Configuration.filled()
    config.cornerStyle = .capsule
    config.baseBackgroundColor = KeyboardPalette.accessoryCapsule
    config.baseForegroundColor = .label
    config.contentInsets = .zero
    config.image = UIImage(
      systemName: symbol,
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .medium))
    return config
  }

  private func layout() {
    view.backgroundColor = KeyboardPalette.backing

    // Quiet single-row 44 pt accessory strip.
    accessoryRow.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(accessoryRow)

    timerButton.configuration = Self.iconCapsuleConfig(symbol: "timer")
    timerButton.accessibilityLabel = strings.newTimer
    timerButton.addTarget(self, action: #selector(timerTapped), for: .touchUpInside)

    cancelButton.titleLabel?.numberOfLines = 1
    cancelButton.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
    cancelButton.setContentHuggingPriority(.required, for: .horizontal)
    cancelButton.setContentCompressionResistancePriority(.required, for: .horizontal)
    cancelButton.isHidden = true

    noticeLabel.font = .systemFont(ofSize: 12, weight: .medium)
    noticeLabel.textColor = .secondaryLabel
    noticeLabel.numberOfLines = 2
    noticeLabel.lineBreakMode = .byTruncatingTail
    noticeLabel.isHidden = true

    leftControls.axis = .horizontal
    leftControls.alignment = .center
    leftControls.spacing = 6
    leftControls.translatesAutoresizingMaskIntoConstraints = false
    leftControls.addArrangedSubview(timerButton)
    leftControls.addArrangedSubview(cancelButton)
    leftControls.addArrangedSubview(noticeLabel)
    accessoryRow.addSubview(leftControls)

    waveform.translatesAutoresizingMaskIntoConstraints = false
    waveform.isHidden = true
    accessoryRow.addSubview(waveform)

    spinner.translatesAutoresizingMaskIntoConstraints = false
    spinner.hidesWhenStopped = true
    accessoryRow.addSubview(spinner)

    secondaryActionButton.translatesAutoresizingMaskIntoConstraints = false
    secondaryActionButton.addTarget(
      self, action: #selector(secondaryActionTapped), for: .touchUpInside)
    secondaryActionButton.isHidden = true
    accessoryRow.addSubview(secondaryActionButton)

    micButton.translatesAutoresizingMaskIntoConstraints = false
    micButton.addTarget(self, action: #selector(micDown), for: .touchDown)
    micButton.addTarget(self, action: #selector(micUpInside), for: .touchUpInside)
    micButton.addTarget(self, action: #selector(micCancel), for: [.touchUpOutside, .touchCancel])
    accessoryRow.addSubview(micButton)

    // Key plane.
    keys.translatesAutoresizingMaskIntoConstraints = false
    keys.haptics = haptics
    keys.nextKeyboardButton.addTarget(
      self, action: #selector(handleInputModeList(from:with:)), for: .allTouchEvents)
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
    keys.textBeforeCursor = { [weak self] in
      self?.textDocumentProxy.documentContextBeforeInput ?? ""
    }
    keys.wantsCapital = { [weak self] in
      self?.wantsCapital() ?? false
    }
    view.addSubview(keys)

    let height = view.heightAnchor.constraint(
      equalToConstant: KeyboardMetrics.contentHeight(compact: false))
    height.priority = .defaultHigh
    heightConstraint = height

    NSLayoutConstraint.activate([
      height,

      accessoryRow.leadingAnchor.constraint(
        equalTo: view.leadingAnchor, constant: KeyboardMetrics.horizontalInset),
      accessoryRow.trailingAnchor.constraint(
        equalTo: view.trailingAnchor, constant: -KeyboardMetrics.horizontalInset),
      accessoryRow.topAnchor.constraint(
        equalTo: view.topAnchor, constant: KeyboardMetrics.accessoryTop),
      accessoryRow.heightAnchor.constraint(equalToConstant: KeyboardMetrics.accessoryHeight),

      micButton.trailingAnchor.constraint(equalTo: accessoryRow.trailingAnchor),
      micButton.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      micButton.widthAnchor.constraint(equalToConstant: 48),
      micButton.heightAnchor.constraint(equalToConstant: 34),

      secondaryActionButton.trailingAnchor.constraint(
        equalTo: micButton.leadingAnchor, constant: -6),
      secondaryActionButton.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      secondaryActionButton.widthAnchor.constraint(equalToConstant: 34),
      secondaryActionButton.heightAnchor.constraint(equalToConstant: 34),

      leftControls.leadingAnchor.constraint(equalTo: accessoryRow.leadingAnchor),
      leftControls.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      leftControls.trailingAnchor.constraint(
        lessThanOrEqualTo: secondaryActionButton.leadingAnchor, constant: -8),

      timerButton.heightAnchor.constraint(equalToConstant: 34),
      timerButton.widthAnchor.constraint(equalToConstant: 44),
      cancelButton.heightAnchor.constraint(equalToConstant: 34),

      waveform.centerXAnchor.constraint(equalTo: accessoryRow.centerXAnchor),
      waveform.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      spinner.centerXAnchor.constraint(equalTo: accessoryRow.centerXAnchor),
      spinner.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),

      keys.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      keys.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      keys.topAnchor.constraint(
        equalTo: accessoryRow.bottomAnchor, constant: KeyboardMetrics.accessoryGap),
      keys.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -4),
    ])
  }
}
